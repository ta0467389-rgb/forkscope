import unittest

from flasharb.app.pools import Pool
from flasharb.worker import _pool_from_cache, _pool_to_cache, exact_quote_can_clear_fork_floor


class WorkerScanningTests(unittest.TestCase):
    def test_exact_quote_screen_keeps_only_routes_that_can_clear_executor_floor(self):
        self.assertTrue(exact_quote_can_clear_fork_floor(1_101, 100.5, 1_000))
        self.assertFalse(exact_quote_can_clear_fork_floor(1_100, 100.5, 1_000))
        self.assertFalse(exact_quote_can_clear_fork_floor(-5_000, 50, 1_000))

    def test_cached_pool_round_trips_binary_hook_data(self):
        pool = Pool(
            address="0x0000000000000000000000000000000000000001",
            dex="uniswap_v4",
            kind="v4",
            fee=3000,
            token0="0x0000000000000000000000000000000000000002",
            token1="0x0000000000000000000000000000000000000003",
            pool_id="0x" + "11" * 32,
            hook_data=b"\x00\xff",
        )

        self.assertEqual(_pool_from_cache(_pool_to_cache(pool)), pool)


if __name__ == "__main__":
    unittest.main()
