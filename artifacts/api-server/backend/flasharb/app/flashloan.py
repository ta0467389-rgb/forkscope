"""Flash-loan lender selection and capacity checks.

Two lenders are supported, both able to lend *any* token the route starts in:

* Balancer V2 Vault  - 0 fee, capacity = vault token balance, any ERC-20;
* Aave V3 Pool       - 5 bps premium, capacity = reserve aToken balance.

The engine picks the cheapest lender that can cover the principal.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass

from eth_utils import to_checksum_address

from . import codec
from .chain import AAVE_V3_POOL, BALANCER_VAULT, Token
from .rpc import RpcClient

log = logging.getLogger(__name__)

AAVE_PREMIUM_BPS = 5.0
BALANCER_PREMIUM_BPS = 0.0


@dataclass
class Lender:
    key: str
    name: str
    address: str
    kind: int          # 0 = balancer, 1 = aave
    fee_bps: float


LENDERS: tuple[Lender, ...] = (
    Lender("balancer", "Balancer V2", BALANCER_VAULT, 0, BALANCER_PREMIUM_BPS),
    Lender("aave", "Aave V3", AAVE_V3_POOL, 1, AAVE_PREMIUM_BPS),
)


class LenderBook:
    """Caches per-token lender capacity for the current block."""

    def __init__(self, rpc: RpcClient) -> None:
        self.rpc = rpc
        self._capacity: dict[tuple[str, str], int] = {}
        self._a_token: dict[str, str] = {}
        self.block = 0

    def refresh(self, tokens: list[Token], block: int) -> None:
        if not tokens:
            return
        self.block = block
        # Capacity is block-scoped. Drop the previous value before refreshing
        # so a failed RPC read cannot make an old reserve look spendable.
        for token in tokens:
            self._capacity.pop(("balancer", token.key), None)
            self._capacity.pop(("aave", token.key), None)
        # balancer holds the tokens itself
        bal_calls = [(t.address, codec.balance_of(t.address, BALANCER_VAULT)) for t in tokens]
        bal_res = self.rpc.batch([("eth_call", [{"to": addr, "data": data}, hex(block)]) for addr, data in bal_calls])
        for t, res in zip(tokens, bal_res):
            if isinstance(res, Exception) or not res:
                continue
            self._capacity[("balancer", t.key)] = int(res, 16)

        # aave: resolve aToken once per token, then read its balance
        missing = [t for t in tokens if t.key not in self._a_token]
        if missing:
            res = self.rpc.batch([("eth_call", [{"to": AAVE_V3_POOL, "data": codec.aave_reserve_data(AAVE_V3_POOL, t.address)}, hex(block)]) for t in missing])
            for t, out in zip(missing, res):
                if isinstance(out, Exception) or not out:
                    continue
                try:
                    self._a_token[t.key] = to_checksum_address(codec.decode_aave_reserve(out)["a_token"])
                except Exception:
                    continue
        a_tokens = [(t, self._a_token[t.key]) for t in tokens if t.key in self._a_token]
        if a_tokens:
            res = self.rpc.batch([("eth_call", [{"to": at, "data": codec.balance_of(at, at)}, hex(block)]) for _t, at in a_tokens])
            for (t, _at), out in zip(a_tokens, res):
                if isinstance(out, Exception) or not out:
                    continue
                self._capacity[("aave", t.key)] = int(out, 16)

    def capacity(self, lender: Lender, token: Token) -> int:
        return self._capacity.get((lender.key, token.key), 0)

    def best(
        self,
        token: Token,
        amount: int,
        *,
        exclude: set[str] | frozenset[str] | None = None,
    ) -> tuple[Lender | None, str]:
        """Cheapest lender with enough capacity (or the largest one if short)."""
        excluded = set(exclude or ())
        eligible = [l for l in LENDERS if l.key not in excluded]
        if not eligible:
            return None, "no eligible lender for this route"
        candidates = [l for l in eligible if self.capacity(l, token) >= amount]
        if candidates:
            return min(candidates, key=lambda l: l.fee_bps), "ok"
        largest = max(eligible, key=lambda l: self.capacity(l, token))
        if self.capacity(largest, token) <= 0:
            return None, "no eligible lender holds this token"
        return largest, f"capacity {self.capacity(largest, token)} < {amount}"

    def best_for_route(
        self,
        token: Token,
        amount: int,
        pool_kinds: set[str] | frozenset[str] | tuple[str, ...] | list[str],
    ) -> tuple[Lender | None, str]:
        """Avoid the Balancer Vault lender when a route also swaps through its Vault."""
        exclude = {"balancer"} if "balancer" in pool_kinds else None
        return self.best(token, amount, exclude=exclude)

    def max_available_for_route(
        self,
        token: Token,
        pool_kinds: set[str] | frozenset[str] | tuple[str, ...] | list[str],
    ) -> tuple[int, Lender | None]:
        """Largest lender capacity that can actually serve this route."""
        excluded = {"balancer"} if "balancer" in pool_kinds else set()
        eligible = [lender for lender in LENDERS if lender.key not in excluded]
        if not eligible:
            return 0, None
        lender = max(eligible, key=lambda item: self.capacity(item, token))
        capacity = self.capacity(lender, token)
        return (capacity, lender) if capacity > 0 else (0, None)

    def max_available(self, token: Token) -> tuple[int, Lender | None]:
        return self.max_available_for_route(token, ())
