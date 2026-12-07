"""Automatic Ethereum token-candidate catalog.

The catalog is a discovery input, not an execution allowlist.  Tokens are
validated by pool discovery, lender-capacity checks, route math, and the
mainnet fork before any execution path can use them.
"""
from __future__ import annotations

import json
import logging
import time
import urllib.request
from pathlib import Path
from typing import Any

import httpx
from eth_utils import is_address

from .chain import TokenRegistry

log = logging.getLogger(__name__)


class TokenCatalog:
    def __init__(self, url: str, cache_path: Path, max_candidates: int, refresh_seconds: float) -> None:
        self.url = url
        self.cache_path = cache_path
        self.max_candidates = max(1, max_candidates)
        self.refresh_seconds = max(60.0, refresh_seconds)
        self.last_refresh = 0.0
        self.last_loaded = 0
        self.last_error: str | None = None

    def maybe_refresh(self, registry: TokenRegistry) -> int:
        now = time.time()
        if self.last_refresh and now - self.last_refresh < self.refresh_seconds:
            return self.last_loaded
        self.last_refresh = now
        try:
            payload = self._fetch()
            entries = payload.get("tokens", []) if isinstance(payload, dict) else []
            loaded = self._load_entries(registry, entries)
            self.last_loaded = loaded
            self.last_error = None
            return loaded
        except Exception as exc:  # noqa: BLE001
            self.last_error = f"{type(exc).__name__}: {exc}"[:240]
            log.warning("token catalog refresh failed: %s", self.last_error)
            return self.last_loaded

    def _fetch(self) -> dict[str, Any]:
        response = httpx.get(
            self.url,
            headers={"accept": "application/json", "user-agent": "flasharb-token-catalog/1.0"},
            timeout=60,
        )
        response.raise_for_status()
        payload = response.json()
        if isinstance(payload, list):
            payload = {
                "tokens": [
                    {
                        "chainId": 1,
                        "address": item.get("platforms", {}).get("ethereum"),
                        "symbol": item.get("symbol", "TOKEN"),
                        "decimals": 18,
                    }
                    for item in payload
                    if isinstance(item, dict) and item.get("platforms", {}).get("ethereum")
                ]
            }
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(json.dumps(payload), encoding="utf-8")
        return payload

    def _load_entries(self, registry: TokenRegistry, entries: list[Any]) -> int:
        seen = {token.key for token in registry.all()}
        loaded = len(seen)
        for entry in entries:
            if loaded >= self.max_candidates or not isinstance(entry, dict):
                break
            if entry.get("chainId", 1) not in (1, "1"):
                continue
            address = str(entry.get("address", "")).strip()
            if not is_address(address) or address.lower() in seen:
                continue
            symbol = "".join(ch for ch in str(entry.get("symbol", "TOKEN")).strip() if ch.isalnum() or ch in "-_ ")[:24]
            if not symbol:
                symbol = f"TKN{loaded}"
            decimals = int(entry.get("decimals", 18))
            if decimals < 0 or decimals > 36:
                continue
            # Avoid silently re-pointing a well-known symbol to another address.
            existing = registry.get(symbol)
            if existing and existing.address.lower() != address.lower():
                symbol = f"{symbol[:16]}_{address[-6:]}"
            try:
                registry.add_raw(symbol, address, decimals=decimals, tier=2)
            except (TypeError, ValueError):
                continue
            seen.add(address.lower())
            loaded += 1
        return loaded
