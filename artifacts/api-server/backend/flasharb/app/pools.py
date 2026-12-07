"""Pool discovery and per-block state cache.

* discovery walks every configured factory for each token pair (V2 ``getPair``,
  V3 ``getPool`` per fee tier) and keeps the pools that actually exist;
* refresh pulls reserves / sqrt-price+liquidity for all of them in batched
  JSON-RPC calls, one round trip per ~200 pools.
"""
from __future__ import annotations

import itertools
import logging
import math
import time
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from typing import Iterable, Sequence

import httpx
from eth_utils import keccak

from . import codec
from .chain import (
    BALANCER_VAULT,
    DEX_BY_KEY,
    UNISWAP_V4_POOL_MANAGER,
    UNISWAP_V4_STATE_VIEW,
    V2_DEXES,
    V3_DEXES,
    Token,
    TokenRegistry,
    WETH,
)
from .rpc import RpcClient, RpcError
from .settings import settings

log = logging.getLogger(__name__)
Q96 = 1 << 96
BALANCER_PROTOCOL_API = settings.balancer_pool_api_url
V4_INITIALIZE_TOPIC = "0x" + keccak(
    text="Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"
).hex()
ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"


@dataclass
class Pool:
    address: str
    dex: str
    kind: str            # v2 | v3 | balancer | curve | v4
    fee: int             # v3: hundredths of a bip (500 = 0.05%); v2: ignored
    token0: str
    token1: str
    reserve0: int = 0
    reserve1: int = 0
    sqrt_price_x96: int = 0
    liquidity: int = 0
    current_fee: int | None = None
    updated_block: int = 0
    depth_eth: float = 0.0
    pool_id: str = ""
    curve_i: int | None = None
    curve_j: int | None = None
    curve_method: int = 0
    tick_spacing: int = 0
    hooks: str = ZERO_ADDRESS
    hook_data: bytes = b""
    protocol_type: str = ""

    @property
    def dex_name(self) -> str:
        d = DEX_BY_KEY.get(self.dex)
        return d.name if d else self.dex

    @property
    def fee_bps(self) -> float:
        if self.kind == "v4" and self.fee & 0x800000:
            return (self.current_fee or 0) / 100.0
        if self.kind in ("v3", "v4"):
            return (self.fee & 0x7FFFFF) / 100.0
        if self.kind == "v2" and self.dex == "pancake_v2":
            return 25.0
        return 30.0

    @property
    def adapter_fee(self) -> int:
        if self.kind == "v2":
            return 2_500 if self.dex == "pancake_v2" else 3_000
        return self.fee if self.kind in ("v3", "v4") else 0

    @property
    def key(self) -> str:
        if self.kind in ("balancer", "curve", "v4"):
            return f"{self.address.lower()}:{self.pool_id.lower()}:{self.token0.lower()}:{self.token1.lower()}"
        return self.address.lower()

    @property
    def identity(self) -> str:
        """Underlying pool identity, used to prevent reusing one market in a loop."""
        if self.kind == "v4":
            return self.pool_id.lower()
        return self.address.lower()

    def tokens(self) -> tuple[str, str]:
        return self.token0, self.token1

    def is_ready(self) -> bool:
        if self.kind == "v2":
            return self.reserve0 > 0 and self.reserve1 > 0
        if self.kind in ("v3", "v4"):
            return self.liquidity > 0 and self.sqrt_price_x96 > 0
        return self.reserve0 > 0 and self.reserve1 > 0

    # -- virtual reserves ------------------------------------------------
    def virtual_reserves(self) -> tuple[float, float]:
        """Raw (token0, token1) reserves; V3 uses the in-range virtual reserves."""
        if self.kind not in ("v3", "v4"):
            return float(self.reserve0), float(self.reserve1)
        if not self.liquidity or not self.sqrt_price_x96:
            return 0.0, 0.0
        x = self.liquidity * Q96 / self.sqrt_price_x96
        y = self.liquidity * self.sqrt_price_x96 / Q96
        return x, y

    def price_1_per_0(self) -> float:
        """Human price of token0 in units of token1."""
        if self.kind not in ("v3", "v4"):
            if not self.reserve0:
                return 0.0
            return (self.reserve1 / self.reserve0)
        if not self.sqrt_price_x96:
            return 0.0
        return (self.sqrt_price_x96 / Q96) ** 2

    def adapter_data(self, token_in: str, token_out: str) -> bytes:
        """Return the exact adapter payload expected by AtomicFlashExecutor."""
        if self.kind == "balancer":
            pool_id = bytes.fromhex(self.pool_id.removeprefix("0x"))
            return codec.encode_args(["bytes32", "bytes"], [pool_id, b""])
        if self.kind == "curve":
            if self.curve_i is None or self.curve_j is None:
                raise ValueError("Curve coin indices are missing")
            if token_in.lower() == self.token0.lower():
                i, j = self.curve_i, self.curve_j
            elif token_in.lower() == self.token1.lower():
                i, j = self.curve_j, self.curve_i
            else:
                raise ValueError("Curve pool does not contain the input token")
            return codec.encode_args(["uint256", "uint256", "uint8"], [i, j, self.curve_method])
        if self.kind == "v4":
            return codec.encode_args(
                ["int24", "address", "bytes"],
                [self.tick_spacing, self.hooks, self.hook_data],
            )
        return b""


