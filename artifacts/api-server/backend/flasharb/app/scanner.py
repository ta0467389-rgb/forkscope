"""Stage-1 scanner: enumerate 2..6 leg loops, size them, price gas.

The scanner is pure computation on cached pool state plus one batched refresh
per block, so a full 2..6 leg sweep of the hub universe fits inside a 12 s block.
Stage 2 (mainnet-fork validation) lives in ``engine.py``.
"""
from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Iterable, Sequence

from . import amm, codec
from .chain import DEX_BY_KEY, UNISWAP_V4_QUOTER, Token, TokenRegistry, WETH
from .config import EngineConfig
from .settings import MAX_TRADE_ETH, settings
from .settings import DATA_DIR
from .token_catalog import TokenCatalog
from .flashloan import Lender, LenderBook
from .pools import PoolBook
from .rpc import RpcClient, redact_rpc_urls
from .routes import Edge, Route, build_edges, find_loops
from .route_fairness import depth_balanced, weighted_leg_budgets

log = logging.getLogger(__name__)

BASE_GAS = 105_000          # flash loan + profit transfer + overhead
GAS_PER_V2_LEG = 78_000
GAS_PER_V3_LEG = 132_000
GAS_PER_ADAPTER = {"balancer": 115_000, "curve": 140_000, "v4": 185_000}


@dataclass
class Plan:
    route: Route
    start: Token
    amount: int
    gross_raw: int
    gas_units: int
    gas_price: int
    gas_cost_raw: float
    flash_fee_raw: float
    net_raw: float
    lender: Lender | None
    probe: int = 0
    legs: int = 0
    notes: list[str] = field(default_factory=list)

    @property
    def route_key(self) -> str:
        return "|".join(f"{e.pool.identity}:{e.token_in.lower()}" for e in self.route.edges)


@dataclass
class ScanResult:
    plans: list[Plan]
    misses: list[Plan]
    scanned: int
    loops_found: int
    legs_histogram: dict[int, int]
    legs_candidate_histogram: dict[int, int]
    elapsed_ms: int


