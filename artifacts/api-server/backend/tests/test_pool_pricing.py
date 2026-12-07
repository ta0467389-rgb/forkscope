import math
import unittest

from flasharb.app.chain import TokenRegistry, WETH
from flasharb.app.pools import Pool, PoolBook

USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
SHIB = "0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE"
UNKNOWN = "0x0000000000000000000000000000000000000999"


def v2(address, token0, token1, reserve0, reserve1):
    return Pool(
        address=address,
        dex="uniswap_v2",
        kind="v2",
        fee=3000,
        token0=token0,
        token1=token1,
        reserve0=reserve0,
        reserve1=reserve1,
    )


class PoolPricingTests(unittest.TestCase):
    def test_eth_usd_and_stable_only_token_are_decimal_correct(self):
        book = PoolBook(None, TokenRegistry())
        eth_usdc = v2(
            "0x0000000000000000000000000000000000000101",
            WETH,
            USDC,
            100 * 10**18,
            300_000 * 10**6,
        )
        shib_usdc = v2(
            "0x0000000000000000000000000000000000000102",
            USDC,
            SHIB,
            100_000 * 10**6,
            100_000_000_000 * 10**18,
        )
        book.pools = {eth_usdc.key: eth_usdc, shib_usdc.key: shib_usdc}

        book._recompute_prices()

        self.assertEqual(book.eth_price_usd, 3000.0)
        self.assertEqual(book.prices_eth[WETH.lower()], 1.0)
        self.assertEqual(book.prices_eth[USDC], 1 / 3000)
        self.assertAlmostEqual(book.prices_eth[SHIB.lower()], 1e-6 / 3000, delta=1e-18)

    def test_direct_weth_price_wins_and_unknown_token_stays_unpriced(self):
        registry = TokenRegistry()
        registry.add_raw("UNPRICED", UNKNOWN, 18)
        book = PoolBook(None, registry)
        pools = [
            v2("0x0000000000000000000000000000000000000201", WETH, USDC, 100 * 10**18, 300_000 * 10**6),
            v2("0x0000000000000000000000000000000000000202", USDC, SHIB, 100_000 * 10**6, 100_000_000_000 * 10**18),
            v2("0x0000000000000000000000000000000000000203", SHIB, WETH, 100_000_000_000 * 10**18, 50 * 10**18),
            v2("0x0000000000000000000000000000000000000204", SHIB, UNKNOWN, 10**24, 10**24),
        ]
        book.pools = {pool.key: pool for pool in pools}

        book._recompute_prices()

        self.assertAlmostEqual(book.prices_eth[SHIB.lower()], 50 / 100_000_000_000)
        self.assertNotIn(UNKNOWN, book.prices_eth)

    def test_reversed_weth_stable_order_preserves_eth_usd_price(self):
        book = PoolBook(None, TokenRegistry())
        pool = v2(
            "0x0000000000000000000000000000000000000301",
            USDC,
            WETH,
            300_000 * 10**6,
            100 * 10**18,
        )
        book.pools = {pool.key: pool}

        book._recompute_prices()

        self.assertEqual(book.eth_price_usd, 3000.0)

    def test_malformed_or_overflowing_reserves_are_ignored(self):
        for bad_reserve in (float("inf"), 10**400):
            with self.subTest(bad_reserve=type(bad_reserve).__name__):
                book = PoolBook(None, TokenRegistry())
                pool = v2(
                    "0x0000000000000000000000000000000000000401",
                    WETH,
                    USDC,
                    bad_reserve,
                    300_000 * 10**6,
                )
                book.pools = {pool.key: pool}

                book._recompute_prices()

                self.assertIsNone(book.eth_price_usd)
                self.assertTrue(all(math.isfinite(price) and price > 0 for price in book.prices_eth.values()))
                self.assertEqual(pool.depth_eth, 0.0)

    def test_token_decimals_must_fit_erc20_uint8(self):
        registry = TokenRegistry()
        for decimals in (-1, 256, 10**3):
            with self.subTest(decimals=decimals):
                with self.assertRaises(ValueError):
                    registry.add_raw("INVALID", UNKNOWN, decimals)


if __name__ == "__main__":
    unittest.main()
