"""Fork validation for live candidates.

A single warm Anvil instance forks mainnet at the current head. Every check
resets it to the candidate's block, executes the *real* executor transaction
against real state, and measures what the owner actually gained. That is the
last gate before a mainnet submission: if the loan does not repay itself on the
fork, it is never sent.

Checks are cheap (reset + one impersonated call), so the engine runs them
automatically for every candidate that clears stage 2, and the dashboard can
re-run one on demand.
"""
from __future__ import annotations

import logging
import os
import socket
import subprocess
import threading
import time
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING
from typing import Any, Callable, Sequence

from eth_utils import to_checksum_address

from . import codec
from .executor import Executor
from .rpc import RpcClient, redact_rpc_urls
from .settings import settings

log = logging.getLogger(__name__)

ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
ANVIL_ADDRESS = "0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266"


def fork_rpc_candidates(preferred: str | None = None) -> list[str]:
    """Return unique fork providers in preference order without exposing them."""
    candidates: list[str] = []
    for url in (preferred, settings.fork_rpc_url, *settings.rpc_urls):
        normalized = str(url or "").strip()
        if normalized and normalized not in candidates:
            candidates.append(normalized)
    return candidates


def fork_rpc_provider_label(url: str) -> str:
    """Give callers a safe provider label instead of returning a credential URL."""
    candidates = fork_rpc_candidates()
    try:
        return f"RPC provider {candidates.index(url) + 1}"
    except ValueError:
        return "custom RPC provider"


ERROR_SELECTORS = {
    "BadLender": "0x603b7f3e", "BadRoute": "0xc4c321d1", "Expired": "0x203d82d8",
    "IsPaused": "0x1309a563", "NotOwner": "0x30cd7471", "Reentrant": "0xed3ba6a6",
    "Slippage": "0x7dd37f70", "TokenBlocked": "0xaa0a8eea", "TransferFailed": "0x90b8ec18",
    "Unauthorized": "0x82b42900", "Unprofitable": "0x4482de3e",
}


def decode_revert_reason(exc: Exception | str) -> str | None:
    text = str(exc).lower()
    error_data = getattr(exc, "data", None)
    if error_data is not None:
        text += " " + str(error_data).lower()
    for name, sel in ERROR_SELECTORS.items():
        raw = sel[2:]
        if raw in text or raw.lstrip("0") in text:
            return name
    if "unprofitable" in text:
        return "Unprofitable"
    if any(marker in text for marker in (
        "slippage", "too little received", "insufficient_output_amount",
        "insufficient output amount", "insufficient output",
    )):
        return "Slippage"
    return None


def _is_upstream_state_error(exc: Exception | str) -> bool:
    text = str(exc).lower()
    return any(marker in text for marker in (
        "historical state", "block not found", "header not found", "missing trie node",
        "state is not available", "state unavailable", "too many requests", "rate limit",
        "timed out", "timeout", "connection error", "connection refused",
        "all rpc endpoints failed", "remoteprotocolerror", "server disconnected",
        "protocol error", "broken pipe",
        "failed to get account", "anvil fork did not become ready",
    ))


def _free_port(preferred: int = 8547) -> int:
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", preferred))
            return preferred
        except OSError:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]


def _run_isolated_fork_check(rpc: RpcClient, allowed: set[str], check: Callable[[], Any]) -> Any:
    """Run a test transaction on an Anvil snapshot, then restore fork and cache state."""
    snapshot = rpc.call("evm_snapshot", [])
    allowed_before = set(allowed)
    try:
        return check()
    finally:
        try:
            restored = rpc.call("evm_revert", [snapshot])
        finally:
            allowed.clear()
            allowed.update(allowed_before)
        if not restored:
            raise RuntimeError("Anvil failed to restore the fork-check snapshot")


@dataclass
class ForkVerdict:
    passed: bool
    status: str
    profit_raw: int = 0
    profit_eth: float = 0.0
    net_profit_eth: float = 0.0
    gas_cost_eth: float = 0.0
    gas_used: int = 0
    tx_hash: str | None = None
    block: int | None = None
    error: str | None = None
    reason: str | None = None

    def as_dict(self) -> dict:
        return {
            "passed": self.passed,
            "status": self.status,
            "profit_raw": str(self.profit_raw),
            "profit_eth": self.profit_eth,
            "net_profit_eth": self.net_profit_eth,
            "gas_cost_eth": self.gas_cost_eth,
            "gas_used": self.gas_used,
            "tx_hash": self.tx_hash,
            "block": self.block,
            "error": self.error,
            "reason": self.reason,
        }


