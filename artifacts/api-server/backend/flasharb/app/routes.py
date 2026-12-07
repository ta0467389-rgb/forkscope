"""Route graph and the 2..6 leg loop search.

A *route* is a closed loop ``start -> t1 -> ... -> start`` of ``n`` swaps
(n = 2..6).  Each swap is a directed edge on one specific pool, so
``WETH->USDC`` on Uniswap V2 and ``USDC->WETH`` on Uniswap V3 is a valid 2-leg
route while re-using the same pool twice is not.

Search is a depth-first walk with amount pruning: a branch is dropped as soon
as the running amount falls further behind the flash-loan principal than the
remaining hops could plausibly recover.  That keeps 5- and 6-leg enumeration
inside a single block budget on a 10-token hub set.
"""
from __future__ import annotations

from .settings import settings

import logging
import time
from dataclasses import dataclass
from typing import Iterable, Sequence

from . import amm
from .pools import Pool

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Edge:
    pool: Pool
    token_in: str
    token_out: str

    @property
    def pool_key(self) -> str:
        return self.pool.identity


@dataclass
class Route:
    start: str
    edges: tuple[Edge, ...]

    @property
    def n_legs(self) -> int:
        return len(self.edges)

    @property
    def token_path(self) -> list[str]:
        return [self.edges[0].token_in] + [e.token_out for e in self.edges]

    def pools(self) -> list[Pool]:
        return [e.pool for e in self.edges]

    def label(self, symbol_of) -> str:
        syms = [symbol_of(a) for a in self.token_path]
        return ">".join(syms)

    def legs_payload(self, symbol_of) -> list[dict]:
        out = []
        for e in self.edges:
            out.append({
                "address": e.pool.address,
                "dex": e.pool.dex_name,
                "dex_key": e.pool.dex,
                "kind": e.pool.kind,
                "fee": e.pool.adapter_fee,
                "fee_bps": e.pool.fee_bps,
                "protocol_type": e.pool.protocol_type or None,
                "token_in": symbol_of(e.token_in),
                "token_out": symbol_of(e.token_out),
                "token0": e.pool.token0,
                "token1": e.pool.token1,
                "pool_id": e.pool.pool_id or None,
                "tick_spacing": e.pool.tick_spacing if e.pool.kind == "v4" else None,
                "hooks": e.pool.hooks if e.pool.kind == "v4" else None,
                "current_fee": e.pool.current_fee if e.pool.kind == "v4" else None,
                "adapter_data": (
                    "0x" + e.pool.adapter_data(e.token_in, e.token_out).hex()
                    if e.pool.kind in ("balancer", "curve", "v4")
                    else None
                ),
            })
        return out

    def quote_local(self, amount_in: int) -> int:
        return amm.route_amount_out([(e.pool, e.token_in, e.token_out) for e in self.edges], amount_in)


def build_edges(pools: Iterable[Pool], min_depth_eth: float = 0.0) -> dict[str, list[Edge]]:
    edges: dict[str, list[Edge]] = {}
    for pool in pools:
        if not pool.is_ready():
            continue
        if min_depth_eth and pool.depth_eth and pool.depth_eth < min_depth_eth:
            continue
        a, b = pool.token0, pool.token1
        edges.setdefault(a.lower(), []).append(Edge(pool, a, b))
        edges.setdefault(b.lower(), []).append(Edge(pool, b, a))
    # deepest pools first: good routes are found early and the budget is spent well
    for key in edges:
        edges[key].sort(key=lambda e: -e.pool.depth_eth)
    return edges


def find_loops(
    edges: dict[str, list[Edge]],
    start: str,
    amount_in: int,
    min_legs: int = 2,
    max_legs: int = 6,
    max_nodes: int = 250_000,
    min_profit_bps: float = 0.0,
    loss_tolerance_per_leg: float = 0.01,
    deadline: float | None = None,
    max_results: int | None = None,
    stats: dict | None = None,
) -> list[tuple[Route, int]]:
    """Return closed loops whose local quote beats ``amount_in``.

    ``loss_tolerance_per_leg`` allows an intermediate hop to be down by that
    fraction per remaining leg before the branch is dropped.
    """
    start_l = start.lower()
    results: list[tuple[Route, int]] = []
    nodes = 0
    start_time = time.time()
    # negative bps == tolerate a small loss so near-miss loops still surface
    floor_ratio = 1.0 + min_profit_bps / 10_000.0

    def walk(node: str, amount: int, path: list[Edge], used: set[str], visited: set[str], depth: int) -> None:
        nonlocal nodes
        if depth >= max_legs:
            return
        for edge in edges.get(node, ()):
            nodes += 1
            if nodes > max_nodes:
                return
            if edge.pool_key in used:
                continue
            out = amm.pool_amount_out(edge.pool, edge.token_in, amount)
            if out <= 0:
                continue
            if edge.token_out.lower() == start_l:
                if depth + 1 >= min_legs and out >= amount_in * floor_ratio:
                    results.append((Route(start, tuple(path + [edge])), out))
                continue  # closing early: never continue through the start token
            if edge.token_out.lower() in visited:
                continue
            if depth + 1 >= max_legs:
                continue
            remaining = max_legs - (depth + 1)
            floor = amount_in * (1.0 - loss_tolerance_per_leg * remaining)
            if out < floor:
                continue
            used.add(edge.pool_key)
            visited.add(edge.token_out.lower())
            path.append(edge)
            walk(edge.token_out.lower(), out, path, used, visited, depth + 1)
            path.pop()
            visited.discard(edge.token_out.lower())
            used.discard(edge.pool_key)
            if nodes > max_nodes:
                return
            if deadline and time.time() > deadline:
                return

    walk(start_l, amount_in, [], set(), {start_l}, 0)
    if stats is not None:
        stats["nodes"] = stats.get("nodes", 0) + nodes
        stats["loops_found"] = stats.get("loops_found", 0) + len(results)
    results.sort(key=lambda r: -r[1])
    return results[:max_results]


def size_route(route: Route, cap: int, floor: int, gas_cost_in_start: float = 0.0) -> tuple[int, float]:
    """Optimal flash-loan principal for one route (local model)."""
    amount, profit = amm.optimal_input(lambda x: route.quote_local(x), floor, cap, gas_cost_in_start)
    return amount, profit
