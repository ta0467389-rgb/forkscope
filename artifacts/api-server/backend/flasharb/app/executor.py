"""Executor contract plumbing: deploy, simulate, sign and submit.

Supports three submission routes:
* ``direct``    – plain ``eth_sendRawTransaction`` (testnets, anvil forks);
* ``flashbots`` – private bundle to the Flashbots relay, never touches the
                  public mempool;
* ``auto``      – flashbots when a relay is reachable and an auth key exists,
                  otherwise direct when the operator explicitly allows it.
"""
from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence
from urllib.parse import urlparse

import httpx
from eth_account import Account
from eth_account.messages import encode_defunct
from eth_utils import keccak, to_checksum_address

from . import codec
from .chain import (
    AAVE_V3_POOL,
    BALANCER_VAULT,
    DEX_BY_KEY,
    PANCAKE_V3_ROUTER,
    UNISWAP_V4_POOL_MANAGER,
    UNI_V2_ROUTER,
    UNI_V3_ROUTER,
)
from .rpc import RpcClient, RpcError
from .settings import settings

log = logging.getLogger(__name__)
CONTRACTS = Path(__file__).resolve().parents[1] / "contracts"
ARTIFACT = CONTRACTS / "out" / "FlashArbExecutor.sol" / "FlashArbExecutor.json"
AUTO_ARTIFACT = CONTRACTS / "out" / "FlashArbAutoExecutor.sol" / "FlashArbAutoExecutor.json"
ATOMIC_ARTIFACT = CONTRACTS / "out" / "AtomicFlashExecutor.sol" / "AtomicFlashExecutor.json"
EXECUTED_TOPIC = "0x" + keccak(text="Executed(address,uint256,uint256,uint8,uint8)").hex()
AUTO_EXECUTED_TOPIC = "0x" + keccak(text="Executed(address,address,uint256,uint256,uint8,uint8)").hex()
ARBITRAGE_EXECUTED_TOPIC = "0x" + keccak(text="ArbitrageExecuted(address,address,uint256,uint256,uint256)").hex()


@dataclass
class TxResult:
    tx_hash: str
    status: str
    gas_used: int = 0
    effective_gas_price: int = 0
    block: int | None = None
    profit_raw: int = 0
    error: str | None = None
    raw: dict | None = None

    @property
    def gas_cost_wei(self) -> int:
        return self.gas_used * self.effective_gas_price


def load_artifact() -> dict:
    """Compiled artifact from contracts/out, or the embedded copy in the image."""
    if ARTIFACT.exists():
        return json.loads(ARTIFACT.read_text())
    from .artifact import ABI, BYTECODE

    return {"abi": ABI, "bytecode": {"object": BYTECODE.strip()}}


def load_auto_artifact() -> dict:
    """Compiled, separate artifact for the automated execution contract."""
    if not AUTO_ARTIFACT.exists():
        raise RuntimeError("auto executor artifact is missing; build contracts with Foundry first")
    return json.loads(AUTO_ARTIFACT.read_text())


def load_atomic_artifact() -> dict:
    """Load the Guardrails AtomicFlashExecutor build artifact."""
    if not ATOMIC_ARTIFACT.exists():
        raise RuntimeError("AtomicFlashExecutor artifact is missing; build contracts with Foundry first")
    return json.loads(ATOMIC_ARTIFACT.read_text())


