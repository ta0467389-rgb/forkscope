import asyncio
import os
from typing import Any

from eth_account import Account

from flasharb.app.rpc import redact_rpc_urls


class Signer:
    """Signs owner-approved mainnet transactions with EXECUTOR_PRIVATE_KEY."""

    def __init__(self, rpc: Any) -> None:
        self.rpc = rpc

    @staticmethod
    def configured() -> bool:
        return bool(os.environ.get("EXECUTOR_PRIVATE_KEY", "").strip())

    @staticmethod
    def address() -> str | None:
        key = os.environ.get("EXECUTOR_PRIVATE_KEY", "").strip()
        return Account.from_key(key).address if key else None

    def _send(self, tx: dict[str, Any], tip_gwei: float) -> str:
        key = os.environ["EXECUTOR_PRIVATE_KEY"].strip()
        account = Account.from_key(key)
        latest = self.rpc.block("latest")
        base_fee = int(latest.get("baseFeePerGas", "0x0"), 16)
        tip = int(tip_gwei * 1e9)
        nonce = int(self.rpc.call("eth_getTransactionCount", [account.address, "pending"]), 16)
        payload = {
            "chainId": 1, "nonce": nonce, "to": tx.get("to"), "data": tx["data"], "value": int(str(tx.get("value") or "0x0"), 16),
            "gas": int(tx["gas"]), "maxPriorityFeePerGas": tip, "maxFeePerGas": base_fee * 2 + tip, "type": 2,
        }
        if not payload["to"]:
            payload.pop("to")
        signed = account.sign_transaction(payload)
        return self.rpc.call("eth_sendRawTransaction", ["0x" + signed.raw_transaction.hex().removeprefix("0x")])

    async def send(self, tx: dict[str, Any], tip_gwei: float) -> str:
        try:
            return await asyncio.to_thread(self._send, tx, tip_gwei)
        except Exception as exc:
            raise ValueError(redact_rpc_urls(str(exc))[:240]) from exc

    async def estimate(self, tx: dict[str, Any]) -> int:
        return int(await asyncio.to_thread(self.rpc.call, "eth_estimateGas", [{k: v for k, v in tx.items() if k in {"from", "to", "data", "value"}}]), 16)

    async def receipt(self, tx_hash: str, attempts: int = 40) -> dict[str, Any] | None:
        for _ in range(attempts):
            receipt = await asyncio.to_thread(self.rpc.call, "eth_getTransactionReceipt", [tx_hash])
            if receipt:
                return receipt
            await asyncio.sleep(6)
        return None
