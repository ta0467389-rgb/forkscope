"""Mainnet addresses, token registry and DEX descriptors.

The registry is deliberately data-driven: any ERC-20 can be added at runtime
(``POST /api/tokens``) and used as the *start* token of a route, so the engine
is not restricted to WETH-denominated loops.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Iterable

from eth_utils import is_address, to_checksum_address

ZERO = "0x0000000000000000000000000000000000000000"

# --------------------------------------------------------------------------
# Core protocol addresses (Ethereum mainnet)
# --------------------------------------------------------------------------
WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
BALANCER_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8"
AAVE_V3_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
UNI_V3_ROUTER = "0xE592427A0AEce92De3Edee1F18E0157C05861564"
UNI_V3_QUOTER = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e"
UNI_V2_ROUTER = "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D"
PANCAKE_V3_FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865"
PANCAKE_V3_ROUTER = "0x1b81D678ffb9C0263b24A97847620C99d213eB14"
PANCAKE_V3_QUOTER = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997"
UNISWAP_V4_POOL_MANAGER = "0x000000000004444c5dc75cB358380D2e3dE08A90"
UNISWAP_V4_STATE_VIEW = "0x7ffe42c4a5deea5b0fec41c94c136cf115597227"
UNISWAP_V4_QUOTER = "0x52f0E24D1c21C8a0cb1e5a5DD6198556BD9E1203"
CURVE_REGISTRY = "0x0000000022D53366457F9d5E68Ec105046FC4383"
FLASHBOTS_RELAY = "https://relay.flashbots.net"


@dataclass(frozen=True)
class Dex:
    key: str
    name: str
    kind: str  # "v2" | "v3"
    factory: str
    fees: tuple[int, ...] = ()      # v3 fee tiers in hundredths of a bip
    router: str | None = None       # v3 swap router (v2 swaps go straight to the pair)
    quoter: str | None = None       # v3 quote contract


# v2 forks: constant product, reserves readable from the pair
V2_DEXES: tuple[Dex, ...] = (
    Dex("uniswap_v2", "Uniswap V2", "v2", "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f"),
    Dex("sushi", "SushiSwap", "v2", "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac"),
    Dex("shibaswap", "ShibaSwap", "v2", "0x115934131916C8b277DD010Ee02de363c09d037c"),
    Dex("pancake_v2", "PancakeSwap V2", "v2", "0x1097053Fd2ea711dad45caCcc45EfF7548fCB362"),
)

# concentrated liquidity
V3_DEXES: tuple[Dex, ...] = (
    Dex("uniswap_v3", "Uniswap V3", "v3", "0x1F98431c8aD98523631AE4a59f267346ea31F984",
        fees=(100, 500, 3000, 10000), router=UNI_V3_ROUTER, quoter=UNI_V3_QUOTER),
    Dex("pancake_v3", "PancakeSwap V3", "v3", PANCAKE_V3_FACTORY,
        fees=(100, 500, 2500, 10000), router=PANCAKE_V3_ROUTER, quoter=PANCAKE_V3_QUOTER),
)

DEX_BY_KEY: dict[str, Dex] = {d.key: d for d in (*V2_DEXES, *V3_DEXES)}
DEX_BY_KEY.update({
    "balancer_v2": Dex("balancer_v2", "Balancer V2", "balancer", BALANCER_VAULT),
    "curve": Dex("curve", "Curve", "curve", CURVE_REGISTRY),
    "uniswap_v4": Dex("uniswap_v4", "Uniswap V4", "v4", UNISWAP_V4_POOL_MANAGER),
})


# --------------------------------------------------------------------------
# Token registry
# --------------------------------------------------------------------------
@dataclass
class Token:
    symbol: str
    address: str
    decimals: int
    # liquidity tier used when picking intermediate hops; 1 = hub, 2 = satellite
    tier: int = 2
    blacklisted: bool = False
    note: str = ""

    @property
    def key(self) -> str:
        return self.address.lower()


_SEED: tuple[tuple[str, str, int, int], ...] = (
    ("WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18, 1),
    ("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, 1),
    ("USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6, 1),
    ("DAI", "0x6B175474E89094C44Da98b954EedeAC495271d0F", 18, 1),
    ("WBTC", "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", 8, 1),
    ("wstETH", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", 18, 1),
    ("LINK", "0x514910771AF9Ca656af840dff83E8264EcF986CA", 18, 1),
    ("UNI", "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", 18, 1),
    ("AAVE", "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9", 18, 1),
    ("CRV", "0xD533a949740bb3306d119CC777fa900bA034cd52", 18, 1),
    ("LDO", "0x5A98FcBEA516Cf06857215779Fd812CA3beF1B32", 18, 2),
    ("PEPE", "0x6982508145454Ce325dDbE47a25d4ec3d2311933", 18, 2),
    ("SHIB", "0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE", 18, 2),
    ("MKR", "0x9f8F72aA9304c8B593d555F12eF6589cC3A579A2", 18, 2),
    ("stETH", "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", 18, 2),
    ("FRAX", "0x853d955aCEf822Db058eb8505911ED77F175b99e", 18, 2),
    ("GNO", "0x6810e776880C02933D47DB1b9fc05908e5386b96", 18, 2),
    ("SNX", "0xC011a73ee8576Fb46F5E1c5751cA3B9Fe0af2a6F", 18, 2),
    ("COMP", "0xc00e94Cb662C3520282E6f5717214004A7f26888", 18, 2),
    ("ENS", "0xC18360217D8F7Ab5e7c516566761Ea12Ce7F9D72", 18, 2),
    ("BAL", "0xba100000625a3754423978a60c9317c58a424e3D", 18, 2),
    ("GRT", "0xc944E90C64B2c07662A292be6244BDf05Cda44a7", 18, 2),
    ("MATIC", "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0", 18, 2),
    ("cbETH", "0xBe9895146f7AF43049ca1c1AE358B0541Ea49704", 18, 2),
    ("rETH", "0xae78736Cd615f374D3085123A210448E74Fc6393", 18, 2),
    ("USDe", "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3", 18, 2),
    ("sUSDe", "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497", 18, 2),
)


class TokenRegistry:
    """Case-insensitive registry keyed by symbol and address."""

    def __init__(self) -> None:
        self._by_addr: dict[str, Token] = {}
        self._by_symbol: dict[str, Token] = {}
        for symbol, address, decimals, tier in _SEED:
            self.add(Token(symbol, to_checksum_address(address.lower()), decimals, tier))

    # -- mutation ------------------------------------------------------
    def add(self, token: Token) -> Token:
        if isinstance(token.decimals, bool) or not isinstance(token.decimals, int) or not 0 <= token.decimals <= 255:
            raise ValueError("token decimals must be an integer from 0 to 255")
        token.address = to_checksum_address(token.address.lower())
        self._by_addr[token.key] = token
        self._by_symbol[token.symbol.upper()] = token
        return token

    def add_raw(self, symbol: str, address: str, decimals: int = 18, tier: int = 2) -> Token:
        if not is_address(address):
            raise ValueError(f"invalid token address: {address}")
        return self.add(Token(symbol.upper(), address, decimals, tier))

    def set_decimals(self, address: str, decimals: int) -> None:
        if isinstance(decimals, bool) or not isinstance(decimals, int) or not 0 <= decimals <= 255:
            raise ValueError("token decimals must be an integer from 0 to 255")
        tok = self._by_addr.get(address.lower())
        if tok and decimals != tok.decimals:
            self._by_addr[tok.key] = replace(tok, decimals=decimals)
            self._by_symbol[tok.symbol.upper()] = self._by_addr[tok.key]

    # -- lookup --------------------------------------------------------
    def get(self, symbol_or_address: str) -> Token | None:
        if not symbol_or_address:
            return None
        if is_address(symbol_or_address):
            return self._by_addr.get(symbol_or_address.lower())
        return self._by_symbol.get(symbol_or_address.upper())

    def require(self, symbol_or_address: str) -> Token:
        tok = self.get(symbol_or_address)
        if tok is None:
            raise KeyError(f"unknown token {symbol_or_address}")
        return tok

    def all(self) -> list[Token]:
        return list(self._by_addr.values())

    def symbols(self) -> list[str]:
        return sorted(t.symbol for t in self._by_addr.values())

    def select(self, symbols: Iterable[str]) -> list[Token]:
        out: list[Token] = []
        seen: set[str] = set()
        for s in symbols:
            tok = self.get(s)
            if tok and tok.key not in seen:
                out.append(tok)
                seen.add(tok.key)
        return out


registry = TokenRegistry()


def to_base(token: Token, human: float) -> int:
    return int(human * (10 ** token.decimals))


def from_base(token: Token, raw: int) -> float:
    return raw / (10 ** token.decimals)
