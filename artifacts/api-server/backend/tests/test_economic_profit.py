import unittest

from flasharb.economic_profit import corrected_economic_net_profit_eth, corrected_economic_values, economic_check


class EconomicProfitTests(unittest.TestCase):
    def candidate(self, **fork):
        return {
            "fork_replay": {"amount": "2500000", "decimals": 6, "price_eth": 0.2},
            "fork": {
                "profit_raw": "10000000", "profit_eth": 2.0,
                "gas_cost_eth": 0.1, "net_profit_eth": 1.9, **fork,
            },
        }

    def test_raw_token_units_times_eth_per_token_produce_real_eth_values(self):
        candidate = self.candidate()
        values = corrected_economic_values(candidate)
        self.assertAlmostEqual(values["economic_amount_in_eth"], 0.5)
        self.assertAlmostEqual(values["economic_price_eth_per_token"], 0.2)
        self.assertAlmostEqual(values["economic_gross_profit_eth"], 2.0)
        self.assertAlmostEqual(values["economic_gas_cost_eth"], 0.1)
        self.assertAlmostEqual(values["economic_net_profit_eth"], 1.9)
        self.assertAlmostEqual(corrected_economic_net_profit_eth(candidate), 1.9)
        self.assertEqual(economic_check(candidate, 1.0), (True, None))

    def test_missing_raw_units_or_gas_fails_closed(self):
        missing_amount = self.candidate()
        del missing_amount["fork_replay"]["amount"]
        self.assertEqual(economic_check(missing_amount, 1.0), (False, "ECONOMIC_AMOUNT_UNAVAILABLE"))
        missing_gas = self.candidate()
        del missing_gas["fork"]["gas_cost_eth"]
        self.assertEqual(economic_check(missing_gas, 1.0), (False, "ECONOMIC_GROSS_OR_GAS_UNAVAILABLE"))

    def test_unreconciled_fork_values_fail_closed(self):
        inconsistent = self.candidate(profit_eth=99)
        self.assertEqual(economic_check(inconsistent, 1.0), (False, "ECONOMIC_GROSS_OR_GAS_UNAVAILABLE"))
        inconsistent_net = self.candidate(net_profit_eth=9)
        self.assertEqual(economic_check(inconsistent_net, 1.0), (False, "ECONOMIC_NET_MISMATCH"))

    def test_economic_net_below_configured_floor_does_not_pass(self):
        below = self.candidate(profit_raw="1000000", profit_eth=0.2, net_profit_eth=0.1)
        self.assertEqual(economic_check(below, 1.0), (False, "ECONOMIC_NET_BELOW_TARGET"))


if __name__ == "__main__":
    unittest.main()
