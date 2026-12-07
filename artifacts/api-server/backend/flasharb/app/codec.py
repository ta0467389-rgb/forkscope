"""Hand-rolled ABI helpers for the handful of calls the engine needs.

Keeping these explicit (rather than pulling in contract objects for every pool)
makes the hot loop cheap and the wire format obvious.
"""
from __future__ import annotations

from typing import Any, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from eth_utils import keccak, to_checksum_address

_sel_cache: dict[str, str] = {}


def selector(signature: str) -> str:
    if signature not in _sel_cache:
        _sel_cache[signature] = "0x" + keccak(text=signature)[:4].hex()
    return _sel_cache[signature]


def encode_call(signature: str, types: Sequence[str], values: Sequence[Any]) -> str:
    return selector(signature) + abi_encode(list(types), list(values)).hex()


def encode_args(types: Sequence[str], values: Sequence[Any]) -> bytes:
    return abi_encode(list(types), list(values))


def _as_bytes32(value: str | bytes) -> bytes:
    if isinstance(value, bytes):
        raw = value
    else:
        raw = bytes.fromhex(value.removeprefix("0x"))
    if len(raw) != 32:
        raise ValueError("expected a 32-byte pool identifier")
    return raw


def decode(types: Sequence[str], data: str) -> tuple[Any, ...]:
    if not data or data in ("0x", "0x0"):
        raise ValueError("empty return data")
    raw = bytes.fromhex(data[2:] if data.startswith("0x") else data)
    return abi_decode(list(types), raw)


# --------------------------------------------------------------------------
# token
# --------------------------------------------------------------------------
def token_decimals(token: str) -> str:
    return selector("decimals()")


def token_symbol(token: str) -> str:
    return selector("symbol()")


def balance_of(token: str, holder: str) -> str:
    return encode_call("balanceOf(address)", ["address"], [to_checksum_address(holder)])


def approve(token: str, spender: str, amount: int) -> str:
    return encode_call("approve(address,uint256)", ["address", "uint256"], [to_checksum_address(spender), amount])


# --------------------------------------------------------------------------
# factories / pools
# --------------------------------------------------------------------------
def get_pair(factory: str, a: str, b: str) -> str:
    return encode_call("getPair(address,address)", ["address", "address"], [to_checksum_address(a), to_checksum_address(b)])


def get_pool(factory: str, a: str, b: str, fee: int) -> str:
    return encode_call("getPool(address,address,uint24)", ["address", "address", "uint24"], [to_checksum_address(a), to_checksum_address(b), fee])


def get_reserves(pair: str) -> str:
    return selector("getReserves()")


def balancer_get_pool_tokens(pool_id: str) -> str:
    return encode_call("getPoolTokens(bytes32)", ["bytes32"], [_as_bytes32(pool_id)])


def curve_balance(index: int) -> str:
    return encode_call("balances(uint256)", ["uint256"], [index])


def v4_slot0(state_view: str, pool_id: str) -> tuple[str, str]:
    return (
        state_view,
        encode_call("getSlot0(bytes32)", ["bytes32"], [_as_bytes32(pool_id)]),
    )


def v4_liquidity(state_view: str, pool_id: str) -> tuple[str, str]:
    return (
        state_view,
        encode_call("getLiquidity(bytes32)", ["bytes32"], [_as_bytes32(pool_id)]),
    )


def token0(pool: str) -> str:
    return selector("token0()")


def token1(pool: str) -> str:
    return selector("token1()")


def v3_slot0(pool: str) -> str:
    return selector("slot0()")


def v3_liquidity(pool: str) -> str:
    return selector("liquidity()")


def v3_fee(pool: str) -> str:
    return selector("fee()")


def get_amounts_out(router: str, amount_in: int, path: Sequence[str]) -> str:
    return encode_call(
        "getAmountsOut(uint256,address[])",
        ["uint256", "address[]"],
        [amount_in, [to_checksum_address(p) for p in path]],
    )


# QuoterV2.quoteExactInputSingle((address,address,uint256,uint24,uint160))
_QUOTE_SIG = "quoteExactInputSingle((address,address,uint256,uint24,uint160))"
_QUOTE_TYPES = ["(address,address,uint256,uint24,uint160)"]


def quote_v3_single(quoter: str, token_in: str, token_out: str, amount_in: int, fee: int) -> str:
    return encode_call(_QUOTE_SIG, _QUOTE_TYPES, [(to_checksum_address(token_in), to_checksum_address(token_out), amount_in, fee, 0)])