@dataclass
class PoolBook:
    rpc: RpcClient
    registry: TokenRegistry
    pools: dict[str, Pool] = field(default_factory=dict)
    prices_eth: dict[str, float] = field(default_factory=dict)
    eth_price_usd: float | None = None
    last_discovery: float = 0.0
    last_refresh: float = 0.0
    last_block: int = 0
    errors: int = 0
    discovery_tokens: int = 0
    active_token_batch: int = 0
    discovery_cursor: int = 0
    v4_cache: dict[str, Pool] = field(default_factory=dict)
    v4_indexed_pairs: set[tuple[str, str]] = field(default_factory=set)
    v4_last_head: int = 0
    balancer_raw_cache: list[dict] = field(default_factory=list)
    balancer_cache_time: float = 0.0
    curve_raw_cache: list[dict] = field(default_factory=list)
    curve_cache_time: float = 0.0

    @staticmethod
    def _raw_balance(value: object, decimals: int) -> int:
        try:
            amount = Decimal(str(value))
            if not amount.is_finite() or amount <= 0:
                return 0
            return int(amount * (Decimal(10) ** decimals))
        except (InvalidOperation, ValueError, TypeError):
            return 0

    def _discover_balancer(self, tokens: Sequence[Token]) -> dict[str, Pool]:
        """Fetch Balancer V2 pool IDs, then represent each supported token pair."""
        active = {token.key: token for token in tokens}
        if not active:
            return {}
        query = """
        query DiscoverPools($first: Int!, $skip: Int!) {
          poolGetPools(
            first: $first, skip: $skip,
            where: { chainIn: [MAINNET], protocolVersionIn: [2] }
          ) {
            id address type protocolVersion poolTokens { address balance }
          }
        }
        """
        found: dict[str, Pool] = {}
        if not self.balancer_raw_cache or time.time() - self.balancer_cache_time > 300:
            raw_rows: list[dict] = []
            try:
                skip = 0
                for _ in range(5):
                    response = httpx.post(
                        settings.balancer_pool_api_url,
                        json={"query": query, "variables": {"first": 1000, "skip": skip}},
                        timeout=20.0,
                    )
                    response.raise_for_status()
                    body = response.json()
                    if body.get("errors"):
                        raise ValueError("Balancer pool index returned GraphQL errors")
                    rows = body.get("data", {}).get("poolGetPools") or []
                    raw_rows.extend(rows)
                    if len(rows) < 1000:
                        break
                    skip += len(rows)
                self.balancer_raw_cache = raw_rows
                self.balancer_cache_time = time.time()
            except Exception as exc:  # noqa: BLE001
                log.warning("Balancer pool discovery unavailable: %s", type(exc).__name__)
        for row in self.balancer_raw_cache:
            if int(row.get("protocolVersion") or 2) != 2:
                continue
            address = str(row.get("address") or "")
            pool_id = str(row.get("id") or "")
            raw_tokens = row.get("poolTokens") or []
            token_balances: dict[str, int] = {}
            for item in raw_tokens:
                addr = str(item.get("address") or "").lower()
                token = active.get(addr)
                if token:
                    token_balances[addr] = self._raw_balance(
                        item.get("balance"), token.decimals,
                    )
            relevant = [addr for addr, balance in token_balances.items() if balance > 0]
            if not address.startswith("0x") or len(pool_id) != 66 or len(relevant) < 2:
                continue
            for addr0, addr1 in itertools.combinations(relevant[:8], 2):
                token0, token1 = active[addr0], active[addr1]
                pool = Pool(
                    address=address,
                    dex="balancer_v2",
                    kind="balancer",
                    fee=0,
                    token0=token0.address,
                    token1=token1.address,
                    reserve0=token_balances[addr0],
                    reserve1=token_balances[addr1],
                    pool_id=pool_id,
                    protocol_type=str(row.get("type") or ""),
                )
                found[pool.key] = pool
        return found

    def _discover_curve(self, tokens: Sequence[Token]) -> dict[str, Pool]:
        """Index Curve main pools and expand multi-coin pools into token edges."""
        active = {token.key: token for token in tokens}
        if not active:
            return {}
        found: dict[str, Pool] = {}
        if not self.curve_raw_cache or time.time() - self.curve_cache_time > 300:
            try:
                response = httpx.get(settings.curve_pool_api_url, timeout=20.0)
                response.raise_for_status()
                self.curve_raw_cache = response.json().get("data", {}).get("poolData") or []
                self.curve_cache_time = time.time()
            except Exception as exc:  # noqa: BLE001
                log.warning("Curve pool discovery unavailable: %s", type(exc).__name__)
        for row in self.curve_raw_cache:
            if row.get("isBroken"):
                continue
            address = str(row.get("address") or "")
            raw_coins = row.get("coinsAddresses") or []
            coin_balances = {
                str(coin.get("address") or "").lower(): self._raw_balance(
                    coin.get("poolBalance"), int(coin.get("decimals") or 18),
                )
                for coin in row.get("coins") or []
                if isinstance(coin, dict)
            }
            usable: list[tuple[int, Token]] = []
            for index, raw in enumerate(raw_coins):
                token = active.get(str(raw).lower())
                if token and coin_balances.get(token.key, 0) > 0:
                    usable.append((index, token))
            for (i, token0), (j, token1) in itertools.combinations(usable, 2):
                pool = Pool(
                    address=address,
                    dex="curve",
                    kind="curve",
                    fee=0,
                    token0=token0.address,
                    token1=token1.address,
                    reserve0=coin_balances[token0.key],
                    reserve1=coin_balances[token1.key],
                    curve_i=i,
                    curve_j=j,
                    protocol_type=str(row.get("name") or ""),
                )
                found[pool.key] = pool
        return found

    @staticmethod
    def _topic_address(address: str) -> str:
        return "0x" + address.lower().removeprefix("0x").rjust(64, "0")

    def _v4_topic_filters(
        self,
        tokens: Sequence[Token],
        dynamic_pairs: list[tuple[Token, Token]] | None,
    ) -> list[list[object]]:
        if dynamic_pairs:
            anchors = list({a.key: a for a, _ in dynamic_pairs}.values())
            candidates = list({b.key: b for _, b in dynamic_pairs}.values())
            groups = [candidates[i:i + 100] for i in range(0, len(candidates), 100)] or [[]]
            filters: list[list[object]] = []
            anchor_topics = [self._topic_address(token.address) for token in anchors]
            for group in groups:
                candidate_topics = [self._topic_address(token.address) for token in group]
                filters.append([V4_INITIALIZE_TOPIC, None, anchor_topics, candidate_topics])
                filters.append([V4_INITIALIZE_TOPIC, None, candidate_topics, anchor_topics])
            return filters

        addresses = list({token.key: token for token in tokens}.values())
        groups = [addresses[i:i + 32] for i in range(0, len(addresses), 32)]
        filters: list[list[object]] = []
        for i, left in enumerate(groups):
            for j in range(i, len(groups)):
                right = groups[j]
                left_topics = [self._topic_address(token.address) for token in left]
                right_topics = [self._topic_address(token.address) for token in right]
                filters.append([V4_INITIALIZE_TOPIC, None, left_topics, right_topics])
                if i != j:
                    filters.append([V4_INITIALIZE_TOPIC, None, right_topics, left_topics])
        return filters

    def _discover_v4(
        self,
        tokens: Sequence[Token],
        dynamic_pairs: list[tuple[Token, Token]] | None,
    ) -> dict[str, Pool]:
        """Index PoolManager Initialize events and recover each active PoolKey."""
        active = {token.key for token in tokens}
        if len(active) < 2:
            return {}
        if dynamic_pairs:
            pairs = list({tuple(sorted((a.key, b.key))) for a, b in dynamic_pairs})
        else:
            pairs = [
                tuple(sorted((a.key, b.key)))
                for i, a in enumerate(tokens)
                for b in tokens[i + 1:]
            ]
        unseen = [pair for pair in pairs if pair not in self.v4_indexed_pairs]
        if unseen or pairs:
            token_by_key = {token.key: token for token in tokens}
            if dynamic_pairs:
                anchor_keys = {a.key for a, _ in dynamic_pairs}
                candidate_keys = {
                    b.key for a, b in dynamic_pairs
                    if not unseen or tuple(sorted((a.key, b.key))) in unseen
                }
                anchor_tokens = [token_by_key[key] for key in anchor_keys if key in token_by_key]
                candidate_tokens = [token_by_key[key] for key in candidate_keys if key in token_by_key]
                groups = [candidate_tokens[i:i + 100] for i in range(0, len(candidate_tokens), 100)]
                filters = []
                anchor_topics = [self._topic_address(token.address) for token in anchor_tokens]
                for group in groups:
                    group_topics = [self._topic_address(token.address) for token in group]
                    filters.extend([
                        [V4_INITIALIZE_TOPIC, None, anchor_topics, group_topics],
                        [V4_INITIALIZE_TOPIC, None, group_topics, anchor_topics],
                    ])
            else:
                relevant = [token_by_key[key] for pair in unseen for key in pair if key in token_by_key]
                filters = self._v4_topic_filters(relevant, None)

            try:
                head = self.rpc.block_number()
                start = max(0, settings.uniswap_v4_discovery_from_block)
                if not unseen:
                    start = max(start, self.v4_last_head + 1)
                for topics in filters:
                    cursor = start
                    span = 500_000
                    while cursor <= head:
                        end = min(head, cursor + span - 1)
                        query = {
                            "address": UNISWAP_V4_POOL_MANAGER,
                            "fromBlock": hex(cursor),
                            "toBlock": hex(end),
                            "topics": topics,
                        }
                        try:
                            logs = self.rpc.call("eth_getLogs", [query])
                        except Exception:
                            if span <= 10_000:
                                raise
                            span = max(10_000, span // 2)
                            continue
                        for entry in logs or []:
                            event_topics = entry.get("topics") or []
                            if len(event_topics) < 4:
                                continue
                            token0 = "0x" + str(event_topics[2])[-40:]
                            token1 = "0x" + str(event_topics[3])[-40:]
                            if token0.lower() not in active or token1.lower() not in active:
                                continue
                            try:
                                fee, tick_spacing, hooks, sqrt_price_x96, _tick = codec.decode(
                                    ["uint24", "int24", "address", "uint160", "int24"],
                                    str(entry.get("data") or ""),
                                )
                                pool = Pool(
                                    address=UNISWAP_V4_POOL_MANAGER,
                                    dex="uniswap_v4",
                                    kind="v4",
                                    fee=int(fee),
                                    token0=token0,
                                    token1=token1,
                                    sqrt_price_x96=int(sqrt_price_x96),
                                    pool_id=str(event_topics[1]).lower(),
                                    tick_spacing=int(tick_spacing),
                                    hooks=str(hooks),
                                )
                                self.v4_cache[pool.key] = pool
                            except Exception:
                                continue
                        cursor = end + 1
                        if span < 500_000:
                            span = min(500_000, span * 2)
                self.v4_indexed_pairs.update(unseen)
                self.v4_last_head = max(self.v4_last_head, head)
            except Exception as exc:  # noqa: BLE001
                log.warning("Uniswap V4 pool discovery unavailable: %s", type(exc).__name__)

        return {
            key: pool for key, pool in self.v4_cache.items()
            if pool.token0.lower() in active and pool.token1.lower() in active
        }

    # ------------------------------------------------------------------
    def universe(self, hub_symbols: Sequence[str], start_symbols: Sequence[str]) -> list[Token]:
        """Tokens that participate in the graph.

        Empty filters activate automatic catalog mode.  The registry is capped
        at the configured candidate count; discovery rotates a bounded active
        batch so 6,000 candidates never become an O(n²) RPC request.
        """
        if not hub_symbols and not start_symbols:
            return self.registry.all()[:settings.max_token_candidates]
        out: dict[str, Token] = {}
        for sym in list(hub_symbols) + list(start_symbols):
            tok = self.registry.get(sym)
            if tok:
                out[tok.key] = tok
        return list(out.values())

    def discover(self, tokens: Sequence[Token], force: bool = False) -> int:
        """Find pools for every pair of ``tokens`` across all factories."""
        dynamic = not force and len(tokens) > 96
        if not force and self.pools and (time.time() - self.last_discovery) < 300:
            return len(self.pools)
        query_tokens = list(tokens)
        dynamic_pairs: list[tuple[Token, Token]] | None = None
        if len(tokens) > 96:
            anchors = [t for t in tokens if t.tier == 1][:4]
            if not anchors:
                anchors = list(tokens[:4])
            anchor_keys = {t.key for t in anchors}
            candidates = [t for t in tokens if t.key not in anchor_keys]
            batch_size = max(25, settings.token_discovery_batch)
            if candidates:
                start = self.discovery_cursor % len(candidates)
                selected = candidates[start:start + batch_size]
                if len(selected) < batch_size:
                    selected += candidates[:batch_size - len(selected)]
                self.discovery_cursor = (start + len(selected)) % len(candidates)
                query_tokens = anchors + selected
                dynamic_pairs = [(anchor, candidate) for anchor in anchors for candidate in selected]
            self.active_token_batch = len(query_tokens)
        else:
            self.active_token_batch = len(query_tokens)
        pairs: list[tuple[Token, Token]] = dynamic_pairs or []
        if dynamic_pairs is None:
            for i, a in enumerate(query_tokens):
                for b in query_tokens[i + 1:]:
                    pairs.append((a, b))

        calls: list[tuple[str, str]] = []
        meta: list[tuple[str, str, str, str, int]] = []  # dex, kind, fee, token0, token1
        for a, b in pairs:
            for dex in V2_DEXES:
                calls.append((dex.factory, codec.get_pair(dex.factory, a.address, b.address)))
                meta.append((dex.key, "v2", 0, a.address, b.address))
            for dex in V3_DEXES:
                for fee in dex.fees:
                    calls.append((dex.factory, codec.get_pool(dex.factory, a.address, b.address, fee)))
                    meta.append((dex.key, "v3", fee, a.address, b.address))

        results = self.rpc.eth_calls(calls, chunk=400)
        found: dict[str, Pool] = {}
        for (dex_key, kind, fee, t0, t1), res in zip(meta, results):
            if isinstance(res, Exception) or not res or int(res, 16) == 0:
                continue
            addr = "0x" + res[-40:]
            pool = Pool(address=addr, dex=dex_key, kind=kind, fee=fee, token0=t0, token1=t1)
            found[pool.key] = pool

        # canonical token ordering for v2/v3 pools
        need_order = [p for p in found.values() if p.kind in ("v2", "v3")]
        if need_order:
            order_calls: list[tuple[str, str]] = []
            for p in need_order:
                order_calls.append((p.address, codec.token0(p.address)))
            res = self.rpc.eth_calls(order_calls, chunk=400)
            for p, r in zip(need_order, res):
                if isinstance(r, Exception) or not r:
                    continue
                try:
                    chain0 = "0x" + r[-40:]
                except Exception:
                    continue
                a, b = p.token0, p.token1
                p.token0 = chain0
                p.token1 = b if a.lower() == chain0.lower() else a

        found.update(self._discover_balancer(query_tokens))
        found.update(self._discover_curve(query_tokens))
        found.update(self._discover_v4(query_tokens, dynamic_pairs))

        # Preserve fresh state when rediscovering a pool already in the book.
        for key, pool in found.items():
            old = self.pools.get(key)
            if old:
                pool.reserve0, pool.reserve1 = old.reserve0, old.reserve1
                pool.sqrt_price_x96, pool.liquidity = old.sqrt_price_x96, old.liquidity
                pool.current_fee = old.current_fee
                pool.updated_block = old.updated_block
                pool.depth_eth = old.depth_eth

        # In automatic mode keep only the current bounded batch.  The cursor
        # advances on the next discovery pass, so all catalog entries are
        # eventually tested without retaining tens of thousands of pools.
        self.pools = found
        self.last_discovery = time.time()
        self.discovery_tokens = len(tokens)
        log.info("discovered %d pools across %d catalog tokens (active batch %d)",
                 len(found), len(tokens), self.active_token_batch)
        return len(found)

    def active_tokens(self, universe: Sequence[Token]) -> list[Token]:
        """Return only tokens present in the currently active pool batch."""
        keys = {p.token0.lower() for p in self.pools.values()} | {p.token1.lower() for p in self.pools.values()}
        return [t for t in universe if t.key in keys]

    # ------------------------------------------------------------------
    def refresh(self, block: int | None = None) -> int:
        """Refresh reserves for all pools in a single batched round trip."""
        if not self.pools:
            return 0
        pools = list(self.pools.values())
        tag = block if block else "latest"

        calls: list[tuple[str, str]] = []
        plan: list[tuple[Pool, str, int | None]] = []
        for p in pools:
            if p.kind == "v2":
                calls.append((p.address, codec.get_reserves(p.address)))
                plan.append((p, "v2", None))
            elif p.kind == "v3":
                calls.append((p.address, codec.v3_slot0(p.address)))
                plan.append((p, "slot0", None))
                calls.append((p.address, codec.v3_liquidity(p.address)))
                plan.append((p, "liq", None))
            elif p.kind == "balancer":
                calls.append((BALANCER_VAULT, codec.balancer_get_pool_tokens(p.pool_id)))
                plan.append((p, "balancer_tokens", None))
            elif p.kind == "curve":
                calls.append((p.address, codec.curve_balance(p.curve_i or 0)))
                plan.append((p, "curve_i", p.curve_i or 0))
                calls.append((p.address, codec.curve_balance(p.curve_j or 0)))
                plan.append((p, "curve_j", p.curve_j or 0))
            elif p.kind == "v4":
                calls.append(codec.v4_slot0(UNISWAP_V4_STATE_VIEW, p.pool_id))
                plan.append((p, "v4_slot0", None))
                calls.append(codec.v4_liquidity(UNISWAP_V4_STATE_VIEW, p.pool_id))
                plan.append((p, "liq", None))
        results = self.rpc.eth_calls(calls, block=tag, chunk=800)

        liquidity: dict[str, int] = {}
        for (pool, kind, _index), res in zip(plan, results):
            if isinstance(res, Exception) or not res:
                continue
            try:
                if kind == "v2":
                    r0, r1, _ = codec.decode(["uint112", "uint112", "uint32"], res)
                    pool.reserve0, pool.reserve1 = int(r0), int(r1)
                elif kind == "liq":
                    liquidity[pool.key] = int(res, 16)
                elif kind == "slot0":
                    decoded = codec.decode(["uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool"], res)
                    pool.sqrt_price_x96 = int(decoded[0])
                elif kind == "v4_slot0":
                    sqrt_price, _tick, _protocol_fee, current_lp_fee = codec.decode(
                        ["uint160", "int24", "uint24", "uint24"], res,
                    )
                    pool.sqrt_price_x96 = int(sqrt_price)
                    pool.current_fee = int(current_lp_fee)
                elif kind == "balancer_tokens":
                    addresses, balances, _last_change = codec.decode(
                        ["address[]", "uint256[]", "uint256"], res,
                    )
                    balance_by_address = {
                        address.lower(): int(balance)
                        for address, balance in zip(addresses, balances)
                    }
                    pool.reserve0 = balance_by_address.get(pool.token0.lower(), 0)
                    pool.reserve1 = balance_by_address.get(pool.token1.lower(), 0)
                elif kind in ("curve_i", "curve_j"):
                    balance = int(res, 16)
                    if kind == "curve_i":
                        pool.reserve0 = balance
                    else:
                        pool.reserve1 = balance
            except Exception:
                continue
        for pool in pools:
            if pool.kind in ("v3", "v4") and pool.key in liquidity:
                pool.liquidity = liquidity[pool.key]
            pool.updated_block = block or 0

        self.last_refresh = time.time()
        self.last_block = block or self.last_block
        self._recompute_prices()
        return len(pools)

    # ------------------------------------------------------------------
    def _recompute_prices(self) -> None:
        """Build ETH-per-token prices from liquid, decimal-normalized pools.

        WETH/stable pools anchor ETH/USD (stables are assumed to target $1).
        Direct WETH pools take precedence; stablecoin pools price otherwise
        unpriced tokens. Tokens without a reference pool remain absent.
        """
        stablecoins = {
            "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            "0xdac17f958d2ee523a2206206994597c13d831ec7",
            "0x6b175474e89094c44da98b954eedeac495271d0f",
        }

        def human_reserves(pool: Pool) -> tuple[float, float]:
            try:
                raw0, raw1 = pool.virtual_reserves()
                token0, token1 = self.registry.get(pool.token0), self.registry.get(pool.token1)
                if token0 is None or token1 is None:
                    return 0.0, 0.0
                human0 = raw0 / (10 ** token0.decimals)
                human1 = raw1 / (10 ** token1.decimals)
            except (OverflowError, TypeError, ValueError):
                return 0.0, 0.0
            if not math.isfinite(human0) or not math.isfinite(human1) or human0 <= 0 or human1 <= 0:
                return 0.0, 0.0
            return human0, human1

        # Pick the most liquid available ETH/stable market rather than whichever
        # pool happens to appear first in the cache.
        eth_refs: list[tuple[float, float]] = []
        for pool in self.pools.values():
            if not pool.is_ready():
                continue
            a, b = pool.token0.lower(), pool.token1.lower()
            if WETH.lower() not in (a, b) or not ({a, b} & stablecoins):
                continue
            h0, h1 = human_reserves(pool)
            eth_qty, stable_qty = (h0, h1) if a == WETH.lower() else (h1, h0)
            if eth_qty > 0 and stable_qty > 0:
                price = stable_qty / eth_qty
                depth_eth = min(eth_qty, stable_qty / price) if price > 0 else 0.0
                if math.isfinite(price) and math.isfinite(depth_eth) and depth_eth > 0:
                    eth_refs.append((price, depth_eth))
        eth_price_usd = max(eth_refs, key=lambda item: item[1])[0] if eth_refs else 0.0
        self.eth_price_usd = eth_price_usd if math.isfinite(eth_price_usd) and eth_price_usd > 0 else None
        prices: dict[str, float] = {WETH.lower(): 1.0}
        if self.eth_price_usd is not None:
            stable_prices = {stable: 1.0 / self.eth_price_usd for stable in stablecoins}
            prices.update({
                address: price for address, price in stable_prices.items()
                if math.isfinite(price) and price > 0
            })

        direct: dict[str, tuple[float, float]] = {}
        fallback: dict[str, tuple[float, float]] = {}
        for pool in self.pools.values():
            if not pool.is_ready():
                continue
            a, b = pool.token0.lower(), pool.token1.lower()
            h0, h1 = human_reserves(pool)
            if h0 <= 0 or h1 <= 0:
                continue
            if WETH.lower() in (a, b):
                other = b if a == WETH.lower() else a
                if other == WETH.lower() or not self.registry.get(other):
                    continue
                eth_qty, other_qty = (h0, h1) if a == WETH.lower() else (h1, h0)
                price = eth_qty / other_qty
                depth_eth = min(eth_qty, other_qty * price)
                if math.isfinite(price) and price > 0 and math.isfinite(depth_eth) and depth_eth > 0 and (other not in direct or depth_eth > direct[other][1]):
                    direct[other] = (price, depth_eth)
            elif self.eth_price_usd is not None and ((a in stablecoins) != (b in stablecoins)):
                stable, other = (a, b) if a in stablecoins else (b, a)
                if other in stablecoins or not self.registry.get(other):
                    continue
                stable_qty, other_qty = (h0, h1) if a == stable else (h1, h0)
                price = (stable_qty / other_qty) / self.eth_price_usd
                depth_eth = min(stable_qty / self.eth_price_usd, other_qty * price)
                if math.isfinite(price) and price > 0 and math.isfinite(depth_eth) and depth_eth > 0 and (other not in fallback or depth_eth > fallback[other][1]):
                    fallback[other] = (price, depth_eth)
        prices.update({address: value[0] for address, value in fallback.items()})
        prices.update({address: value[0] for address, value in direct.items()})
        self.prices_eth = prices
        # pool depth filter
        for p in self.pools.values():
            if not p.is_ready():
                p.depth_eth = 0.0
                continue
            try:
                x, y = p.virtual_reserves()
                t0 = self.registry.get(p.token0)
                t1 = self.registry.get(p.token1)
                d0 = 10 ** (t0.decimals if t0 else 18)
                d1 = 10 ** (t1.decimals if t1 else 18)
                h0, h1 = x / d0, y / d1
            except (OverflowError, TypeError, ValueError):
                p.depth_eth = 0.0
                continue
            if not math.isfinite(h0) or not math.isfinite(h1):
                p.depth_eth = 0.0
                continue
            p0 = prices.get(p.token0.lower())
            p1 = prices.get(p.token1.lower())
            if p0 is None and p1 is None:
                p.depth_eth = 0.0
            elif p0 is None:
                depth = h1 * p1  # type: ignore[operator]
                p.depth_eth = depth if math.isfinite(depth) and depth > 0 else 0.0
            elif p1 is None:
                depth = h0 * p0
                p.depth_eth = depth if math.isfinite(depth) and depth > 0 else 0.0
            else:
                depth = min(h0 * p0, h1 * p1)
                p.depth_eth = depth if math.isfinite(depth) and depth > 0 else 0.0

    # ------------------------------------------------------------------
    def active(self, min_depth_eth: float) -> list[Pool]:
        return [p for p in self.pools.values() if p.is_ready() and (p.depth_eth >= min_depth_eth or p.depth_eth == 0.0)]

    def by_token(self, min_depth_eth: float) -> dict[str, list[Pool]]:
        out: dict[str, list[Pool]] = {}
        for p in self.active(min_depth_eth):
            out.setdefault(p.token0.lower(), []).append(p)
            out.setdefault(p.token1.lower(), []).append(p)
        return out