MULTI_PROTOCOL_GETTERS = {
    "aavePool": "AAVE_POOL",
    "balancerVault": "BALANCER_VAULT",
    "uniswapV3Router": "SWAP_ROUTER",
    "pancakeV3Router": "PANCAKE_V3_ROUTER",
    "uniswapV2Factory": "UNISWAP_V2_FACTORY",
    "sushiV2Factory": "SUSHI_V2_FACTORY",
    "shibaswapV2Factory": "SHIBASWAP_V2_FACTORY",
    "pancakeV2Factory": "PANCAKE_V2_FACTORY",
    "uniswapV3Factory": "UNISWAP_V3_FACTORY",
    "pancakeV3Factory": "PANCAKE_V3_FACTORY",
}
MULTI_PROTOCOL_EXPECTED = {
    "aavePool": AAVE_V3_POOL,
    "balancerVault": BALANCER_VAULT,
    "uniswapV3Router": UNI_V3_ROUTER,
    "pancakeV3Router": PANCAKE_V3_ROUTER,
    "uniswapV2Factory": DEX_BY_KEY["uniswap_v2"].factory,
    "sushiV2Factory": DEX_BY_KEY["sushi"].factory,
    "shibaswapV2Factory": DEX_BY_KEY["shibaswap"].factory,
    "pancakeV2Factory": DEX_BY_KEY["pancake_v2"].factory,
    "uniswapV3Factory": DEX_BY_KEY["uniswap_v3"].factory,
    "pancakeV3Factory": DEX_BY_KEY["pancake_v3"].factory,
}
AUTO_PROTOCOL_GETTERS = {
    **MULTI_PROTOCOL_GETTERS,
    "uniswapV4PoolManager": "UNISWAP_V4_POOL_MANAGER",
}
AUTO_PROTOCOL_EXPECTED = {
    **MULTI_PROTOCOL_EXPECTED,
    "uniswapV4PoolManager": UNISWAP_V4_POOL_MANAGER,
}