def decode_quote_v3(data: str) -> tuple[int, int, int, int]:
    out = decode(["uint256", "uint160", "uint32", "uint256"], data)
    return int(out[0]), int(out[1]), int(out[2]), int(out[3])


def quote_curve(pool: str, token_in: str, i: int, j: int, amount_in: int, method: int) -> str:
    """Build a Curve get_dy call matching the executor's exchange-method index."""
    if method in (0, 2):
        name = "get_dy" if method == 0 else "get_dy_underlying"
        return encode_call(
            f"{name}(int128,int128,uint256)",
            ["int128", "int128", "uint256"],
            [i, j, amount_in],
        )
    name = "get_dy" if method == 1 else "get_dy_underlying"
    return encode_call(
        f"{name}(uint256,uint256,uint256)",
        ["uint256", "uint256", "uint256"],
        [i, j, amount_in],
    )


def quote_balancer_single(
    pool_id: str, token_in: str, token_out: str, amount_in: int, user_data: bytes = b"",
) -> str:
    """Build a Vault queryBatchSwap for one exact-input pool hop."""
    pool_id_bytes = bytes.fromhex(pool_id.removeprefix("0x"))
    return encode_call(
        "queryBatchSwap(uint8,(bytes32,uint256,uint256,uint256,bytes)[],address[],(address,address,bool,bool))",
        [
            "uint8",
            "(bytes32,uint256,uint256,uint256,bytes)[]",
            "address[]",
            "(address,address,bool,bool)",
        ],
        [
            0,
            [(pool_id_bytes, 0, 1, amount_in, user_data)],
            [to_checksum_address(token_in), to_checksum_address(token_out)],
            (
                "0x0000000000000000000000000000000000000000",
                "0x0000000000000000000000000000000000000000",
                False,
                False,
            ),
        ],
    )


def quote_uniswap_v4_single(
    token0: str,
    token1: str,
    fee: int,
    tick_spacing: int,
    hooks: str,
    zero_for_one: bool,
    amount_in: int,
    hook_data: bytes = b"",
) -> str:
    """Build a V4Quoter exact-input call for one discovered PoolKey."""
    params_type = "((address,address,uint24,int24,address),bool,uint128,bytes)"
    params = (
        (
            to_checksum_address(token0),
            to_checksum_address(token1),
            int(fee),
            int(tick_spacing),
            to_checksum_address(hooks),
        ),
        bool(zero_for_one),
        int(amount_in),
        hook_data,
    )
    return encode_call(
        f"quoteExactInputSingle({params_type})",
        [params_type],
        [params],
    )


# --------------------------------------------------------------------------
# lending / flash loans
# --------------------------------------------------------------------------
def aave_reserve_data(pool: str, asset: str) -> str:
    return encode_call("getReserveData(address)", ["address"], [to_checksum_address(asset)])


_AAVE_RESERVE_TYPES = [
    "(uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
    "uint128", "uint128", "uint128", "uint128", "uint128", "uint40",
    "uint16", "address", "address", "address", "address", "uint128", "uint128", "uint128",
]


def decode_aave_reserve(data: str) -> dict[str, Any]:
    out = decode(_AAVE_RESERVE_TYPES, data)
    return {
        "liquidity_index": out[1],
        "a_token": out[8],
        "variable_debt_token": out[10],
        "unbacked": out[13],
    }


# --------------------------------------------------------------------------
# executor contract
# --------------------------------------------------------------------------
SWAP_TYPE = "(uint8,address,address,address,uint24,uint256)"
SWAP_TYPES = [f"{SWAP_TYPE}[]", "uint256", "uint256"]

EXECUTE_SIG = "execute(address,uint256,uint8,address,(uint8,address,address,address,uint24,uint256)[],uint256,uint256)"
EXECUTE_TYPES = ["address", "uint256", "uint8", "address", f"{SWAP_TYPE}[]", "uint256", "uint256"]
AUTO_SWAP_TYPE = "(uint8,address,address,address,uint24,uint256,bytes)"
AUTO_EXECUTE_SIG = (
    "execute(address,uint256,uint8,address,"
    "(uint8,address,address,address,uint24,uint256,bytes)[],uint256,uint256)"
)
AUTO_EXECUTE_TYPES = [
    "address", "uint256", "uint8", "address", f"{AUTO_SWAP_TYPE}[]", "uint256", "uint256",
]

