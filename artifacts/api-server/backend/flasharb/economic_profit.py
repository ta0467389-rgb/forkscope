from __future__ import annotations

import math
from decimal import Decimal, InvalidOperation
from typing import Any


def _finite_decimal(value: Any) -> Decimal | None:
    try:
        number = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return None
    return number if number.is_finite() else None


def corrected_economic_values(candidate: dict[str, Any]) -> dict[str, float | None]:
    """Derive corrected ETH values from raw token units and ETH-per-token price.

    PoolBook stores ETH per token. Principal and fork gross are converted by
    raw_amount / 10**decimals * price_eth. Fork gas is a measured ETH balance
    delta, so it is subtracted directly without token-price conversion.
    """
    fork = candidate.get("fork") or {}
    replay = candidate.get("fork_replay") or {}
    price = _finite_decimal(replay.get("price_eth"))
    try:
        decimals = int(replay.get("decimals"))
        raw_amount = int(replay.get("amount"))
        raw_profit = int(fork.get("profit_raw"))
    except (TypeError, ValueError, OverflowError):
        decimals, raw_amount, raw_profit = -1, 0, -1

    economic_amount: Decimal | None = None
    economic_gross: Decimal | None = None
    if price is not None and price > 0 and 0 <= decimals <= 255:
        scale = Decimal(10) ** decimals
        if raw_amount > 0:
            economic_amount = Decimal(raw_amount) / scale * price
        if raw_profit >= 0:
            economic_gross = Decimal(raw_profit) / scale * price

    gas = _finite_decimal(fork.get("gas_cost_eth"))
    recorded_gross = _finite_decimal(fork.get("profit_eth"))
    recorded_net = _finite_decimal(fork.get("net_profit_eth"))
    if economic_gross is not None:
        tolerance = max(Decimal("0.000000001"), abs(economic_gross) * Decimal("0.00000001"))
        if recorded_gross is None or abs(economic_gross - recorded_gross) > tolerance:
            economic_gross = None

    economic_net: Decimal | None = None
    if economic_gross is not None and gas is not None and gas >= 0:
        computed_net = economic_gross - gas
        if recorded_net is not None:
            tolerance = max(Decimal("0.000000001"), abs(computed_net) * Decimal("0.00000001"))
            if abs(computed_net - recorded_net) <= tolerance:
                economic_net = computed_net

    def as_float(value: Decimal | None) -> float | None:
        if value is None:
            return None
        result = float(value)
        return result if math.isfinite(result) else None

    return {
        "economic_price_eth_per_token": as_float(price if price is not None and price > 0 else None),
        "economic_amount_in_eth": as_float(economic_amount),
        "economic_gross_profit_eth": as_float(economic_gross),
        "economic_gas_cost_eth": as_float(gas if gas is not None and gas >= 0 else None),
        "economic_net_profit_eth": as_float(economic_net),
    }


def economic_check(candidate: dict[str, Any], minimum_net_profit_eth: float = 1.0) -> tuple[bool, str | None]:
    """Fail closed unless raw units, ETH/token price, gas, and net clear target."""
    values = corrected_economic_values(candidate)
    if values["economic_amount_in_eth"] is None:
        return False, "ECONOMIC_AMOUNT_UNAVAILABLE"
    if values["economic_gross_profit_eth"] is None or values["economic_gas_cost_eth"] is None:
        return False, "ECONOMIC_GROSS_OR_GAS_UNAVAILABLE"
    if values["economic_net_profit_eth"] is None:
        return False, "ECONOMIC_NET_MISMATCH"
    try:
        target = float(minimum_net_profit_eth)
    except (TypeError, ValueError):
        return False, "ECONOMIC_TARGET_INVALID"
    net = values["economic_net_profit_eth"]
    if not math.isfinite(target) or target < 0:
        return False, "ECONOMIC_TARGET_INVALID"
    if net < target:
        return False, "ECONOMIC_NET_BELOW_TARGET"
    return True, None


def corrected_economic_net_profit_eth(candidate: dict[str, Any]) -> float | None:
    """Return gross less fork-measured gas when raw conversion reconciles."""
    return corrected_economic_values(candidate)["economic_net_profit_eth"]
