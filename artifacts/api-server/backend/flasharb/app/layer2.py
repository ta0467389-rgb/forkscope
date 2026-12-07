"""Independent post-fork validation layer over the unchanged route scanner."""
from __future__ import annotations

import copy
import hashlib
import math
import threading
import time
from typing import Any, Iterable

LAYER2_REPORTING_TIERS_ETH = (1.0, 5.0, 10.0, 1_000.0)
LAYER2_STATE_KEY = "layer2_scanner_state"
MAX_RECENT_RESULTS = 30
MAX_TRACKED_ROUTES = 2_000


def _number(value: Any) -> float | None:
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return result if math.isfinite(result) else None


def _route_key(plan: Any) -> str:
    value = getattr(plan, "route_key", None)
    if value:
        return str(value)
    route = getattr(plan, "route", None)
    edges = getattr(route, "edges", ())
    return "|".join(
        f"{getattr(getattr(edge, 'pool', None), 'identity', '')}:{str(getattr(edge, 'token_in', '')).lower()}"
        for edge in edges
    )


def _route_label(plan: Any, symbol_of: Any = None) -> str:
    route = getattr(plan, "route", None)
    if route is None:
        return "unknown route"
    try:
        return str(route.label(symbol_of or (lambda address: str(address)[:10])))
    except Exception:  # noqa: BLE001
        return "route"


