import unittest

from flasharb.storage_safe import storage_safe


class StorageSafeTests(unittest.TestCase):
    def test_signed_64_bit_boundaries_and_booleans_remain_unchanged(self):
        value = {"minimum": -(2**63), "maximum": 2**63 - 1, "flag": True}
        self.assertEqual(storage_safe(value), value)

    def test_large_nested_token_amounts_remain_exact_decimal_strings(self):
        amount = 123456789012345678901234567890
        value = {"fork_replay": {"amount": amount, "steps": [{"amount_out": amount + 1}]}, "other": (amount - 1,)}

        self.assertEqual(
            storage_safe(value),
            {
                "fork_replay": {"amount": str(amount), "steps": [{"amount_out": str(amount + 1)}]},
                "other": [str(amount - 1)],
            },
        )


if __name__ == "__main__":
    unittest.main()
