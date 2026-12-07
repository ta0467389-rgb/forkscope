"""Constant-product / concentrated-liquidity quoting used by the scanner.

The scanner uses these functions for route ranking and conservative fork-call
output floors. They are estimates, not proof of profitability: the mainnet-fork
executor simulation determines whether the route actually passes.
"""
from __future__ import annotations

import math
from typing import Callable, Sequence

from .pools import Q96, Pool

# Conservative V2 fee model: 0.30%. Pancake V2 charges less, so this understates
# its output rather than advertising profit that its pair cannot deliver.
V2_FEE_BPS = 30


def v2_amount_out(amount_in: int, reserve_in: int, reserve_out: int, fee_bps: int = V2_FEE_BPS) -> int:
    if amount_in <= 0 or reserve_in <= 0 or reserve_out <= 0:
        return 0
    fee_num = max(0, 10_000 - int(fee_bps))
    amount_in_fee = amount_in * fee_num
    return (amount_in_fee * reserve_out) // (reserve_in * 10_000 + amount_in_fee)


def v3_amount_out(amount_in: int, sqrt_price_x96: int, liquidity: int, fee: int) -> int:
    """Single-tick-range approximation: treat (L, sqrtP) as virtual reserves."""
    if amount_in <= 0 or liquidity <= 0 or sqrt_price_x96 <= 0:
        return 0
    x = liquidity * Q96 / sqrt_price_x96      # virtual token0
    y = liquidity * sqrt_price_x96 / Q96      # virtual token1
    if x <= 0 or y <= 0:
        return 0
    net = amount_in * (1_000_000 - fee) / 1_000_000
    out = y * net / (x + net)
    return int(out)


def pool_amount_out(pool: Pool, token_in: str, amount_in: int, depth_mult: float = 1.0) -> int:
    """Output for ``token_in -> other side`` on a single pool.

    ``depth_mult`` inflates V3 in-range liquidity so that a large trade is not
    assumed to sit inside a single tick range. This estimate shapes route
    ranking and the fork-call floor; the fork determines actual execution output.
    """
    if amount_in <= 0:
        return 0
    if pool.kind in ("v2", "balancer", "curve"):
        if not pool.reserve0 or not pool.reserve1:
            return 0
        if token_in.lower() == pool.token0.lower():
            return v2_amount_out(amount_in, pool.reserve0, pool.reserve1, int(pool.fee_bps))
        return v2_amount_out(amount_in, pool.reserve1, pool.reserve0, int(pool.fee_bps))
    # V3 / V4 single-active-range estimate; exact pool quote is required later.
    if not pool.sqrt_price_x96 or not pool.liquidity:
        return 0
    liquidity = int(pool.liquidity * max(1.0, depth_mult))
    zero_for_one = token_in.lower() == pool.token0.lower()
    fee = (
        pool.current_fee
        if pool.kind == "v4" and pool.fee & 0x800000 and pool.current_fee is not None
        else pool.fee & 0x7FFFFF
    )
    # Work in token0->token1 space then flip.
    if zero_for_one:
        return v3_amount_out(amount_in, pool.sqrt_price_x96, liquidity, fee)
    # one-for-zero: invert price by quoting token1 -> token0
    inv_sqrt = (Q96 * Q96) // pool.sqrt_price_x96
    return v3_amount_out(amount_in, inv_sqrt, liquidity, fee)


def route_amount_out(legs: Sequence[tuple[Pool, str, str]], amount_in: int, depth_mult: float = 1.0) -> int:
    amount = amount_in
    for pool, token_in, _token_out in legs:
        amount = pool_amount_out(pool, token_in, amount, depth_mult)
        if amount <= 0:
            return 0
    return amount


def _golden_max(fn: Callable[[int], float], lo: int, hi: int, iters: int = 28) -> tuple[int, float]:
    """Golden-section search for the maximum of a unimodal function."""
    if hi <= lo:
        return lo, fn(lo)
    phi = (math.sqrt(5) - 1) / 2
    a, b = float(lo), float(hi)
    c = b - phi * (b - a)
    d = a + phi * (b - a)
    fc, fd = fn(int(c)), fn(int(d))
    for _ in range(iters):
        if fc > fd:
            b, d, fd = d, c, fc
            c = b - phi * (b - a)
            fc = fn(int(c))
        else:
            a, c, fc = c, d, fd
            d = a + phi * (b - a)
            fd = fn(int(d))
    best = int(c) if fc > fd else int(d)
    return best, max(fc, fd)


def optimal_input(
    quote: Callable[[int], int],
    lo: int,
    hi: int,
    gas_cost_in_token: float = 0.0,
    samples: int = 14,
) -> tuple[int, float]:
    """Size a loop: maximise ``quote(x) - x - gas`` over [lo, hi].

    A coarse log grid handles wide ranges (1e15..1e26 wei); golden-section then
    refines inside the best bracket.
    """
    if hi <= lo:
        return lo, quote(lo) - lo - gas_cost_in_token
    if lo <= 0:
        lo = 1
    grid = []
    llo, lhi = math.log(lo), math.log(hi)
    for i in range(samples):
        x = int(math.exp(llo + (lhi - llo) * i / (samples - 1)))
        grid.append(x)
    scored = [(quote(x) - x, x) for x in grid]
    best_idx = max(range(len(scored)), key=lambda i: scored[i][0])
    left = grid[max(0, best_idx - 1)]
    right = grid[min(len(grid) - 1, best_idx + 1)]
    x, gross = _golden_max(lambda v: quote(v) - v, max(1, left), max(left + 1, right))
    # also consider the upper edge (some loops are still improving at the cap)
    if quote(hi) - hi > gross:
        x, gross = hi, quote(hi) - hi
    return x, gross - gas_cost_in_token
