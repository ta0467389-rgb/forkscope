import unittest
from types import SimpleNamespace

from flasharb.app.layer2 import LAYER2_STATE_KEY, Layer2Scanner
from flasharb.layer2_worker import Layer2LiveWorker


class MemoryStore:
    def __init__(self):
        self.values = {}

    def get_json(self, key):
        return self.values.get(key)

    def set_json(self, key, value):
        self.values[key] = value


class Layer2ScannerTests(unittest.TestCase):
    def test_separate_worker_is_importable(self):
        self.assertIsNotNone(Layer2LiveWorker)

    def test_scan_timestamp_is_persisted(self):
        store = MemoryStore()
        scanner = Layer2Scanner(store)
        route = SimpleNamespace(
            edges=[
                SimpleNamespace(pool=SimpleNamespace(identity="pool-a"), token_in="token-a"),
                SimpleNamespace(pool=SimpleNamespace(identity="pool-b"), token_in="token-b"),
            ],
            label=lambda symbol_of: "WETH → WETH",
        )
        plan = SimpleNamespace(route_key="route-a", route=route, start=object(), net_raw=1)
        price_scanner = SimpleNamespace(to_eth=lambda _start, _value: 1.2, symbol_of=lambda _address: "WETH")

        scanner.observe_scan([plan], 100, price_scanner)

        persisted = store.get_json(LAYER2_STATE_KEY)
        self.assertEqual(persisted["last_scan_block"], 100)
        self.assertGreater(persisted["last_scan_at"], 0)
        self.assertEqual(persisted["unique_estimated_routes"], 1)


if __name__ == "__main__":
    unittest.main()
