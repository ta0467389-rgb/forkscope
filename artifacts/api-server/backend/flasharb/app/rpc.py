"""Minimal, fast JSON-RPC client: batching, failover, head tracking.

The engine leans on batching heavily (one HTTP round trip refreshes every pool
reserve), so this wraps raw JSON-RPC rather than a heavier web3 provider.
"""
from __future__ import annotations

import itertools
import logging
import re
import threading
import time
from typing import Any, Iterable, Sequence

import httpx

log = logging.getLogger(__name__)

_RETRYABLE = (httpx.TransportError, httpx.TimeoutException, httpx.HTTPStatusError)
_RPC_URL_PATTERN = re.compile(r"https?://[^\s'\"<>]+", re.IGNORECASE)


def redact_rpc_urls(text: str) -> str:
    """Remove API-key-bearing endpoint URLs before errors reach logs or clients."""
    return _RPC_URL_PATTERN.sub("[redacted RPC endpoint]", text)


def _safe_failure_summary(exc: Exception) -> str:
    """Describe a failed RPC request without including its credential-bearing URL."""
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code if exc.response else "unknown"
        return f"HTTP {status}"
    if isinstance(exc, httpx.TimeoutException):
        return "request timed out"
    if isinstance(exc, httpx.TransportError):
        return type(exc).__name__
    return type(exc).__name__


class RpcError(Exception):
    def __init__(self, message: str, code: int | None = None, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


class RpcClient:
    def __init__(self, urls: Sequence[str], headers: dict[str, str] | None = None, timeout: float = 25.0) -> None:
        self.urls = [u for u in urls if u]
        if not self.urls:
            raise ValueError("no RPC URLs configured")
        self.headers = headers or {"content-type": "application/json"}
        self.timeout = timeout
        self._ids = itertools.count(1)
        self._lock = threading.Lock()
        self._bad_until: dict[str, float] = {}
        self._active = 0
        self._http = httpx.Client(timeout=timeout, headers=self.headers, limits=httpx.Limits(max_connections=32, max_keepalive_connections=16))

    # ------------------------------------------------------------------
    @property
    def url(self) -> str:
        with self._lock:
            return self.urls[self._active]

    def _ordered_urls(self) -> list[str]:
        now = time.time()
        with self._lock:
            start = self._active
        ordered = self.urls[start:] + self.urls[:start]
        healthy = [u for u in ordered if self._bad_until.get(u, 0) < now]
        return healthy or ordered

    def _mark_bad(self, url: str) -> None:
        self._bad_until[url] = time.time() + 15
        with self._lock:
            if self.urls[self._active] == url:
                self._active = (self._active + 1) % len(self.urls)

    # ------------------------------------------------------------------
    def _post(self, payload: Any) -> Any:
        last: str | None = None
        for url in self._ordered_urls():
            try:
                r = self._http.post(url, json=payload)
                if r.status_code >= 500 or r.status_code == 429:
                    raise httpx.HTTPStatusError(f"HTTP {r.status_code}", request=r.request, response=r)
                r.raise_for_status()
                return r.json()
            except _RETRYABLE as exc:  # network / throttling -> next endpoint
                last = _safe_failure_summary(exc)
                self._mark_bad(url)
                continue
            except ValueError as exc:  # non JSON body
                last = _safe_failure_summary(exc)
                self._mark_bad(url)
                continue
        raise RpcError(f"all RPC endpoints failed: {last or 'unknown failure'}")

    # ------------------------------------------------------------------
    def call(self, method: str, params: list[Any] | None = None) -> Any:
        payload = {"jsonrpc": "2.0", "id": next(self._ids), "method": method, "params": params or []}
        body = self._post(payload)
        if isinstance(body, list):
            body = body[0]
        if "error" in body and body["error"]:
            err = body["error"]
            raise RpcError(str(err.get("message", err)), err.get("code"), err.get("data"))
        return body.get("result")

    def batch(self, calls: Iterable[tuple[str, list[Any]]], chunk: int = 200) -> list[Any]:
        """Execute calls in batches. Errors are returned in place as RpcError."""
        calls = list(calls)
        out: list[Any] = []
        i = 0
        size = max(1, chunk)
        while i < len(calls):
            part = calls[i:i + size]
            results = self._batch_once(part)
            failed = sum(1 for r in results if isinstance(r, RpcError))
            if failed == len(part) and len(part) > 1:
                # endpoint rejected the whole batch (size or rate limit) -> halve it
                size = max(1, len(part) // 2)
                time.sleep(0.3)
                continue
            out.extend(results)
            i += len(part)
        return out

    def _batch_once(self, part: list[tuple[str, list[Any]]]) -> list[Any]:
        payload = [
            {"jsonrpc": "2.0", "id": j, "method": m, "params": p}
            for j, (m, p) in enumerate(part)
        ]
        try:
            body = self._post(payload)
        except RpcError as exc:
            return [exc] * len(part)
        if not isinstance(body, list):
            return [RpcError(f"unexpected batch response: {str(body)[:120]}")] * len(part)
        by_id = {item.get("id"): item for item in body if isinstance(item, dict)}
        results: list[Any] = []
        for j in range(len(part)):
            item = by_id.get(j, {})
            if item.get("error"):
                err = item["error"]
                results.append(RpcError(str(err.get("message", err)), err.get("code"), err.get("data")))
            else:
                results.append(item.get("result"))
        return results

    # -- convenience ----------------------------------------------------
    def block_number(self) -> int:
        return int(self.call("eth_blockNumber"), 16)

    def block(self, number: int | str = "latest") -> dict[str, Any]:
        tag = number if isinstance(number, str) else hex(number)
        return self.call("eth_getBlockByNumber", [tag, False])

    def chain_id(self) -> int:
        return int(self.call("eth_chainId"), 16)

    def eth_call(self, to: str, data: str, block: str | int = "latest", sender: str | None = None) -> str:
        tag = block if isinstance(block, str) else hex(block)
        tx: dict[str, Any] = {"to": to, "data": data}
        if sender:
            tx["from"] = sender
        return self.call("eth_call", [tx, tag])

    def eth_calls(self, calls: Iterable[tuple[str, str]], block: str | int = "latest", chunk: int = 200) -> list[Any]:
        tag = block if isinstance(block, str) else hex(block)
        payload = [("eth_call", [{"to": to, "data": data}, tag]) for to, data in calls]
        return self.batch(payload, chunk=chunk)

    def gas_price(self) -> int:
        return int(self.call("eth_gasPrice"), 16)

    def close(self) -> None:
        self._http.close()
