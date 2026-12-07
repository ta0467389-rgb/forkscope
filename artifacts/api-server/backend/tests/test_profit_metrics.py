import unittest
from decimal import Decimal

from flasharb.service import FlashArbService


class FakeCursor:
    def __init__(self, documents):
        self.documents = documents

    async def to_list(self, length=None):
        return self.documents if length is None else self.documents[:length]


class FakeCollection:
    def __init__(self, documents=None):
        self.documents = documents or []

    def find(self, _query=None, _projection=None):
        return FakeCursor(self.documents)

    async def count_documents(self, query):
        if not query:
            return len(self.documents)
        return 0

    async def find_one(self, _query):
        return None


class FakeDatabase:
    def __init__(self, candidates):
        self.candidates = FakeCollection(candidates)
        self.jobs = FakeCollection()
        self.kv = FakeCollection()
        self.fork_activity = FakeCollection()


class ProfitMetricsTests(unittest.IsolatedAsyncioTestCase):
    async def test_full_count_and_profit_tiers_use_corrected_economic_net(self):
        documents = []
        for index in range(2001):
            gross = 0.5
            price = 1.0
            if index == 0:
                gross, price = 100.0, 10.0  # Recorded net is high, but raw units imply only 0.5 ETH.
            elif index == 1:
                gross = 100.0  # Corrected net remains below the 1,000 ETH tier.
            elif index == 2:
                gross = 10_000.0
            raw_profit = int(Decimal(str(gross)) / Decimal(str(price)) * Decimal(10**18))
            if index == 0:
                raw_profit = 50_000_000_000_000_000
            documents.append({
                "_id": f"candidate-{index}",
                "route": f"route-{index}",
                "historical": index < 100,
                "created_at": index,
                "last_validated_at": 0,
                "fork_replay": {"amount": "1000000000000000000", "decimals": 18, "price_eth": price},
                "fork": {
                    "passed": True,
                    "status": "landed",
                    "profit_raw": str(raw_profit),
                    "profit_eth": gross,
                    "gas_cost_eth": 0.01,
                    "net_profit_eth": gross - 0.01,
                },
            })

        service = FlashArbService(FakeDatabase(documents))
        result = await service.fork_validation()

        self.assertEqual(result["validated"], 2001)
        self.assertEqual(result["fresh_validated"], 1901)
        self.assertEqual(result["historical_validated"], 100)
        self.assertEqual([tier["validated_routes"] for tier in result["profit_tiers"]], [2, 2, 2, 1])
        self.assertEqual(result["profit_tier_basis"], "corrected_economic_net_after_gas")


if __name__ == "__main__":
    unittest.main()