class Scanner:
    def __init__(self, rpc: RpcClient, book: PoolBook, registry: TokenRegistry, lenders: LenderBook) -> None:
        self.rpc = rpc
        self.book = book
        self.registry = registry
        self.lenders = lenders
        self._edges: dict[str, list[Edge]] = {}
        self._edges_sig: tuple | None = None
        self._universe: list[Token] = []
        self.catalog = TokenCatalog(
            settings.token_catalog_url,
            DATA_DIR / "token-catalog.json",
            settings.max_token_candidates,
            settings.token_catalog_refresh_seconds,
        )

    # ------------------------------------------------------------------
    # helpers
    # ------------------------------------------------------------------
    def symbol_of(self, address: str) -> str:
        tok = self.registry.get(address)
        return tok.symbol if tok else address[:6]

    def token_of(self, address: str) -> Token | None:
        return self.registry.get(address)

    def eth_per_token(self, token: Token) -> float | None:
        if token.key == WETH.lower():
            return 1.0
        return self.book.prices_eth.get(token.key)

    def to_eth(self, token: Token, raw: float) -> float | None:
        price = self.eth_per_token(token)
        if price is None:
            return None
        return (raw / 10 ** token.decimals) * price

    def from_eth(self, token: Token, eth: float) -> int | None:
        price = self.eth_per_token(token)
        if not price:
            return None
        return int(eth / price * 10 ** token.decimals)

    def universe(self, cfg: EngineConfig) -> list[Token]:
        tokens = self.book.universe(cfg.hub_tokens, cfg.start_tokens)
        blacklisted = {b["address"].lower() for b in cfg.blacklist}
        return [t for t in tokens if t.key not in blacklisted]

    def gas_price(self, cfg: EngineConfig) -> int:
        block = self.rpc.block("latest")
        base = int(block.get("baseFeePerGas", "0x0"), 16) if block else 0
        return int(base * (1.125 ** max(0, cfg.base_fee_buffer_blocks))) + int(cfg.priority_tip_gwei * 1e9)

    def gas_units(self, route: Route) -> int:
        units = BASE_GAS
        for edge in route.edges:
            units += (
                GAS_PER_V2_LEG
                if edge.pool.kind == "v2"
                else GAS_PER_V3_LEG
                if edge.pool.kind == "v3"
                else GAS_PER_ADAPTER.get(edge.pool.kind, GAS_PER_V3_LEG)
            )
        return int(units * 1.15)

    def notional_cap_raw(
        self,
        cfg: EngineConfig,
        start: Token,
        pool_kinds: set[str] | None = None,
    ) -> int:
        configured_cap = cfg.max_trade_weth if cfg.max_trade_weth else cfg.max_trade_notional_eth
        cap_eth = min(float(configured_cap), MAX_TRADE_ETH) if configured_cap else MAX_TRADE_ETH
        if pool_kinds is None:
            available, _lender = self.lenders.max_available(start)
        else:
            available, _lender = self.lenders.max_available_for_route(start, pool_kinds)
        if available <= 0:
            return 0
        raw_cap: int | None = None
        if cap_eth:
            raw_cap = self.from_eth(start, float(cap_eth))
        if raw_cap is None:
            raw_cap = int(available * 0.5) if available else 0
        if available:
            raw_cap = min(raw_cap, int(available * 0.98))
        return max(0, raw_cap)

    # ------------------------------------------------------------------
    def prepare(self, cfg: EngineConfig, block: int) -> None:
        """Refresh pool state + lender capacity and rebuild the edge graph."""
        if settings.auto_token_discovery and not cfg.start_tokens and not cfg.hub_tokens:
            self.catalog.maybe_refresh(self.registry)
        universe = self.universe(cfg)
        if not universe:
            raise RuntimeError("no tradable tokens in universe")
        changed = len(universe) != len(self._universe) or {t.key for t in universe} != {t.key for t in self._universe}
        dynamic = settings.auto_token_discovery and not cfg.start_tokens and not cfg.hub_tokens
        rotating = dynamic and (not self.book.pools or time.time() - self.book.last_discovery >= max(30.0, settings.pool_refresh_seconds / 10.0))
        if changed or rotating:
            self.book.discover(universe, force=dynamic)
            self._universe = universe
            self._edges_sig = None
        lender_universe = self.book.active_tokens(universe) if dynamic else universe
        if not lender_universe:
            lender_universe = universe[: settings.token_discovery_batch] if dynamic else universe
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_book = pool.submit(self.book.refresh, block)
            f_lend = pool.submit(self.lenders.refresh, lender_universe, block)
            f_book.result()
            f_lend.result()

        sig = (
            block,
            tuple(sorted(p.key for p in self.book.pools.values())),
            cfg.min_pool_weth,
            tuple(cfg.hub_tokens),
            tuple(cfg.start_tokens),
        )
        if sig != self._edges_sig:
            allowed = {t.key for t in universe}
            pools = [
                p for p in self.book.pools.values()
                if p.token0.lower() in allowed and p.token1.lower() in allowed
                and p.is_ready() and (p.depth_eth >= cfg.min_pool_weth or p.depth_eth == 0.0)
            ]
            self._edges = build_edges(pools, cfg.min_pool_weth)
            self._edges_sig = sig

    # ------------------------------------------------------------------
    def scan(self, cfg: EngineConfig, block: int) -> ScanResult:
        started = time.time()
        gas_price = self.gas_price(cfg)
        plans_by_depth: dict[int, list[Plan]] = {}
        misses_by_depth: dict[int, list[Plan]] = {}
        seen: set[str] = set()
        scanned = 0
        loops_found = 0
        depths = sorted({int(depth) for depth in cfg.leg_counts})
        hist: dict[int, int] = {depth: 0 for depth in depths}
        candidate_hist: dict[int, int] = {depth: 0 for depth in depths}
        nodes = 0
        per_leg_budget = weighted_leg_budgets(depths, settings.max_route_nodes)
        per_depth_loop_limit = max(1, min(80, int(settings.max_results_per_leg)))

        start_symbols = cfg.start_tokens or [t.symbol for t in self._universe]
        for start_symbol in start_symbols:
            start = self.registry.get(start_symbol)
            if start is None:
                continue
            cap = self.notional_cap_raw(cfg, start)
            if cap <= 0:
                continue
            price = self.eth_per_token(start) or 0.0
            floor = max(int(cap * 0.02), int(10 ** start.decimals * 0.001))
            probe = max(floor, int(cap * 0.35))
            edges = self._edges
            if not edges.get(start.key):
                continue
            for legs in cfg.leg_counts:
                stats: dict = {}
                loops = find_loops(
                    edges, start.address, probe,
                    min_legs=legs, max_legs=legs,
                    max_nodes=per_leg_budget.get(legs, settings.max_route_nodes),
                    min_profit_bps=cfg.scan_floor_bps,
                    loss_tolerance_per_leg=0.012,
                    max_results=per_depth_loop_limit,
                    stats=stats,
                )
                nodes += stats.get("nodes", 0)
                found_count = stats.get("loops_found", len(loops))
                loops_found += found_count
                hist[legs] = hist.get(legs, 0) + found_count
                for route, out in loops:
                    key = "|".join(f"{e.pool.identity}:{e.token_in.lower()}" for e in route.edges)
                    if key in seen:
                        continue
                    seen.add(key)
                    route_kinds = {edge.pool.kind for edge in route.edges}
                    route_cap = self.notional_cap_raw(cfg, start, route_kinds)
                    if route_cap <= 0:
                        continue
                    route_floor = max(1, min(floor, route_cap))
                    plan = self._size(route, start, route_cap, route_floor, gas_price, cfg, probe)
                    if plan is None:
                        continue
                    if plan.net_raw > 0 and (self.to_eth(start, plan.net_raw) or 0) >= cfg.min_profit_eth:
                        plans_by_depth.setdefault(legs, []).append(plan)
                        candidate_hist[legs] = candidate_hist.get(legs, 0) + 1
                    else:
                        misses_by_depth.setdefault(legs, []).append(plan)

        plans = depth_balanced(
            (plan for group in plans_by_depth.values() for plan in group),
            lambda plan: plan.legs,
            40,
            sort_key=lambda plan: -plan.net_raw,
            start_offset=block,
        )
        misses = depth_balanced(
            (plan for group in misses_by_depth.values() for plan in group),
            lambda plan: plan.legs,
            8,
            sort_key=lambda plan: -plan.net_raw,
            start_offset=block,
        )
        return ScanResult(
            plans=plans,
            misses=misses,
            scanned=max(nodes, loops_found),
            loops_found=loops_found,
            legs_histogram=hist,
            legs_candidate_histogram=candidate_hist,
            elapsed_ms=int((time.time() - started) * 1000),
        )

    # ------------------------------------------------------------------
    def _size(self, route: Route, start: Token, cap: int, floor: int, gas_price: int, cfg: EngineConfig, probe: int) -> Plan | None:
        depth = max(1.0, cfg.v3_depth_multiplier)
        quote = lambda x: route.quote_local(x) if depth == 1.0 else amm.route_amount_out(  # noqa: E731
            [(e.pool, e.token_in, e.token_out) for e in route.edges], x, depth)
        amount, gross = amm.optimal_input(quote, floor, cap)
        if amount <= 0:
            return None
        units = self.gas_units(route)
        gas_wei = units * gas_price
        price = self.eth_per_token(start) or 0.0
        gas_cost_raw = (gas_wei / 1e18) / price * 10 ** start.decimals if price else 0.0
        lender, note = self.lenders.best_for_route(
            start, amount, {edge.pool.kind for edge in route.edges},
        )
        fee_bps = lender.fee_bps if lender else 0.0
        flash_fee = amount * fee_bps / 10_000.0
        net = gross - flash_fee - gas_cost_raw
        return Plan(
            route=route, start=start, amount=amount, gross_raw=gross, gas_units=units,
            gas_price=gas_price, gas_cost_raw=gas_cost_raw, flash_fee_raw=flash_fee,
            net_raw=net, lender=lender, probe=probe, legs=route.n_legs,
            notes=[note] if note != "ok" else [],
        )

    # ------------------------------------------------------------------
    def exact_quote(self, route: Route, amount: int, block: int) -> tuple[int, list[dict], bool]:
        """Chain on-chain quotes leg by leg. Returns (out, legs, fully_verified)."""
        amt = amount
        legs: list[dict] = []
        verified = True
        for edge in route.edges:
            pool = edge.pool
            entry = {
                "dex": pool.dex_name, "kind": pool.kind, "pool": pool.address,
                "dex_key": pool.dex,
                "fee": pool.adapter_fee,
                "pool_id": pool.pool_id or None,
                "token0": pool.token0,
                "token1": pool.token1,
                "tick_spacing": pool.tick_spacing if pool.kind == "v4" else None,
                "hooks": pool.hooks if pool.kind == "v4" else None,
                "adapter_data": (
                    "0x" + pool.adapter_data(edge.token_in, edge.token_out).hex()
                    if pool.kind in ("balancer", "curve", "v4")
                    else None
                ),
                "token_in": self.symbol_of(edge.token_in), "token_out": self.symbol_of(edge.token_out),
                "amount_in": str(amt),
            }
            if pool.kind == "v2":
                out = amm.pool_amount_out(pool, edge.token_in, amt)
                entry["source"] = "reserves"
            elif pool.kind == "v3" and (dex := DEX_BY_KEY.get(pool.dex)) and dex.quoter:
                try:
                    data = codec.quote_v3_single(dex.quoter, edge.token_in, edge.token_out, amt, pool.fee)
                    res = self.rpc.eth_call(dex.quoter, data, block)
                    out = codec.decode_quote_v3(res)[0]
                    entry["source"] = "quoter_v2"
                except Exception as exc:  # noqa: BLE001
                    entry["source"] = "quoter_failed"
                    entry["error"] = redact_rpc_urls(str(exc))[:160]
                    verified = False
                    out = amm.pool_amount_out(pool, edge.token_in, amt, 5.0)
            elif pool.kind == "balancer":
                try:
                    call_data = codec.quote_balancer_single(
                        pool.pool_id, edge.token_in, edge.token_out, amt,
                    )
                    result = self.rpc.eth_call(
                        DEX_BY_KEY["balancer_v2"].factory, call_data, block,
                    )
                    deltas = codec.decode(["int256[]"], result)[0]
                    out = abs(int(deltas[1]))
                    if out <= 0:
                        raise ValueError("Balancer returned a non-positive output")
                    entry["source"] = "balancer_vault_query"
                except Exception as exc:  # noqa: BLE001
                    entry["source"] = "balancer_quote_failed"
                    entry["error"] = redact_rpc_urls(str(exc))[:160]
                    verified = False
                    out = 0
            elif pool.kind == "curve":
                try:
                    if pool.curve_i is None or pool.curve_j is None:
                        raise ValueError("Curve coin indexes are missing")
                    i, j = pool.curve_i, pool.curve_j
                    if edge.token_in.lower() == pool.token1.lower():
                        i, j = j, i
                    method = pool.curve_method
                    call_data = codec.quote_curve(
                        pool.address, edge.token_in, i, j, amt, method,
                    )
                    result = self.rpc.eth_call(pool.address, call_data, block)
                    out = int(result, 16)
                    if out <= 0 and method == 0:
                        call_data = codec.quote_curve(
                            pool.address, edge.token_in, i, j, amt, 1,
                        )
                        result = self.rpc.eth_call(pool.address, call_data, block)
                        out = int(result, 16)
                        pool.curve_method = 1
                    if out <= 0:
                        raise ValueError("Curve returned a non-positive output")
                    entry["source"] = "curve_get_dy"
                except Exception as exc:  # noqa: BLE001
                    entry["source"] = "curve_quote_failed"
                    entry["error"] = redact_rpc_urls(str(exc))[:160]
                    verified = False
                    out = 0
            elif pool.kind == "v4":
                try:
                    token0 = pool.token0
                    token1 = pool.token1
                    zero_for_one = edge.token_in.lower() == token0.lower()
                    call_data = codec.quote_uniswap_v4_single(
                        token0,
                        token1,
                        pool.fee,
                        pool.tick_spacing,
                        pool.hooks,
                        zero_for_one,
                        amt,
                        pool.hook_data,
                    )
                    result = self.rpc.eth_call(UNISWAP_V4_QUOTER, call_data, block)
                    out = codec.decode(["uint256", "uint256"], result)[0]
                    if int(out) <= 0:
                        raise ValueError("V4 quoter returned a non-positive output")
                    entry["source"] = "uniswap_v4_quoter"
                except Exception as exc:  # noqa: BLE001
                    entry["source"] = "uniswap_v4_quote_failed"
                    entry["error"] = redact_rpc_urls(str(exc))[:160]
                    verified = False
                    out = 0
            else:
                entry["source"] = "unsupported_adapter"
                verified = False
                out = 0
            entry["amount_out"] = str(out)
            legs.append(entry)
            amt = out
            if amt <= 0:
                break
        return amt, legs, verified

    def pools_payload(self, route: Route) -> list[dict]:
        return route.legs_payload(self.symbol_of)