ARBITRAGE_PARAMS_TYPE = "(address,address,uint24,uint256,uint256,uint256,uint256)"
USER_EXECUTOR_TYPES = ["address", "uint256", ARBITRAGE_PARAMS_TYPE]
EXECUTE_AAVE_SIG = f"executeAaveFlashArbitrage(address,uint256,{ARBITRAGE_PARAMS_TYPE})"
EXECUTE_BALANCER_SIG = f"executeBalancerFlashArbitrage(address,uint256,{ARBITRAGE_PARAMS_TYPE})"


def encode_user_executor_trade(
    token: str,
    amount: int,
    lender_kind: int,
    swaps: Sequence[tuple[int, str, str, str, int, int]],
    min_profit: int,
    deadline: int,
) -> str:
    """Encode the verified deployed AtomicFlashExecutor's two-leg ABI."""
    if len(swaps) != 2:
        raise ValueError("the configured executor accepts exactly two swap legs")
    first, second = swaps
    if int(first[0]) != 1 or int(second[0]) != 0:
        raise ValueError("the configured executor accepts Uniswap V3 then Uniswap V2 legs only")
    token_a = to_checksum_address(token)
    token_b = to_checksum_address(first[3])
    if (
        to_checksum_address(first[2]) != token_a
        or to_checksum_address(second[2]) != token_b
        or to_checksum_address(second[3]) != token_a
    ):
        raise ValueError("the configured executor requires a closed tokenA-tokenB-tokenA route")
    if int(first[4]) <= 0:
        raise ValueError("the Uniswap V3 leg must include a fee tier")
    if lender_kind not in (0, 1):
        raise ValueError("the configured executor supports Balancer or Aave flash loans only")
    params = (
        token_a,
        token_b,
        int(first[4]),
        int(first[5]),
        int(second[5]),
        int(deadline),
        int(min_profit),
    )
    signature = EXECUTE_BALANCER_SIG if lender_kind == 0 else EXECUTE_AAVE_SIG
    return encode_call(signature, USER_EXECUTOR_TYPES, [token_a, int(amount), params])


def decode_user_executor_trade(data: str) -> tuple[int, tuple[Any, ...]]:
    """Decode only the two verified trade entrypoints; reject other selectors."""
    raw = data.lower()
    if raw.startswith("0x"):
        raw = raw[2:]
    selector_value = "0x" + raw[:8]
    if selector_value == selector(EXECUTE_BALANCER_SIG).lower():
        lender_kind = 0
    elif selector_value == selector(EXECUTE_AAVE_SIG).lower():
        lender_kind = 1
    else:
        raise ValueError("transaction selector is not a supported deployed-executor trade")
    return lender_kind, decode(USER_EXECUTOR_TYPES, "0x" + raw[8:])


def decode_bundled_executor_trade(data: str) -> tuple[Any, ...]:
    """Decode the bundled multi-leg FlashArbExecutor entrypoint."""
    raw = data.lower()
    if raw.startswith("0x"):
        raw = raw[2:]
    if "0x" + raw[:8] != selector(EXECUTE_SIG).lower():
        raise ValueError("transaction selector is not a supported multi-leg executor trade")
    return decode(EXECUTE_TYPES, "0x" + raw[8:])


def encode_execute(
    token: str,
    amount: int,
    lender_kind: int,
    lender: str,
    swaps: Sequence[tuple[int, str, str, str, int, int]],
    min_profit: int,
    deadline: int,
) -> str:
    return encode_call(
        EXECUTE_SIG,
        EXECUTE_TYPES,
        [
            to_checksum_address(token),
            amount,
            lender_kind,
            to_checksum_address(lender),
            [(int(k), to_checksum_address(pool), to_checksum_address(tin), to_checksum_address(tout), int(fee), int(min_out)) for k, pool, tin, tout, fee, min_out in swaps],
            min_profit,
            deadline,
        ],
    )


def _swap_adapter_bytes(value: bytes | str) -> bytes:
    if isinstance(value, bytes):
        return value
    raw = str(value or "0x")
    if raw.startswith("0x"):
        raw = raw[2:]
    if len(raw) % 2:
        raise ValueError("adapter data must contain complete bytes")
    try:
        return bytes.fromhex(raw)
    except ValueError as exc:
        raise ValueError("adapter data must be hexadecimal") from exc