def validate_layer2_s1(
    plan: Any,
    *,
    amount: int,
    amount_eth: float | None,
    max_trade_eth: float | None,
    chain_id: int | None,
    lender: Any,
    lender_capacity: int | None,
    fork: dict[str, Any],
) -> dict[str, Any]:
    """Independently approve a complete landed fork result after Layer 1."""
    failures: list[str] = []
    route = getattr(plan, "route", None)
    edges = tuple(getattr(route, "edges", ()) or ())
    start_address = str(getattr(getattr(plan, "start", None), "address", "")).lower()
    if not 2 <= len(edges) <= 6:
        failures.append("ROUTE_DEPTH")
    elif edges:
        expected = str(getattr(edges[0], "token_in", "")).lower()
        start = expected
        if start_address and start != start_address:
            failures.append("ROUTE_START_MISMATCH")
        for edge in edges:
            token_in = str(getattr(edge, "token_in", "")).lower()
            token_out = str(getattr(edge, "token_out", "")).lower()
            if not token_in or not token_out or token_in != expected:
                failures.append("ROUTE_PATH")
                break
            expected = token_out
        if expected != start and "ROUTE_PATH" not in failures:
            failures.append("ROUTE_NOT_CLOSED")
    if chain_id != 1:
        failures.append("NOT_ETHEREUM_MAINNET")

    if amount <= 0:
        failures.append("INVALID_PRINCIPAL")
    lender_address = str(getattr(lender, "address", "") or "")
    lender_kind = getattr(lender, "kind", None)
    valid_lender = (
        lender is not None
        and len(lender_address) == 42
        and lender_address.startswith("0x")
        and all(character in "0123456789abcdefABCDEF" for character in lender_address[2:])
        and lender_kind in (0, 1)
    )
    if not valid_lender:
        failures.append("FLASH_LENDER_UNVERIFIED")
    if lender_capacity is None or lender_capacity < amount:
        failures.append("FLASH_LIQUIDITY_UNVERIFIED")

    amount_value = _number(amount_eth)
    max_value = _number(max_trade_eth)
    if amount_value is None or amount_value <= 0:
        failures.append("SIZE_NOT_VERIFIED")
    elif max_value is None or max_value <= 0:
        failures.append("SIZE_CAP_UNVERIFIED")
    elif amount_value > max_value * 1.000001:
        failures.append("SIZE_CAP")

    status = str(fork.get("status") or "")
    if status != "landed":
        failures.append("FORK_NOT_LANDED")

    tx_hash = str(fork.get("tx_hash") or "")
    tx_hash_valid = (
        len(tx_hash) == 66
        and tx_hash.startswith("0x")
        and all(character in "0123456789abcdefABCDEF" for character in tx_hash[2:])
    )
    if not tx_hash_valid:
        failures.append("TRANSACTION_EVIDENCE_MISSING")
    fork_block = int(_number(fork.get("block")) or 0)
    if fork_block <= 0:
        failures.append("FORK_BLOCK_MISSING")
    if int(_number(fork.get("gas_used")) or 0) <= 0:
        failures.append("GAS_NOT_VERIFIED")
    if (_number(fork.get("profit_raw")) or 0) <= 0:
        failures.append("REPAYMENT_OR_PROFIT_NOT_VERIFIED")

    profit_eth = _number(fork.get("profit_eth"))
    gas_cost_eth = _number(fork.get("gas_cost_eth"))
    net_profit_eth = _number(fork.get("net_profit_eth"))
    if profit_eth is None or gas_cost_eth is None or net_profit_eth is None:
        failures.append("NET_ACCOUNTING_MISSING")
    elif not math.isclose(
        net_profit_eth,
        profit_eth - gas_cost_eth,
        rel_tol=1e-7,
        abs_tol=1e-7,
    ):
        failures.append("NET_ACCOUNTING_MISMATCH")
    elif net_profit_eth <= 0:
        failures.append("NOT_PROFITABLE")

    return {
        "approved": not failures,
        "net_profit_eth": net_profit_eth,
        "profit_eth": profit_eth,
        "gas_cost_eth": gas_cost_eth,
        "gas_used": int(_number(fork.get("gas_used")) or 0),
        "fork_block": int(_number(fork.get("block")) or 0),
        "tx_hash": tx_hash or None,
        "route_legs": len(edges),
        "flash_repayment_verified": (
            status == "landed"
            and tx_hash_valid
            and fork_block > 0
            and (_number(fork.get("profit_raw")) or 0) > 0
        ),
        "checks": {
            "route_depth_and_closure": not any(
                failure in failures
                for failure in ("ROUTE_DEPTH", "ROUTE_PATH", "ROUTE_NOT_CLOSED", "ROUTE_START_MISMATCH")
            ),
            "ethereum_mainnet_fork": chain_id == 1,
            "flash_loan_principal_and_lender": (
                amount > 0
                and "FLASH_LENDER_UNVERIFIED" not in failures
                and "FLASH_LIQUIDITY_UNVERIFIED" not in failures
            ),
            "landed_transaction": (
                status == "landed"
                and tx_hash_valid
                and fork_block > 0
            ),
            "repayment_and_positive_profit": (
                status == "landed"
                and tx_hash_valid
                and fork_block > 0
                and (_number(fork.get("profit_raw")) or 0) > 0
            ),
            "gas_and_net_accounting": (
                "GAS_NOT_VERIFIED" not in failures
                and "NET_ACCOUNTING_MISSING" not in failures
                and "NET_ACCOUNTING_MISMATCH" not in failures
            ),
            "positive_net_profit": (
                net_profit_eth is not None
                and net_profit_eth > 0
                and "NET_ACCOUNTING_MISMATCH" not in failures
            ),
        },
        "failures": failures,
    }