def profit_floor_raw(net_profit_eth: float, price_eth: float, decimals: int) -> int:
    """Convert an ETH-denominated net-profit target to the route token's units."""
    if net_profit_eth <= 0 or price_eth <= 0:
        return 1
    return int(
        (
            Decimal(str(net_profit_eth))
            / Decimal(str(price_eth))
            * (Decimal(10) ** int(decimals))
        ).to_integral_value(rounding=ROUND_CEILING)
    )


class ForkPool:
    """Owns one warm anvil fork and the executor deployed on it."""

    def __init__(self, upstream: str | None = None) -> None:
        self.upstream = upstream or settings.fork_rpc_url or settings.rpc_urls[0]
        self._proc: subprocess.Popen | None = None
        self._rpc: RpcClient | None = None
        self._exec: Executor | None = None
        self._lock = threading.RLock()
        self._allowed: set[str] = set()
        self._deployed_for: int | None = None
        self._external = False
        self.last_check: dict | None = None
        self.checks = 0
        self.passes = 0
        self.error: str | None = None

    # ------------------------------------------------------------------
    def available(self) -> bool:
        import shutil

        # A non-empty fallback such as "anvil" is not evidence that the
        # binary exists. Returning true here sent every candidate into the
        # fork path and then failed with FileNotFoundError on lean images.
        return bool(shutil.which(settings.anvil_bin))

    def status(self) -> dict:
        return {
            "enabled": self.available(),
            "running": self._external or (self._proc is not None and self._proc.poll() is None),
            "upstream": fork_rpc_provider_label(self.upstream),
            "executor": self._exec.address if self._exec else None,
            "checks": self.checks,
            "passes": self.passes,
            "last_check": self.last_check,
            "error": self.error,
        }

    def attach(self, rpc: RpcClient, executor: Executor) -> None:
        """Use an already-running local fork owned by the fork-proof runner."""
        with self._lock:
            self._rpc = rpc
            self._exec = executor
            self._external = True
            self._allowed.clear()

    def _start(self) -> None:
        if self._external:
            return
        if self._proc and self._proc.poll() is None:
            return
        if self._rpc:
            self._rpc.close()
        self._proc = None
        self._rpc = None
        self._exec = None
        providers = fork_rpc_candidates(self.upstream)
        errors: list[str] = []
        for upstream in providers:
            port = _free_port()
            proc: subprocess.Popen | None = None
            rpc: RpcClient | None = None
            last_error = "readiness timeout"
            try:
                proc = subprocess.Popen(
                    [settings.anvil_bin, "--fork-url", upstream, "--chain-id", str(settings.chain_id),
                     "--port", str(port), "--host", "127.0.0.1", "--gas-limit", "30000000",
                     "--silent", "--fork-retry-backoff", "1500", "--retries", "8", "--timeout", "45000",
                     "--compute-units-per-second", os.environ.get("FORK_CUPS", "300")],
                    stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT,
                )
                rpc = RpcClient([f"http://127.0.0.1:{port}"], timeout=120.0)
                deadline = time.time() + 30
                while time.time() < deadline:
                    try:
                        rpc.block_number()
                        executor = Executor(rpc, "", ANVIL_KEY, settings.chain_id)
                        executor.enable_impersonation(ANVIL_ADDRESS)
                        self.upstream = upstream
                        self._proc = proc
                        self._rpc = rpc
                        self._exec = executor
                        self._allowed.clear()
                        self._deployed_for = None
                        log.info("fork pool ready on local port %s via %s", port, fork_rpc_provider_label(upstream))
                        return
                    except Exception as exc:  # noqa: BLE001
                        last_error = type(exc).__name__
                        if proc.poll() is not None:
                            break
                        time.sleep(1)
            except Exception as exc:  # noqa: BLE001
                last_error = type(exc).__name__

            errors.append(f"{fork_rpc_provider_label(upstream)}: {last_error}")
            if rpc:
                rpc.close()
            if proc and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            self._allowed.clear()
            self._deployed_for = None
        raise RuntimeError("Anvil could not start using configured RPC providers: " + "; ".join(errors))

    def _reset(self, block: int) -> None:
        assert self._rpc is not None
        if self._external:
            return
        # Public RPCs can trail the engine head by a few seconds. Clamp the
        # snapshot to the upstream head instead of asking Anvil to fork a
        # block that the provider cannot serve yet.
        try:
            head_client = RpcClient([self.upstream], timeout=30.0)
            try:
                upstream_head = head_client.block_number()
            finally:
                head_client.close()
            block = min(block, upstream_head)
        except Exception:
            # Leave the original block for providers that do not expose a
            # readable head; Anvil will return a useful error if it is stale.
            pass
        self._rpc.call("anvil_reset", [{"forking": {"jsonRpcUrl": self.upstream, "blockNumber": hex(block)}}])
        self._rpc.call("anvil_impersonateAccount", [ANVIL_ADDRESS])
        self._rpc.call("anvil_setBalance", [ANVIL_ADDRESS, hex(20000 * 10**18)])

    def _switch_upstream(self, upstream: str) -> None:
        """Restart local Anvil on another read-only provider after state errors."""
        if self._external or upstream == self.upstream:
            return
        with self._lock:
            if self._proc and self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
                    self._proc.wait(timeout=5)
            self._proc = None
            self._rpc = None
            self._exec = None
            self._allowed.clear()
            self._deployed_for = None
            self.upstream = upstream
            self.error = None

    def _ensure_executor(self) -> str:
        assert self._exec is not None and self._rpc is not None
        if self._exec.address and self._exec.has_code():
            return self._exec.address
        res = self._exec.deploy_atomic()
        if res.status != "landed" or not self._exec.address:
            raise RuntimeError(f"fork executor deploy failed: {res.status} {res.error or ''}")
        self._allowed.clear()
        return self._exec.address

    def _allow(self, tokens: Sequence[str]) -> None:
        assert self._exec is not None
        wanted = [to_checksum_address(t) for t in tokens if t.lower() not in self._allowed]
        if not wanted:
            return
        self._exec.allow_tokens(wanted)
        self._allowed.update(t.lower() for t in wanted)

    # ------------------------------------------------------------------
    def check(self, *, block: int, start_token: str, amount: int, lender_kind: int, lender_address: str,
              swaps: Sequence[tuple], deadline: int, decimals: int = 18, price_eth: float = 0.0,
              min_profit_raw: int = 1, minimum_net_profit_eth: float = 0.0) -> ForkVerdict:
        """Check the trade; isolate transactions when sharing a synthetic fork."""
        def run_check() -> ForkVerdict:
            return self._check(
                block=block, start_token=start_token, amount=amount, lender_kind=lender_kind,
                lender_address=lender_address, swaps=swaps, deadline=deadline,
                decimals=decimals, price_eth=price_eth, min_profit_raw=min_profit_raw,
                minimum_net_profit_eth=minimum_net_profit_eth,
            )

        with self._lock:
            if not self._external:
                return run_check()
            assert self._rpc is not None
            return _run_isolated_fork_check(self._rpc, self._allowed, run_check)

    def _check(self, *, block: int, start_token: str, amount: int, lender_kind: int, lender_address: str,
               swaps: Sequence[tuple], deadline: int, decimals: int = 18, price_eth: float = 0.0,
               min_profit_raw: int = 1, minimum_net_profit_eth: float = 0.0) -> ForkVerdict:
        if self._external:
            return self._check_once(
                block=block, start_token=start_token, amount=amount, lender_kind=lender_kind,
                lender_address=lender_address, swaps=swaps, deadline=deadline,
                decimals=decimals, price_eth=price_eth, min_profit_raw=min_profit_raw,
                minimum_net_profit_eth=minimum_net_profit_eth,
            )

        providers = []
        for provider in [self.upstream, *settings.rpc_urls]:
            if provider and provider not in providers:
                providers.append(provider)
        last_state_error: ForkVerdict | None = None
        with self._lock:
            for provider in providers:
                self._switch_upstream(provider)
                verdict = self._check_once(
                    block=block, start_token=start_token, amount=amount, lender_kind=lender_kind,
                    lender_address=lender_address, swaps=swaps, deadline=deadline,
                    decimals=decimals, price_eth=price_eth, min_profit_raw=min_profit_raw,
                    minimum_net_profit_eth=minimum_net_profit_eth,
                )
                if verdict.reason not in {"FORK_STATE_UNAVAILABLE", "FORK_ERROR"}:
                    return verdict
                last_state_error = verdict
        return last_state_error or ForkVerdict(
            passed=False, status="error", reason="FORK_STATE_UNAVAILABLE",
            error="no mainnet RPC provider is configured for fork validation", block=block,
        )

    def _check_once(self, *, block: int, start_token: str, amount: int, lender_kind: int, lender_address: str,
                    swaps: Sequence[tuple], deadline: int, decimals: int = 18,
                    price_eth: float = 0.0, min_profit_raw: int = 1,
                    minimum_net_profit_eth: float = 0.0) -> ForkVerdict:
        """Execute a candidate on local Anvil and report its realized outcome."""
        if not self.available():
            self.checks += 1
            verdict = ForkVerdict(
                passed=False,
                status="unavailable",
                reason="ANVIL_NOT_INSTALLED",
                error="Anvil is not installed on the API host",
                block=block,
            )
            self.error = verdict.error
            self.last_check = verdict.as_dict()
            return verdict
        with self._lock:
            try:
                self._start()
                self._reset(block)
                executor = self._ensure_executor()
                self._exec.configure_fork_route(start_token, amount, swaps)
                assert self._exec is not None and self._rpc is not None

                # Use the configured executor owner when the proof is attached
                # to a deployed user executor; the bundled executor still uses
                # Anvil's default test account.
                simulation_sender = self._exec.signer_address or ANVIL_ADDRESS
                eth_before = int(self._rpc.call("eth_getBalance", [simulation_sender, "latest"]), 16)

                profile = self._exec.detect_profile()
                if not profile:
                    raise RuntimeError("configured fork executor profile could not be verified")
                data = codec.encode_profiled_executor_trade(
                    profile,
                    start_token,
                    amount,
                    lender_kind,
                    lender_address,
                    list(swaps),
                    max(1, int(min_profit_raw)),
                    deadline,
                )

                # replay as a call first so a revert comes back with its reason
                try:
                    self._rpc.call(
                        "eth_call",
                        [{"from": simulation_sender, "to": executor, "data": data}, "latest"],
                    )
                except Exception as exc:  # noqa: BLE001
                    if _is_upstream_state_error(exc):
                        raise
                    name = decode_revert_reason(exc)
                    self.checks += 1
                    verdict = ForkVerdict(passed=False, status="reverted", block=block,
                                          reason=f"FORK_{name.upper()}" if name else "FORK_REVERT",
                                          error=redact_rpc_urls(f"{name}: {exc}" if name else str(exc))[:200])
                    self.error = None
                    self.last_check = verdict.as_dict()
                    return verdict
                tx = self._exec.build_tx(executor, data, gas=8_000_000)
                raw = self._exec.sign(tx)  # impersonated: records the tx
                sent = self._exec.send(raw)
                if sent.status != "submitted" or not sent.tx_hash:
                    self.checks += 1
                    verdict = ForkVerdict(
                        passed=False,
                        status="failed",
                        error=redact_rpc_urls(sent.error or "fork transaction send failed")[:200],
                        block=block,
                        reason="FORK_TX_FAILED",
                    )
                    self.error = verdict.error
                    self.last_check = verdict.as_dict()
                    return verdict
                rec = self._exec.receipt(sent.tx_hash, timeout=30)
                if rec is None:
                    self.checks += 1
                    verdict = ForkVerdict(
                        passed=False,
                        status="timeout",
                        block=block,
                        tx_hash=sent.tx_hash,
                        reason="FORK_TIMEOUT",
                        error="Fork transaction receipt timed out",
                    )
                    self.error = verdict.error
                    self.last_check = verdict.as_dict()
                    return verdict

                eth_after = int(self._rpc.call("eth_getBalance", [simulation_sender, "latest"]), 16)
                profit_raw = rec.profit_raw
                gas_eth = (eth_before - eth_after) / 1e18
                profit_eth = profit_raw / 10 ** decimals * price_eth

                self.checks += 1
                net_profit_eth = profit_eth - gas_eth
                passed = (
                    rec.status == "landed"
                    and profit_raw >= max(1, int(min_profit_raw))
                    and net_profit_eth >= minimum_net_profit_eth
                )
                verdict = ForkVerdict(
                    passed=passed,
                    status=rec.status,
                    profit_raw=profit_raw,
                    profit_eth=profit_eth,
                    net_profit_eth=net_profit_eth,
                    gas_cost_eth=gas_eth,
                    gas_used=rec.gas_used,
                    tx_hash=sent.tx_hash,
                    block=block,
                    reason=None if passed else (
                        "FORK_REVERT" if rec.status != "landed"
                        else "FORK_BELOW_MIN_NET"
                        if net_profit_eth < minimum_net_profit_eth
                        else "FORK_NO_PROFIT"
                    ),
                )
                if passed:
                    self.passes += 1
                self.error = None
                self.last_check = verdict.as_dict()
                return verdict
            except Exception as exc:  # noqa: BLE001
                self.error = redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:200]
                self.checks += 1
                verdict = ForkVerdict(
                    passed=False,
                    status="error",
                    error=self.error,
                    block=block,
                    reason="FORK_STATE_UNAVAILABLE" if _is_upstream_state_error(exc) else "FORK_ERROR",
                )
                self.last_check = verdict.as_dict()
                log.warning("fork check failed: %s", self.error)
                return verdict

    def stop(self) -> None:
        if self._external:
            self._external = False
            self._rpc = None
            self._exec = None
            return
        if self._proc and self._proc.poll() is None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self._proc.kill()
                self._proc.wait(timeout=5)
        if self._rpc:
            self._rpc.close()
        self._proc = None
        self._rpc = None
        self._exec = None
        self._allowed.clear()
        self._deployed_for = None
