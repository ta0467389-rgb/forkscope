import unittest
import threading
from types import SimpleNamespace
from unittest.mock import patch

from flasharb.app.forkcheck import ForkPool, _is_upstream_state_error, decode_revert_reason
from flasharb.app.rpc import redact_rpc_urls


class FakeForkRpc:
    def __init__(self):
        self.balance_reads = 0

    def call(self, method, _params):
        if method == "eth_getBalance":
            self.balance_reads += 1
            balance = 100 * 10**18 if self.balance_reads == 1 else 100 * 10**18 - 10**16
            return hex(balance)
        return "0x"


class FakeForkExecutor:
    address = "0x0000000000000000000000000000000000000003"
    signer_address = "0x0000000000000000000000000000000000000004"

    def configure_fork_route(self, *_args):
        pass

    def detect_profile(self):
        return "flasharb_auto"

    def build_tx(self, *_args, **_kwargs):
        return {}

    def sign(self, _tx):
        return b"local-test-signature"

    def send(self, _raw):
        return SimpleNamespace(status="submitted", tx_hash="0x" + "ab" * 32)

    def receipt(self, _tx_hash, timeout=30):
        return SimpleNamespace(status="landed", profit_raw=25 * 10**17, gas_used=100_000)


class ForkErrorTests(unittest.TestCase):
    def test_rpc_endpoint_urls_are_redacted_from_error_text(self):
        message = "provider https://rpc.example.test/v3/private-key rejected request"

        safe = redact_rpc_urls(message)

        self.assertNotIn("private-key", safe)
        self.assertIn("[redacted RPC endpoint]", safe)

    def test_state_errors_are_distinguished_from_real_executor_reverts(self):
        self.assertTrue(_is_upstream_state_error("historical state unavailable"))
        self.assertTrue(_is_upstream_state_error("HTTP timeout while loading block"))
        self.assertTrue(_is_upstream_state_error("all RPC endpoints failed: RemoteProtocolError"))
        self.assertEqual(decode_revert_reason("execution reverted: Unprofitable"), "Unprofitable")
        self.assertFalse(_is_upstream_state_error("execution reverted: Unprofitable"))

    def test_missing_anvil_is_reported_as_an_explicit_fork_blocker(self):
        pool = ForkPool.__new__(ForkPool)
        pool.available = lambda: False
        pool.checks = 0
        pool.error = None
        pool.last_check = None

        verdict = pool._check_once(
            block=123,
            start_token="0x0000000000000000000000000000000000000001",
            amount=1,
            lender_kind=0,
            lender_address="0x0000000000000000000000000000000000000002",
            swaps=[],
            deadline=0,
        )

        self.assertFalse(verdict.passed)
        self.assertEqual(verdict.status, "unavailable")
        self.assertEqual(verdict.reason, "ANVIL_NOT_INSTALLED")
        self.assertEqual(pool.checks, 1)
        self.assertEqual(pool.last_check["reason"], "ANVIL_NOT_INSTALLED")

    def test_landed_fork_passes_only_when_net_profit_clears_floor(self):
        pool = ForkPool.__new__(ForkPool)
        pool.available = lambda: True
        pool._lock = threading.RLock()
        pool._external = False
        pool._rpc = FakeForkRpc()
        pool._exec = FakeForkExecutor()
        pool._start = lambda: None
        pool._reset = lambda _block: None
        pool._ensure_executor = lambda: pool._exec.address
        pool.checks = 0
        pool.passes = 0
        pool.last_check = None
        pool.error = None

        with patch("flasharb.app.forkcheck.codec.encode_profiled_executor_trade", return_value=b"\x12"):
            verdict = pool._check_once(
                block=123,
                start_token="0x0000000000000000000000000000000000000001",
                amount=5 * 10**18,
                lender_kind=0,
                lender_address="0x0000000000000000000000000000000000000002",
                swaps=[],
                deadline=456,
                decimals=18,
                price_eth=1.0,
                min_profit_raw=10**18,
                minimum_net_profit_eth=1.0,
            )

        self.assertTrue(verdict.passed)
        self.assertEqual(verdict.status, "landed")
        self.assertAlmostEqual(verdict.net_profit_eth, 2.49)
        self.assertEqual(pool.checks, 1)
        self.assertEqual(pool.passes, 1)


if __name__ == "__main__":
    unittest.main()