class Executor:
    def __init__(self, rpc: RpcClient, address: str = "", signer_key: str = "", chain_id: int = 1) -> None:
        self.rpc = rpc
        self.address = to_checksum_address(address) if address else ""
        self.chain_id = chain_id
        self._account = Account.from_key(signer_key) if signer_key else None
        self._impersonate: str | None = None
        self._pending_tx: dict | None = None

    # -- identity --------------------------------------------------------
    @property
    def account(self):
        return self._account

    @property
    def signer_address(self) -> str | None:
        if self._impersonate:
            return self._impersonate
        return self._account.address if self._account else None

    def enable_impersonation(self, address: str) -> None:
        """Fork-only: send as an unlocked account instead of signing."""
        self._impersonate = to_checksum_address(address)

    def set_signer(self, key: str | None) -> None:
        self._account = Account.from_key(key) if key else None

    def _submission_allowed(self) -> bool:
        """Allow sends only on a separately enabled chain or a loopback fork."""
        if settings.allow_live_mainnet:
            return True
        # Fork impersonation is not an RPC trust decision: it must still target
        # the local Anvil process, never a remote mainnet endpoint.
        return bool(self.rpc.urls) and all(
            urlparse(url).scheme == "http"
            and urlparse(url).hostname in {"127.0.0.1", "localhost", "::1"}
            for url in self.rpc.urls
        )

    # -- state -----------------------------------------------------------
    def has_code(self) -> bool:
        if not self.address:
            return False
        try:
            return self.rpc.call("eth_getCode", [self.address, "latest"]) not in ("0x", "0x0", None)
        except RpcError:
            return False

    def owner(self) -> str | None:
        if not self.address:
            return None
        try:
            out = self.rpc.eth_call(self.address, codec.encode_owner())
            return to_checksum_address("0x" + out[-40:])
        except Exception:
            return None

    def paused(self) -> bool:
        if not self.address:
            return False
        try:
            out = self.rpc.eth_call(self.address, codec.encode_paused())
            return int(out, 16) != 0
        except Exception:
            return False

    def protocol_addresses(self, profile: str = "atomic_two_leg") -> dict[str, str | None]:
        """Read immutable protocol dependencies exposed by the selected executor."""
        getters = (
            AUTO_PROTOCOL_GETTERS
            if profile == "flasharb_auto"
            else MULTI_PROTOCOL_GETTERS
            if profile == "flasharb_multi"
            else {
                "aavePool": "aavePool",
                "balancerVault": "balancerVault",
                "uniswapV3Router": "uniswapV3Router",
                "v2Router": "v2Router",
            }
        )
        values: dict[str, str | None] = {}
        for key, getter in getters.items():
            try:
                out = self.rpc.eth_call(self.address, codec.encode_executor_address_getter(getter))
                if not out or len(out) < 42:
                    values[key] = None
                else:
                    values[key] = to_checksum_address("0x" + out[-40:])
            except Exception:
                values[key] = None
        return values

    def detect_profile(self) -> str | None:
        """Identify a supported executor from its on-chain protocol getters."""
        profiles = (
            (
                "flasharb_auto",
                AUTO_PROTOCOL_EXPECTED,
            ),
            (
                "flasharb_multi",
                MULTI_PROTOCOL_EXPECTED,
            ),
            (
                "atomic_two_leg",
                {
                    "aavePool": AAVE_V3_POOL,
                    "balancerVault": BALANCER_VAULT,
                    "uniswapV3Router": UNI_V3_ROUTER,
                    "v2Router": UNI_V2_ROUTER,
                },
            ),
        )
        for profile, expected in profiles:
            actual = self.protocol_addresses(profile)
            if all(
                actual.get(name) is not None
                and actual[name].lower() == expected_address.lower()
                for name, expected_address in expected.items()
            ):
                return profile
        return None

    def token_allowed(self, token: str) -> bool | None:
        if not self.address:
            return None
        for encode in (codec.encode_allowed_token, codec.encode_allowed):
            try:
                out = self.rpc.eth_call(self.address, encode(token))
                if out and len(out) >= 66:
                    return int(out, 16) != 0
            except Exception:
                continue
        return None

    def owner_check(self) -> dict:
        owner = self.owner() if self.address else None
        has_code = self.has_code()
        signer = self.signer_address
        profile = self.detect_profile() if has_code else None
        if profile == "flasharb_auto":
            enabled = self.trading_enabled()
            ok = bool(signer and has_code and enabled and not self.paused())
            owner_match_required = False
        else:
            enabled = None
            ok = bool(owner and signer and owner.lower() == signer.lower() and has_code)
            owner_match_required = True
        return {
            "executor": self.address or None,
            "owner": owner,
            "ok": ok,
            "has_code": has_code,
            "signer": signer,
            "profile": profile,
            "owner_match_required": owner_match_required,
            "trading_enabled": enabled,
        }

    def trading_enabled(self) -> bool:
        if not self.address:
            return False
        try:
            out = self.rpc.eth_call(self.address, codec.selector("tradingEnabled()"))
            return int(out, 16) != 0
        except Exception:
            return False

    def auto_risk_caps(self, token: str) -> dict[str, int] | None:
        """Read the on-chain caps the auto executor enforces for one loan token."""
        if not self.address:
            return None
        calls = {
            "max_trade_size": codec.encode_call("maxTradeSize(address)", ["address"], [to_checksum_address(token)]),
            "min_profit_size": codec.encode_call("minProfitSize(address)", ["address"], [to_checksum_address(token)]),
            "max_gas_price_wei": codec.selector("maxGasPriceWei()"),
            "max_trades_per_day": codec.selector("maxTradesPerWalletPerDay()"),
        }
        values: dict[str, int] = {}
        try:
            for key, data in calls.items():
                result = self.rpc.eth_call(self.address, data)
                if not result:
                    return None
                values[key] = int(result, 16)
        except Exception:
            return None
        return values

    # -- transactions ----------------------------------------------------
    def _base_fee(self) -> int:
        blk = self.rpc.block("latest")
        return int(blk.get("baseFeePerGas", "0x0"), 16) if blk else 0

    def fee_params(self, tip_gwei: float, buffer_blocks: int) -> tuple[int, int]:
        base = self._base_fee()
        buffered = int(base * (1.125 ** max(0, buffer_blocks)))
        tip = int(tip_gwei * 1e9)
        return buffered + tip, tip

    def build_tx(self, to: str | None, data: str, value: int = 0, gas: int | None = None, tip_gwei: float = 0.5, buffer_blocks: int = 2) -> dict:
        sender = self.signer_address
        if not sender:
            raise RuntimeError("no signer loaded")
        nonce = int(self.rpc.call("eth_getTransactionCount", [sender, "pending"]), 16)
        max_fee, tip = self.fee_params(tip_gwei, buffer_blocks)
        tx: dict[str, Any] = {
            "data": data,
            "value": value,
            "nonce": nonce,
            "chainId": self.chain_id,
            "maxFeePerGas": max_fee,
            "maxPriorityFeePerGas": tip,
            "type": 2,
        }
        if to:
            tx["to"] = to_checksum_address(to)
        if gas is None:
            estimate: dict[str, Any] = {"from": sender, "data": data, "value": hex(value)}
            if to:
                estimate["to"] = to_checksum_address(to)
            gas = int(int(self.rpc.call("eth_estimateGas", [estimate]), 16) * 1.25) + 20000
        tx["gas"] = int(gas)
        return tx

    def sign(self, tx: dict) -> str:
        if self._impersonate:
            self._pending_tx = tx
            return ""
        if not self._account:
            raise RuntimeError("no signer loaded")
        signed = self._account.sign_transaction(tx)
        return signed.raw_transaction.hex() if hasattr(signed, "raw_transaction") else signed.rawTransaction.hex()

    def simulate(self, token: str, amount: int, lender_kind: int, swaps: Sequence[tuple], min_profit: int, deadline: int, sender: str | None = None, block: str | int = "latest") -> tuple[bool, int | str]:
        """eth_call the whole flash-loan route. Returns (ok, profit_raw|error)."""
        data = codec.encode_execute(token, amount, lender_kind, BALANCER_VAULT if lender_kind == 0 else AAVE_V3_POOL, swaps, min_profit, deadline)
        return self.simulate_calldata(data, sender=sender, block=block)

    def simulate_calldata(self, data: str, sender: str | None = None, block: str | int = "latest") -> tuple[bool, int | str]:
        """Simulate already-encoded executor calldata without changing state."""
        tx = {"to": self.address, "data": data, "from": sender or (self.signer_address or self.address)}
        tag = block if isinstance(block, str) else hex(block)
        try:
            out = self.rpc.call("eth_call", [tx, tag])
        except RpcError as exc:
            detail = str(exc)
            if exc.data is not None:
                detail += f" (revert data: {exc.data})"
            return False, detail
        except Exception as exc:  # noqa: BLE001
            return False, str(exc)
        try:
            return True, int(out, 16)
        except ValueError:
            return True, 0

    def send(self, raw: str, relay_mode: str = "auto", target_block: int | None = None) -> TxResult:
        if not self._submission_allowed():
            return TxResult(tx_hash="", status="failed", error="live mainnet submission disabled by deployment policy")
        if self._impersonate:
            return self._send_impersonated()
        mode = relay_mode
        if mode == "auto":
            mode = "flashbots" if settings.flashbots_auth_key and settings.relay_mode != "direct" else "direct"
        if mode == "flashbots":
            try:
                return self.send_flashbots(raw, target_block)
            except Exception as exc:  # noqa: BLE001
                log.warning("flashbots submit failed (%s); falling back to direct", exc)
                if not settings.allow_public_mempool:
                    return TxResult(tx_hash="", status="failed", error=f"flashbots: {exc}")
        return self.send_direct(raw)

    def _send_impersonated(self) -> TxResult:
        tx = dict(self._pending_tx or {})
        if not tx:
            return TxResult(tx_hash="", status="failed", error="no pending transaction")
        params = {
            "from": self._impersonate,
            "data": tx["data"],
            "value": hex(int(tx.get("value", 0))),
            "gas": hex(int(tx["gas"])),
            "maxFeePerGas": hex(int(tx["maxFeePerGas"])),
            "maxPriorityFeePerGas": hex(int(tx["maxPriorityFeePerGas"])),
            "nonce": hex(int(tx["nonce"])),
            "chainId": hex(int(tx["chainId"])),
        }
        if tx.get("to"):
            params["to"] = tx["to"]
        try:
            tx_hash = self.rpc.call("eth_sendTransaction", [params])
        except RpcError as exc:
            return TxResult(tx_hash="", status="failed", error=str(exc))
        return TxResult(tx_hash=tx_hash, status="submitted", raw={"impersonated": True})

    def send_direct(self, raw: str) -> TxResult:
        if not self._submission_allowed():
            return TxResult(tx_hash="", status="failed", error="live mainnet submission disabled by deployment policy")
        if self._impersonate:
            return self._send_impersonated()
        try:
            tx_hash = self.rpc.call("eth_sendRawTransaction", [raw])
        except RpcError as exc:
            return TxResult(tx_hash="", status="failed", error=str(exc))
        return TxResult(tx_hash=tx_hash, status="submitted")

    def send_flashbots(self, raw: str, target_block: int | None) -> TxResult:
        if not self._submission_allowed():
            return TxResult(tx_hash="", status="failed", error="live mainnet submission disabled by deployment policy")
        if not settings.flashbots_auth_key:
            raise RuntimeError("FLASHBOTS_AUTH_KEY not configured")
        if target_block is None:
            target_block = self.rpc.block_number() + 1
        auth = Account.from_key(settings.flashbots_auth_key)
        payload = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_sendBundle",
            "params": [{
                "txs": [raw],
                "blockNumber": hex(target_block),
                "minTimestamp": 0,
                "maxTimestamp": 0,
            }],
        }
        body = json.dumps(payload, separators=(",", ":"))
        sig = auth.sign_message(encode_defunct(text=keccak(text=body).hex()))
        header = f"{auth.address}:{sig.signature.hex()}"
        resp = httpx.post(settings.flashbots_relay, content=body, headers={
            "content-type": "application/json",
            "X-Flashbots-Signature": header,
        }, timeout=15)
        data = resp.json()
        if data.get("error"):
            raise RuntimeError(data["error"].get("message", str(data["error"])))
        bundle_hash = data.get("result", {}).get("bundleHash", "")
        return TxResult(tx_hash=f"bundle:{bundle_hash}", status="submitted", raw={"bundle_hash": bundle_hash, "target_block": target_block})

    def receipt(self, tx_hash: str, timeout: float = 45.0) -> TxResult | None:
        if not tx_hash or tx_hash.startswith("bundle:"):
            return None
        deadline = time.time() + timeout
        while time.time() < deadline:
            rec = self.rpc.call("eth_getTransactionReceipt", [tx_hash])
            if rec:
                status = int(rec.get("status", "0x0"), 16)
                profit = 0
                for entry in rec.get("logs", []) or []:
                    topics = entry.get("topics") or []
                    if not topics:
                        continue
                    if topics[0].lower() == EXECUTED_TOPIC.lower():
                        try:
                            decoded = codec.decode(["uint256", "uint256", "uint8", "uint8"], entry["data"])
                            profit = int(decoded[1])
                        except Exception:
                            pass
                    elif topics[0].lower() == AUTO_EXECUTED_TOPIC.lower():
                        try:
                            decoded = codec.decode(["uint256", "uint256", "uint8", "uint8"], entry["data"])
                            profit = int(decoded[1])
                        except Exception:
                            pass
                    elif topics[0].lower() == ARBITRAGE_EXECUTED_TOPIC.lower():
                        try:
                            decoded = codec.decode(["uint256", "uint256", "uint256"], entry["data"])
                            profit = int(decoded[2])
                        except Exception:
                            pass
                return TxResult(
                    tx_hash=tx_hash,
                    status="landed" if status == 1 else "reverted",
                    gas_used=int(rec.get("gasUsed", "0x0"), 16),
                    effective_gas_price=int(rec.get("effectiveGasPrice", "0x0"), 16),
                    block=int(rec.get("blockNumber", "0x0"), 16),
                    profit_raw=profit,
                    raw=rec,
                )
            time.sleep(1.2)
        return TxResult(tx_hash=tx_hash, status="pending")

    # -- admin -----------------------------------------------------------
    def deploy(self, owner: str, tip_gwei: float = 0.5) -> TxResult:
        art = load_artifact()
        bytecode = art["bytecode"]["object"]
        data = bytecode + codec.encode_args(["address"], [to_checksum_address(owner)]).hex()
        tx = self.build_tx(None, data, gas=3_500_000, tip_gwei=tip_gwei)
        raw = self.sign(tx)
        res = self.send_direct(raw)
        if res.status != "submitted":
            return res
        rec = self.receipt(res.tx_hash)
        if rec and rec.raw and rec.raw.get("contractAddress"):
            self.address = to_checksum_address(rec.raw["contractAddress"])
            rec.raw["contractAddress"] = self.address
        return rec or res

    def deploy_auto(self, owner: str, tip_gwei: float = 0.5) -> TxResult:
        """Prepare deployment of the separate auto executor; never invoked by startup."""
        art = load_auto_artifact()
        bytecode = art["bytecode"]["object"]
        data = bytecode + codec.encode_args(["address"], [to_checksum_address(owner)]).hex()
        tx = self.build_tx(None, data, gas=8_000_000, tip_gwei=tip_gwei)
        raw = self.sign(tx)
        res = self.send_direct(raw)
        if res.status != "submitted":
            return res
        rec = self.receipt(res.tx_hash)
        if rec and rec.raw and rec.raw.get("contractAddress"):
            self.address = to_checksum_address(rec.raw["contractAddress"])
            rec.raw["contractAddress"] = self.address
        return rec or res

    def deploy_atomic(self, tip_gwei: float = 0.5) -> TxResult:
        """Deploy the merged Guardrails executor; only used on a local fork."""
        art = load_atomic_artifact()
        bytecode = art["bytecode"]["object"]
        data = bytecode + codec.encode_args(
            ["address", "address", "address", "address"],
            [AAVE_V3_POOL, BALANCER_VAULT, UNI_V3_ROUTER, UNI_V2_ROUTER],
        ).hex()
        tx = self.build_tx(None, data, gas=9_000_000, tip_gwei=tip_gwei)
        res = self.send_direct(self.sign(tx))
        if res.status != "submitted":
            return res
        rec = self.receipt(res.tx_hash)
        if rec and rec.raw and rec.raw.get("contractAddress"):
            self.address = to_checksum_address(rec.raw["contractAddress"])
            rec.raw["contractAddress"] = self.address
        return rec or res

    def allow_tokens(self, tokens: Sequence[str], tip_gwei: float = 0.5) -> list[str]:
        hashes = []
        for token in tokens:
            data = codec.encode_set_token_allowed(token, True)
            tx = self.build_tx(self.address, data, tip_gwei=tip_gwei)
            res = self.send_direct(self.sign(tx))
            if res.status == "submitted":
                hashes.append(res.tx_hash)
        return hashes

    def configure_fork_route(
        self,
        token: str,
        amount: int,
        swaps: Sequence[tuple] = (),
        tip_gwei: float = 0.5,
    ) -> list[str]:
        """Set temporary local-fork test values so the exact route can execute."""
        tokens = {token.lower(): token}
        curves: set[str] = set()
        hooks: set[str] = set()
        for swap in swaps:
            kind, pool, token_in, token_out = swap[:4]
            tokens[token_in.lower()] = token_in
            tokens[token_out.lower()] = token_out
            if int(kind) == 3:
                curves.add(pool.lower())
            if int(kind) == 4 and len(swap) == 7:
                _spacing, hook, _hook_data = codec.decode(
                    ["int24", "address", "bytes"], swap[6],
                )
                if hook.lower() != "0x0000000000000000000000000000000000000000":
                    hooks.add(hook.lower())
        checks = [codec.encode_set_token_allowed(addr, True) for addr in tokens.values()]
        checks.extend(
            codec.encode_call("setCurvePoolAllowed(address,bool)", ["address", "bool"], [pool, True])
            for pool in curves
        )
        checks.extend(
            codec.encode_call("setV4HookAllowed(address,bool)", ["address", "bool"], [hook, True])
            for hook in hooks
        )
        checks.extend([
            codec.encode_call("setMaxTradeSize(address,uint256)", ["address", "uint256"], [token, amount]),
            codec.encode_call("setMinimumProfit(address,uint256)", ["address", "uint256"], [token, 1]),
            codec.encode_call("setTradingEnabled(bool)", ["bool"], [True]),
        ])
        hashes = []
        for data in checks:
            result = self.send_direct(self.sign(self.build_tx(self.address, data, tip_gwei=tip_gwei)))
            if result.status != "submitted":
                raise RuntimeError(f"fork executor setup failed: {result.status} {result.error or ''}")
            hashes.append(result.tx_hash)
        return hashes