class Layer2Scanner:
    """Track a stricter, independent S1 gate without mutating Layer 1 plans."""

    def __init__(self, store: Any) -> None:
        self.store = store
        self._lock = threading.RLock()
        saved = store.get_json(LAYER2_STATE_KEY) or {}
        self._route_results: dict[str, dict[str, Any]] = {
            str(key): value
            for key, value in (saved.get("route_results") or {}).items()
            if isinstance(value, dict)
        }
        self._estimate_routes = set(saved.get("estimate_route_keys") or [])
        self._state = {
            "name": "Layer 2 independent post-fork S1 validator",
            "active": True,
            "source": "unchanged original scanner plans",
            "reporting_tiers_eth": list(LAYER2_REPORTING_TIERS_ETH),
            "route_depths": [2, 3, 4, 5, 6],
            "blocks_scanned": int(saved.get("blocks_scanned") or 0),
            "plans_seen": int(saved.get("plans_seen") or 0),
            "last_scan_block": saved.get("last_scan_block"),
            "last_scan_at": saved.get("last_scan_at"),
            "last_scan_estimates_1000_plus": int(saved.get("last_scan_estimates_1000_plus") or 0),
            "unique_estimated_routes": len(self._estimate_routes),
            "fork_checks": int(saved.get("fork_checks") or 0),
            "fork_landed": int(saved.get("fork_landed") or 0),
            "s1_approved_routes": 0,
            "profit_tiers": [],
            "last_result": saved.get("last_result"),
            "recent": list(saved.get("recent") or [])[-MAX_RECENT_RESULTS:],
        }
        self._refresh_counts()

    def observe_scan(self, plans: Iterable[Any], block: int, scanner: Any) -> None:
        plan_list = list(plans)
        estimates: list[tuple[str, str, float]] = []
        estimates_1000_plus = 0
        for plan in plan_list:
            route = getattr(plan, "route", None)
            legs = len(getattr(route, "edges", ()) or ())
            if not 2 <= legs <= 6:
                continue
            try:
                estimated = scanner.to_eth(plan.start, plan.net_raw)
            except Exception:  # noqa: BLE001
                continue
            estimate = _number(estimated)
            if estimate is None:
                continue
            route_key = _route_key(plan)
            if not route_key:
                continue
            estimates.append((route_key, _route_label(plan, scanner.symbol_of), estimate))
            if estimate >= 1_000.0:
                estimates_1000_plus += 1

        with self._lock:
            self._state["blocks_scanned"] += 1
            self._state["plans_seen"] += len(plan_list)
            self._state["last_scan_block"] = int(block)
            self._state["last_scan_at"] = time.time()
            self._state["last_scan_estimates_1000_plus"] = estimates_1000_plus
            for route_key, _label, _estimate in estimates:
                self._estimate_routes.add(route_key)
            if len(self._estimate_routes) > MAX_TRACKED_ROUTES:
                self._estimate_routes = set(list(self._estimate_routes)[-MAX_TRACKED_ROUTES:])
            self._state["unique_estimated_routes"] = len(self._estimate_routes)
            self._persist()

    def record_fork_result(
        self,
        plan: Any,
        *,
        block: int,
        amount: int,
        amount_eth: float | None,
        max_trade_eth: float | None,
        chain_id: int | None,
        lender: Any,
        lender_capacity: int | None,
        fork: dict[str, Any],
        estimated_net_eth: float | None = None,
        symbol_of: Any = None,
    ) -> dict[str, Any]:
        validation = validate_layer2_s1(
            plan,
            amount=amount,
            amount_eth=amount_eth,
            max_trade_eth=max_trade_eth,
            chain_id=chain_id,
            lender=lender,
            lender_capacity=lender_capacity,
            fork=fork,
        )
        route_key = _route_key(plan)
        route_id = hashlib.sha256(route_key.encode()).hexdigest()[:16] if route_key else "unknown"
        result = {
            "route_id": route_id,
            "route": _route_label(plan, symbol_of),
            "estimated_net_eth": _number(estimated_net_eth),
            "amount_eth": _number(amount_eth),
            "chain_id": chain_id,
            "block": validation["fork_block"] or int(block),
            "scanner_block": int(block),
            "status": str(fork.get("status") or "unknown"),
            "fork_reason": str(fork.get("reason") or "") or None,
            "s1_approved": validation["approved"],
            "flash_repayment_verified": validation["flash_repayment_verified"],
            "net_profit_eth": validation["net_profit_eth"],
            "tx_hash": validation["tx_hash"],
            "checks": validation["checks"],
            "failures": validation["failures"],
            "checked_at": time.time(),
        }
        with self._lock:
            self._state["fork_checks"] += 1
            if fork.get("status") == "landed":
                self._state["fork_landed"] += 1
            if route_key:
                self._route_results[route_key] = result
                if len(self._route_results) > MAX_TRACKED_ROUTES:
                    oldest = sorted(
                        self._route_results.items(),
                        key=lambda item: float(item[1].get("checked_at") or 0),
                    )
                    for key, _ in oldest[: len(self._route_results) - MAX_TRACKED_ROUTES]:
                        self._route_results.pop(key, None)
            self._state["last_result"] = result
            self._state["recent"].append(result)
            self._state["recent"] = self._state["recent"][-MAX_RECENT_RESULTS:]
            self._refresh_counts()
            self._persist()
        return result

    def record_unchecked(
        self,
        plan: Any,
        *,
        block: int,
        reason: str,
        estimated_net_eth: float | None = None,
        symbol_of: Any = None,
    ) -> None:
        estimate = _number(estimated_net_eth)
        if estimate is None or estimate <= 0:
            return
        route_key = _route_key(plan)
        result = {
            "route_id": hashlib.sha256(route_key.encode()).hexdigest()[:16] if route_key else "unknown",
            "route": _route_label(plan, symbol_of),
            "estimated_net_eth": estimate,
            "block": int(block),
            "status": "not_checked",
            "s1_approved": False,
            "failures": [str(reason)[:120]],
            "checked_at": time.time(),
        }
        with self._lock:
            if route_key:
                self._route_results[route_key] = result
            self._state["last_result"] = result
            self._state["recent"].append(result)
            self._state["recent"] = self._state["recent"][-MAX_RECENT_RESULTS:]
            self._refresh_counts()
            self._persist()

    def _refresh_counts(self) -> None:
        approved = [
            result for result in self._route_results.values()
            if result.get("s1_approved") is True
        ]
        self._state["s1_approved_routes"] = len(approved)
        self._state["profit_tiers"] = [
            {
                "threshold_eth": threshold,
                "validated_routes": sum(
                    1
                    for result in approved
                    if (_number(result.get("net_profit_eth")) or 0) >= threshold
                ),
            }
            for threshold in LAYER2_REPORTING_TIERS_ETH
        ]

    def _persist(self) -> None:
        payload = {
            **self._state,
            "route_results": self._route_results,
            "estimate_route_keys": list(self._estimate_routes),
        }
        self.store.set_json(LAYER2_STATE_KEY, payload)

    def status(self) -> dict[str, Any]:
        with self._lock:
            landed_opportunities = [
                copy.deepcopy(result)
                for result in self._route_results.values()
                if result.get("s1_approved") is True
                and result.get("status") == "landed"
                and result.get("flash_repayment_verified") is True
                and (_number(result.get("net_profit_eth")) or 0) >= 1
            ]
            landed_opportunities.sort(
                key=lambda result: (
                    _number(result.get("net_profit_eth")) or 0,
                    _number(result.get("checked_at")) or 0,
                ),
                reverse=True,
            )
            state = copy.deepcopy(self._state)

        candidate_ids_by_tx_hash: dict[str, str] = {}
        get_candidates = getattr(self.store, "candidates", None)
        if callable(get_candidates):
            for candidate in get_candidates("executable", limit=500):
                if candidate.get("status") != "fork_validated":
                    continue
                previous = candidate.get("wallet_execution") or {}
                if previous.get("status") in {"submitted", "landed", "reverted"}:
                    continue
                fork = candidate.get("fork") or (candidate.get("sim") or {}).get("fork") or {}
                tx_hash = str(fork.get("tx_hash") or "").lower()
                if (
                    tx_hash
                    and fork.get("passed") is True
                    and fork.get("status") == "landed"
                    and candidate.get("id")
                ):
                    candidate_ids_by_tx_hash[tx_hash] = str(candidate["id"])

        for opportunity in landed_opportunities:
            opportunity["candidate_id"] = candidate_ids_by_tx_hash.get(
                str(opportunity.get("tx_hash") or "").lower(),
            )

        return {**state, "landed_opportunities": landed_opportunities}