def encode_auto_execute(
    token: str,
    amount: int,
    lender_kind: int,
    lender: str,
    swaps: Sequence[tuple],
    min_profit: int,
    deadline: int,
) -> str:
    """Encode the isolated auto executor's adapter-aware route ABI."""
    normalized = []
    for swap in swaps:
        if len(swap) == 6:
            kind, pool, token_in, token_out, fee, min_out = swap
            extra = b""
        elif len(swap) == 7:
            kind, pool, token_in, token_out, fee, min_out, extra = swap
            extra = _swap_adapter_bytes(extra)
        else:
            raise ValueError("auto-executor swap legs must have six or seven fields")
        normalized.append((
            int(kind),
            to_checksum_address(pool),
            to_checksum_address(token_in),
            to_checksum_address(token_out),
            int(fee),
            int(min_out),
            extra,
        ))
    return encode_call(
        AUTO_EXECUTE_SIG,
        AUTO_EXECUTE_TYPES,
        [
            to_checksum_address(token),
            int(amount),
            int(lender_kind),
            to_checksum_address(lender),
            normalized,
            int(min_profit),
            int(deadline),
        ],
    )


def decode_auto_executor_trade(data: str) -> tuple[Any, ...]:
    raw = data.lower()
    if raw.startswith("0x"):
        raw = raw[2:]
    if "0x" + raw[:8] != selector(AUTO_EXECUTE_SIG).lower():
        raise ValueError("transaction selector is not a supported auto-executor trade")
    return decode(AUTO_EXECUTE_TYPES, "0x" + raw[8:])


def encode_profiled_executor_trade(
    profile: str,
    token: str,
    amount: int,
    lender_kind: int,
    lender: str,
    swaps: Sequence[tuple[int, str, str, str, int, int]],
    min_profit: int,
    deadline: int,
) -> str:
    """Encode a trade using the ABI of the verified executor profile."""
    if profile == "flasharb_multi":
        return encode_execute(token, amount, lender_kind, lender, swaps, min_profit, deadline)
    if profile == "flasharb_auto":
        return encode_auto_execute(token, amount, lender_kind, lender, swaps, min_profit, deadline)
    if profile == "atomic_two_leg":
        return encode_user_executor_trade(token, amount, lender_kind, swaps, min_profit, deadline)
    raise ValueError("configured executor profile is unsupported")


def encode_set_token_allowed(token: str, allowed: bool) -> str:
    return encode_call("setTokenAllowed(address,bool)", ["address", "bool"], [to_checksum_address(token), allowed])


def encode_set_token_allowed_batch(tokens: Sequence[str], allowed: bool) -> str:
    return encode_call(
        "setTokenAllowedBatch(address[],bool)",
        ["address[]", "bool"],
        [[to_checksum_address(token) for token in tokens], allowed],
    )


def encode_owner() -> str:
    return selector("owner()")


def encode_paused() -> str:
    return selector("paused()")


def encode_allowed(token: str) -> str:
    return encode_call("tokenAllowed(address)", ["address"], [to_checksum_address(token)])


def encode_allowed_token(token: str) -> str:
    return encode_call("allowedToken(address)", ["address"], [to_checksum_address(token)])


def encode_executor_address_getter(name: str) -> str:
    if name not in {
        "aavePool", "balancerVault", "uniswapV3Router", "v2Router",
        "AAVE_POOL", "BALANCER_VAULT", "SWAP_ROUTER",
        "PANCAKE_V3_ROUTER", "UNISWAP_V2_FACTORY", "SUSHI_V2_FACTORY",
        "SHIBASWAP_V2_FACTORY", "PANCAKE_V2_FACTORY",
        "UNISWAP_V3_FACTORY", "PANCAKE_V3_FACTORY",
        "UNISWAP_V4_POOL_MANAGER",
    }:
        raise ValueError("unsupported executor configuration getter")
    return selector(f"{name}()")


def encode_withdraw(token: str, to: str, amount: int) -> str:
    return encode_call("withdraw(address,address,uint256)", ["address", "address", "uint256"], [to_checksum_address(token), to_checksum_address(to), amount])


def encode_withdraw_eth(to: str, amount: int) -> str:
    return encode_call(
        "withdrawETH(address,uint256)",
        ["address", "uint256"],
        [to_checksum_address(to), amount],
    )
