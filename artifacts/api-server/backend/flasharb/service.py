import asyncio
import gzip
import json
import logging
import os
import re
import shutil
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal, ROUND_CEILING
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from eth_utils import is_address, keccak, to_checksum_address
from models import BaseDocument
from .app import codec
from .app.chain import AAVE_V3_POOL, BALANCER_VAULT, DEX_BY_KEY, registry
from .app.deployment import atomic_flash_deployment_data
from .app.executor import Executor
from .app.forkcheck import ForkPool, decode_revert_reason, profit_floor_raw
from .economic_profit import corrected_economic_net_profit_eth, corrected_economic_values, economic_check
from .app.flashloan import LenderBook
from .app.layer2 import validate_layer2_s1
from .app.rpc import RpcClient, redact_rpc_urls
from .app.settings import settings
from .storage_safe import storage_safe

log = logging.getLogger(__name__)
SEED_PATH = Path(__file__).resolve().parents[1] / "data" / "archive_seed.json"
SEED_GZIP_PATH = SEED_PATH.with_suffix(".json.gz")
TX_HASH = re.compile(r"0x[0-9a-fA-F]{64}")
DEFAULT_CONFIG = {
    "mode": "observe", "killed": False, "halted": False, "halt_reason": None,
    "executor_address": "", "min_trade_eth": 5.0, "max_trade_weth": 10000.0, "max_gas_gwei": 80.0,
    "daily_loss_limit_eth": 0.25, "min_profit_eth": 1.0, "priority_tip_gwei": 0.5,
    "base_fee_buffer_blocks": 2, "quote_tolerance_bps": 15.0, "max_lag_blocks": 4,
    "max_sims_per_block": 6, "min_pool_weth": 3.0, "blacklist": [],
    "start_tokens": ["WETH"], "leg_counts": [2, 3, 4, 5, 6],
    "hub_tokens": ["WETH", "USDC", "USDT", "DAI", "WBTC", "wstETH", "LINK", "UNI", "AAVE", "CRV"],
    "relay_mode": "auto", "max_trade_notional_eth": None, "v3_depth_multiplier": 5.0,
    "allow_unverified_v3": False, "scan_floor_bps": -60.0, "auto_fork_check": True,
    "require_fork_pass": True, "max_fork_checks_per_block": 6,
}


def public(document: dict[str, Any] | None) -> dict[str, Any] | None:
    return BaseDocument.from_mongo(document).public() if document else None


def route_key(candidate: dict[str, Any]) -> str:
    pools = candidate.get("pools") or []
    parts = [
        f"{str(pool.get('pool_id') or pool.get('address') or '').lower()}:{str(pool.get('token_in') or '').lower()}"
        for pool in pools if isinstance(pool, dict)
    ]
    return "|".join(parts) or str(candidate.get("route") or candidate.get("id") or "unknown")


class FlashArbService:
    def __init__(self, db: Any) -> None:
        self.db = db
        self._rpc: RpcClient | None = None
        self._fork: ForkPool | None = None
        self._tasks: set[asyncio.Task] = set()
        self._worker: Any = None
        self._worker_task: asyncio.Task | None = None
        self._layer2_worker: Any = None
        self._layer2_worker_task: asyncio.Task | None = None

    @property
    def worker_running(self) -> bool:
        """Report the scanner process state, not a persisted last-known value."""
        return self._worker is not None and self._worker_task is not None and not self._worker_task.done()

    @property
    def rpc(self) -> RpcClient:
        if self._rpc is None:
            if not settings.rpc_urls:
                raise ValueError("ETH_RPC_URLS is not configured")
            self._rpc = RpcClient(settings.rpc_urls, settings.rpc_headers(), timeout=45.0)
        return self._rpc

    @property
    def fork(self) -> ForkPool:
        if self._fork is None:
            self._fork = ForkPool()
        return self._fork

    async def startup(self) -> None:
        if await self.db.candidates.count_documents({}) == 0 and (SEED_GZIP_PATH.exists() or SEED_PATH.exists()):
            if SEED_GZIP_PATH.exists():
                seed = json.loads(gzip.decompress(SEED_GZIP_PATH.read_bytes()))
            else:
                seed = json.loads(SEED_PATH.read_text())
            candidate_docs = [BaseDocument(**item).to_mongo() for item in seed["candidates"]]
            event_docs = [BaseDocument(**item).to_mongo() for item in seed["events"]]
            if candidate_docs:
                await self.db.candidates.insert_many(candidate_docs)
            if event_docs:
                await self.db.events.insert_many(event_docs)
            await self.db.kv.update_one({"_id": "historical_funnel"}, {"$set": seed["funnel"]}, upsert=True)
            await self.db.kv.update_one({"_id": "historical_rootcause"}, {"$set": seed["rootcause"]}, upsert=True)
            await self.add_event("info", "archive", f"Imported {len(candidate_docs)} archived candidates; historical fork proofs are labelled")
        if not await self.db.kv.find_one({"_id": "engine_config"}):
            await self.db.kv.insert_one({"_id": "engine_config", **DEFAULT_CONFIG})
        if not await self.db.kv.find_one({"_id": "live_scanner_migration_v1"}):
            symbols = registry.symbols()
            await self.db.kv.update_one(
                {"_id": "engine_config"},
                {"$set": {
                    "min_trade_eth": 5.0, "max_trade_weth": 10000.0, "min_profit_eth": 1.0,
                    "leg_counts": [2, 3, 4, 5, 6], "start_tokens": symbols, "hub_tokens": symbols,
                    "max_sims_per_block": 12, "max_fork_checks_per_block": 12,
                    "auto_fork_check": True, "require_fork_pass": True,
                }},
                upsert=True,
            )
            await self.db.kv.insert_one({"_id": "live_scanner_migration_v1", "applied_at": time.time()})
        if settings.worker_enabled and settings.rpc_urls:
            await self.start_worker()
        if settings.layer2_worker_enabled and settings.rpc_urls:
            await self.start_layer2_worker()

    async def start_worker(self) -> dict[str, Any]:
        if self.worker_running:
            return {"running": True, "already_running": True}
        if self._worker is not None:
            await asyncio.to_thread(self._worker.stop)
            self._worker = None
            self._worker_task = None
        if not settings.rpc_urls:
            raise ValueError("No Ethereum RPC provider is configured")
        from .worker import LiveScannerWorker
        self._worker = LiveScannerWorker()
        self._worker_task = self.spawn(asyncio.to_thread(self._worker.run))
        return {"running": True, "already_running": False}

    async def stop_worker(self) -> dict[str, Any]:
        worker = self._worker
        if worker is None:
            self._worker_task = None
            return {"running": False}
        self._worker = None
        self._worker_task = None
        await asyncio.to_thread(worker.stop)
        return {"running": False}

    @property
    def layer2_worker_running(self) -> bool:
        return (
            self._layer2_worker is not None
            and self._layer2_worker_task is not None
            and not self._layer2_worker_task.done()
        )

    async def start_layer2_worker(self) -> dict[str, Any]:
        if self.layer2_worker_running:
            return {"running": True, "already_running": True}
        if self._layer2_worker is not None:
            await asyncio.to_thread(self._layer2_worker.stop)
            self._layer2_worker = None
            self._layer2_worker_task = None
        if not settings.rpc_urls:
            raise ValueError("No Ethereum RPC provider is configured")
        from .layer2_worker import Layer2LiveWorker
        self._layer2_worker = Layer2LiveWorker()
        self._layer2_worker_task = self.spawn(asyncio.to_thread(self._layer2_worker.run))
        return {"running": True, "already_running": False}

    async def stop_layer2_worker(self) -> dict[str, Any]:
        worker = self._layer2_worker
        if worker is None:
            self._layer2_worker_task = None
            return {"running": False}
        self._layer2_worker = None
        self._layer2_worker_task = None
        await asyncio.to_thread(worker.stop)
        return {"running": False}

    async def shutdown(self) -> None:
        if self._worker:
            await asyncio.to_thread(self._worker.stop)
            self._worker = None
            self._worker_task = None
        if self._layer2_worker:
            await asyncio.to_thread(self._layer2_worker.stop)
            self._layer2_worker = None
            self._layer2_worker_task = None
        for task in list(self._tasks):
            task.cancel()
        if self._fork:
            await asyncio.to_thread(self._fork.stop)
        if self._rpc:
            self._rpc.close()

    def spawn(self, coroutine: Any) -> asyncio.Task:
        task = asyncio.create_task(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def add_event(self, level: str, kind: str, message: str) -> None:
        await self.db.events.insert_one({
            "_id": uuid.uuid4().hex, "created_at": time.time() * 1000,
            "level": level, "kind": kind, "message": redact_rpc_urls(message)[:500],
        })

    async def config(self) -> dict[str, Any]:
        document = await self.db.kv.find_one({"_id": "engine_config"}) or {"_id": "engine_config", **DEFAULT_CONFIG}
        result = public(document) or dict(DEFAULT_CONFIG)
        result.pop("id", None)
        return result

    async def save_config(self, config: dict[str, Any]) -> None:
        await self.db.kv.update_one({"_id": "engine_config"}, {"$set": config}, upsert=True)

    async def status(self) -> dict[str, Any]:
        cfg = await self.config()
        live_doc = await self.db.kv.find_one({"_id": "live_scanner_state"}) or {}
        live = public(live_doc) or {}
        scanner_state = dict(live)
        scanner_state["persisted_running"] = bool(live.get("running"))
        scanner_state["running"] = self.worker_running
        engine: dict[str, Any] = {
            "chain_id": settings.chain_id, "head_a": None, "head_b": None, "lag": None,
            "gas_price_gwei": None, "last_block_ms": live.get("last_scan_ms"), "paused": False,
            "pause_reason": None, "error": live.get("last_error"), "pools": live.get("pools", 0),
            "active_pools": live.get("active_pools", 0),
            "eth_price_usd": live.get("eth_price_usd"),
            "pool_price_table": live.get("pool_price_table") or [],
            "price_updated_block": live.get("price_updated_block"),
            "price_updated_at": live.get("price_updated_at"),
            "owner_check": {"ok": False, "has_code": False, "owner": None},
            "live_mainnet_execution_enabled": settings.allow_live_mainnet,
            "custody_execution_enabled": False, "signer": None, "relay": settings.relay_mode,
            "fork": self.fork.status(), "route_depth_stats": live.get("route_depth_stats") or {},
            "scanner": scanner_state or {"running": self.worker_running},
            "websocket": {
                "configured": bool(os.environ.get("ETH_WS_URLS")),
                "connected": bool(live.get("websocket_connected")),
                "last_block": live.get("websocket_last_block"),
                "error": live.get("websocket_error"),
            },
        }
        try:
            head_a = await asyncio.to_thread(self.rpc.block_number)
            head_b = await asyncio.to_thread(self.rpc.block_number) if len(settings.rpc_urls) > 1 else head_a
            gas = await asyncio.to_thread(self.rpc.gas_price)
            lag = abs(head_a - head_b)
            engine.update({
                "head_a": head_a, "head_b": head_b, "lag": lag,
                "gas_price_gwei": gas / 1e9,
                "paused": lag > int(cfg.get("max_lag_blocks") or 4),
                "pause_reason": "RPC heads disagree" if lag > int(cfg.get("max_lag_blocks") or 4) else live.get("pause_reason"),
            })
        except Exception as exc:
            engine["error"] = redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:240]
            engine["paused"] = True
            engine["pause_reason"] = "RPC unavailable"
        if not live:
            pools = await self.db.candidates.distinct("pools.address")
            engine["pools"] = len([pool for pool in pools if pool])
            engine["active_pools"] = engine["pools"]
            for depth in range(2, 7):
                engine["route_depth_stats"][str(depth)] = {
                    "loops_found": await self.db.candidates.count_documents({"legs": depth}),
                    "candidates": await self.db.candidates.count_documents({"legs": depth, "status": "fork_validated"}),
                    "fork_checks": await self.db.fork_activity.count_documents({}),
                }
        if cfg.get("executor_address"):
            try:
                executor = Executor(self.rpc, cfg["executor_address"], "", settings.chain_id)
                engine["owner_check"] = await asyncio.to_thread(executor.owner_check)
                engine["executor_paused"] = await asyncio.to_thread(executor.paused)
            except Exception as exc:
                engine["owner_check"] = {"ok": False, "has_code": False, "error": redact_rpc_urls(str(exc))[:160]}
        return {"engine": engine, "config": cfg}

    async def candidates(self, view: str, limit: int, legs: int | None) -> list[dict[str, Any]]:
        query: dict[str, Any] = {}
        if view == "interesting":
            query.update({"status": "fork_validated", "fork.passed": True, "fork.status": "landed"})
        elif view == "live":
            query.update({"status": "fork_validated", "fork.passed": True, "fork.status": "landed", "historical": {"$ne": True}})
        elif view == "historical":
            query.update({"fork.passed": True, "fork.status": "landed", "historical": True})
        elif view == "stage2plus":
            query["$or"] = [{"stage_reached": "FORK"}, {"status": {"$regex": "^fork"}}]
        elif view == "executable":
            query.update({"status": "fork_validated", "fork.passed": True, "fork.status": "landed", "historical": {"$ne": True}})
        if legs:
            query["legs"] = legs
        cursor = self.db.candidates.find(query).sort("created_at", -1).limit(limit)
        cfg = await self.config()
        economic_floor = max(1.0, float(cfg.get("min_profit_eth") or 1.0))
        rows = []
        async for doc in cursor:
            candidate = public(doc)
            candidate.update(corrected_economic_values(candidate))
            if view in {"live", "executable", "interesting"} and not economic_check(candidate, economic_floor)[0]:
                continue
            rows.append(candidate)
        return rows

    async def candidate(self, candidate_id: str) -> dict[str, Any] | None:
        document = await self.db.candidates.find_one({"_id": candidate_id})
        if document is None:
            return None
        candidate = public(document)
        candidate.update(corrected_economic_values(candidate))
        return candidate

    async def fork_validation(self) -> dict[str, Any]:
        documents = await self.db.candidates.find({"status": "fork_validated", "fork.passed": True, "fork.status": "landed"}).to_list()
        qualified: dict[str, dict[str, Any]] = {}
        rolling: dict[str, dict[str, Any]] = {}
        now = time.time()
        fresh_validated = 0
        historical_validated = 0
        for item in documents:
            candidate = public(item)
            fork = candidate.get("fork") or {}
            scanner_net = float(fork.get("net_profit_eth") or 0)
            economic_net = corrected_economic_net_profit_eth(candidate)
            key = route_key(candidate)
            if candidate.get("historical") is True:
                historical_validated += 1
            else:
                fresh_validated += 1
            if economic_check(candidate, 1.0)[0] and economic_net is not None and economic_net >= 1.0 and (
                key not in qualified or economic_net > qualified[key]["net_profit_eth"]
            ):
                qualified[key] = {
                    "route_id": key, "route": candidate.get("route"),
                    "net_profit_eth": economic_net, "scanner_net_profit_eth": scanner_net,
                    "block": fork.get("block") or candidate.get("block"), "candidate_id": candidate.get("id"),
                }
            if economic_check(candidate, 1.0)[0] and not candidate.get("historical") and float(candidate.get("last_validated_at") or 0) >= now - 600:
                rolling[key] = candidate
        latest = max(documents, key=lambda item: float(item.get("last_validated_at") or item.get("created_at") or 0), default=None)
        latest_public = public(latest) if latest else None
        latest_fork = (latest_public or {}).get("fork") or {}
        running = await self.db.jobs.count_documents({"status": {"$in": ["queued", "running"]}})
        pause = await self.db.kv.find_one({"_id": "fork_pause"})
        rolling_checks = await self.db.fork_activity.count_documents({"checked_at": {"$gte": now - 600}})
        tiers = []
        for threshold in (1.0, 5.0, 10.0, 1000.0):
            tiers.append({"threshold_eth": threshold, "validated_routes": sum(1 for row in qualified.values() if row["net_profit_eth"] >= threshold)})
        target = settings.target_fork_opportunities
        rolling_target = 10
        return {
            "running": bool(running), "pause_requested": bool(pause and pause.get("value")),
            "batch_size": settings.fork_revalidation_batch_size,
            "total": await self.db.candidates.count_documents({}),
            "processed": await self.db.candidates.count_documents({"revalidation": {"$exists": True}}),
            "pending": running, "validated": fresh_validated + historical_validated,
            "failed": await self.db.candidates.count_documents({"status": {"$in": ["fork_failed", "fork_rejected"]}}),
            "stale": await self.db.candidates.count_documents({"status": "stale"}),
            "next_candidate": None, "cursor": None, "last_error": None,
            "fork_available": bool(settings.rpc_urls and shutil.which(settings.anvil_bin)),
            "target": target, "minimum_net_profit_eth": 1.0,
            "fresh_validated": fresh_validated,
            "historical_validated": historical_validated,
            "qualified_count": len(qualified), "shortfall": max(0, target - len(qualified)),
            "target_met": len(qualified) >= target, "profit_tiers": tiers,
            "profit_tier_basis": "corrected_economic_net_after_gas",
            "rolling_target": rolling_target, "rolling_window_seconds": 600,
            "rolling_validated": len(rolling), "rolling_checks": rolling_checks,
            "rolling_shortfall": max(0, rolling_target - len(rolling)),
            "rolling_target_met": len(rolling) >= rolling_target,
            "rolling_routes": [{"route_key": key, "checked_at": value.get("last_validated_at")} for key, value in rolling.items()],
            "latest_evidence": latest_public and {
                "route": latest_public.get("route"),
                "net_profit_eth": corrected_economic_net_profit_eth(latest_public),
                "scanner_net_profit_eth": float(latest_fork.get("net_profit_eth") or 0),
                "block": latest_fork.get("block") or latest_public.get("block"), "created_at": latest_public.get("created_at"),
                "candidate_id": latest_public.get("id"),
            },
            "qualified_routes": sorted(qualified.values(), key=lambda row: row["net_profit_eth"], reverse=True),
            "simulated_only": True,
            "disclaimer": "Imported entries are historical local fork results from the uploaded archive. Fresh entries are landed on a local Anvil fork. Neither is realized or guaranteed earnings; live execution needs a fresh proof, exact contract preflight and wallet approval.",
        }

    @staticmethod
    def valid_replay(replay: Any) -> bool:
        if not isinstance(replay, dict):
            return False
        try:
            swaps = replay["swaps"]
            return (
                int(replay["block"]) > 0 and int(replay["amount"]) > 0
                and is_address(str(replay["start_token"])) and is_address(str(replay["lender_address"]))
                and int(replay["lender_kind"]) in (0, 1) and 2 <= len(swaps) <= 6
                and all(is_address(str(swap[1])) and is_address(str(swap[2])) and is_address(str(swap[3])) for swap in swaps)
            )
        except (KeyError, TypeError, ValueError, IndexError):
            return False

    async def revalidate(self, candidate_id: str) -> dict[str, Any]:
        candidate = await self.candidate(candidate_id)
        if not candidate:
            raise ValueError("candidate not found")
        replay = candidate.get("fork_replay")
        if not self.valid_replay(replay):
            raise ValueError("candidate is missing a complete fork replay descriptor")
        cfg = await self.config()
        target = max(1.0, float(cfg.get("min_profit_eth") or 1))
        block = await asyncio.to_thread(self.rpc.block_number)
        swaps = [tuple(swap) for swap in replay["swaps"]]
        verdict = await asyncio.to_thread(
            self.fork.check,
            block=block, start_token=str(replay["start_token"]), amount=int(replay["amount"]),
            lender_kind=int(replay["lender_kind"]), lender_address=str(replay["lender_address"]),
            swaps=swaps, deadline=int(time.time()) + 120, decimals=int(replay.get("decimals") or 18),
            price_eth=float(replay.get("price_eth") or 0),
            min_profit_raw=profit_floor_raw(target, float(replay.get("price_eth") or 0), int(replay.get("decimals") or 18)),
            minimum_net_profit_eth=target,
        )
        result = verdict.as_dict()
        for key in ("error", "reason"):
            if result.get(key):
                result[key] = redact_rpc_urls(str(result[key]))[:240]
        fork_passed = result.get("passed") is True and result.get("status") == "landed" and float(result.get("net_profit_eth") or 0) >= target
        economic_passed, economic_reason = economic_check({"fork": result, "fork_replay": replay}, target)
        start = registry.get(str(replay["start_token"]))
        if start is None:
            start = registry.add_raw(str(candidate.get("symbol") or "TOKEN"), str(replay["start_token"]), int(replay.get("decimals") or 18))
        lender = SimpleNamespace(
            key="balancer" if int(replay["lender_kind"]) == 0 else "aave",
            address=str(replay["lender_address"]), kind=int(replay["lender_kind"]),
        )
        lenders = LenderBook(self.rpc)
        await asyncio.to_thread(lenders.refresh, [start], block)
        edges = [SimpleNamespace(token_in=str(swap[2]), token_out=str(swap[3])) for swap in swaps]
        plan = SimpleNamespace(route=SimpleNamespace(edges=edges), start=SimpleNamespace(address=start.address))
        layer2 = validate_layer2_s1(
            plan, amount=int(replay["amount"]), amount_eth=candidate.get("amount_in_eth"),
            max_trade_eth=float(cfg.get("max_trade_weth") or 10000), chain_id=settings.chain_id,
            lender=lender, lender_capacity=lenders.capacity(lender, start), fork=result,
        )
        layer2.update({"s1_approved": layer2["approved"], "route_id": candidate_id})
        passed = fork_passed and layer2["approved"] and economic_passed
        reason = (result.get("reason") if fork_passed is False else
                  economic_reason if fork_passed and layer2["approved"] and not economic_passed else
                  None if passed else "LAYER2_VALIDATION")
        status = ("fork_validated" if passed else
                  "fork_rejected" if fork_passed and layer2["approved"] and not economic_passed else
                  "layer2_rejected" if fork_passed else
                  "fork_rejected" if reason in {"FORK_UNPROFITABLE", "FORK_NO_PROFIT", "FORK_SLIPPAGE", "FORK_BELOW_MIN_NET"} else
                  "stale" if reason == "FORK_STATE_UNAVAILABLE" else "fork_failed")
        checked_at = time.time()
        update: dict[str, Any] = {
            "status": status, "fork": result, "reason": None if passed else reason or "FORK_ERROR",
            "layer2": layer2,
            "reason_class": None if passed else "real" if status == "fork_rejected" else "infra",
            "detail": None if passed else ", ".join(layer2["failures"]) if fork_passed else result.get("error") or reason,
            "revalidation": {
                "status": "passed" if passed else "failed", "checked_at": checked_at,
                "checked_block": block, "detail": result.get("error"), "reason_class": None if passed else "real" if status == "fork_rejected" else "infra",
            },
            "last_checked_at": checked_at,
        }
        if not candidate.get("archive_fork") and candidate.get("historical"):
            update["archive_fork"] = candidate.get("fork")
            update["archive_status"] = candidate.get("status")
        if passed:
            update.update({"historical": False, "source": "fresh_local_fork", "last_validated_at": checked_at, "created_at": checked_at})
            replay = dict(replay)
            replay["block"] = block
            update["fork_replay"] = replay
        # Replay descriptors contain raw ERC-20 amounts (often 10^18 or larger),
        # which BSON cannot encode as signed 64-bit integers.
        await self.db.candidates.update_one({"_id": candidate_id}, {"$set": storage_safe(update)})
        await self.db.fork_activity.insert_one({
            "_id": uuid.uuid4().hex, "candidate_id": candidate_id, "route_key": route_key(candidate),
            "checked_at": checked_at, "passed": passed,
        })
        await self.add_event("info" if passed else "warn", "fork", f"Latest-block fork {candidate.get('route')}: {status} at {block}")
        updated = await self.candidate(candidate_id)
        if not updated:
            raise ValueError("candidate disappeared during refresh")
        return updated

    async def queue_candidate(self, candidate_id: str) -> dict[str, Any]:
        candidate = await self.candidate(candidate_id)
        if not candidate:
            raise ValueError("candidate not found")
        active = await self.db.jobs.find_one({"status": {"$in": ["queued", "running"]}})
        if active:
            raise ValueError("another candidate fork refresh is already running; wait for it to finish")
        job_id = uuid.uuid4().hex
        job = {
            "_id": job_id, "job_id": job_id, "candidate_id": candidate_id, "kind": "candidate",
            "status": "queued", "ready": False, "preflight_available": False, "proof_reused": False,
            "candidate": candidate, "created_at": time.time(), "updated_at": time.time(), "error": None,
        }
        await self.db.jobs.insert_one(job)
        self.spawn(self.run_candidate_job(job_id))
        return public(await self.db.jobs.find_one({"_id": job_id}))

    async def run_candidate_job(self, job_id: str) -> None:
        await self.db.jobs.update_one({"_id": job_id}, {"$set": {"status": "running", "updated_at": time.time()}})
        try:
            job = await self.db.jobs.find_one({"_id": job_id})
            candidate = await self.revalidate(job["candidate_id"])
            fork = candidate.get("fork") or {}
            ready = candidate.get("status") == "fork_validated" and fork.get("passed") is True and fork.get("status") == "landed" and (candidate.get("revalidation") or {}).get("status") == "passed"
            await self.db.jobs.update_one({"_id": job_id}, {"$set": {
                "status": "completed", "ready": ready, "preflight_available": ready,
                "candidate": candidate, "updated_at": time.time(), "completed_at": time.time(),
            }})
        except Exception as exc:
            await self.db.jobs.update_one({"_id": job_id}, {"$set": {
                "status": "failed", "ready": False, "preflight_available": False,
                "error": redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:240], "updated_at": time.time(),
            }})

    async def queue_batch(self, kind: str = "executable") -> dict[str, Any]:
        active = await self.db.jobs.find_one({"status": {"$in": ["queued", "running"]}})
        if active:
            raise ValueError("another route fork refresh is already running; wait for it to finish")
        candidates = await self.candidates("executable", 100, None)
        candidates = [item for item in candidates if self.valid_replay(item.get("fork_replay")) and not (item.get("wallet_execution") or {}).get("tx_hash")]
        if not candidates:
            raise ValueError("no untraded replayable fork-validated routes are available")
        job_id = uuid.uuid4().hex
        await self.db.jobs.insert_one({
            "_id": job_id, "job_id": job_id, "candidate_id": "__executable_batch__", "kind": kind,
            "status": "queued", "ready": False, "total": len(candidates), "completed": 0,
            "confirmed": 0, "rejected": 0, "unconfirmed": 0, "results": [],
            "candidate_ids": [item["id"] for item in reversed(candidates)],
            "created_at": time.time(), "updated_at": time.time(), "error": None,
        })
        await self.db.kv.update_one({"_id": "fork_pause"}, {"$set": {"value": False}}, upsert=True)
        self.spawn(self.run_batch_job(job_id))
        return public(await self.db.jobs.find_one({"_id": job_id}))

    async def run_batch_job(self, job_id: str) -> None:
        await self.db.jobs.update_one({"_id": job_id}, {"$set": {"status": "running", "updated_at": time.time()}})
        try:
            while True:
                job = await self.db.jobs.find_one({"_id": job_id})
                ids = job.get("candidate_ids") or []
                if job["completed"] >= len(ids):
                    break
                pause = await self.db.kv.find_one({"_id": "fork_pause"})
                if pause and pause.get("value"):
                    await self.db.jobs.update_one({"_id": job_id}, {"$set": {"status": "completed", "error": "Paused by operator", "updated_at": time.time()}})
                    return
                candidate_id = ids[job["completed"]]
                try:
                    candidate = await self.revalidate(candidate_id)
                    fork = candidate.get("fork") or {}
                    confirmed = candidate.get("status") == "fork_validated" and fork.get("passed") is True and fork.get("status") == "landed"
                    rejected = candidate.get("status") == "fork_rejected"
                    result = {
                        "candidate_id": candidate_id, "route": candidate.get("route"),
                        "status": "confirmed" if confirmed else "rejected" if rejected else "unconfirmed",
                        "reason": candidate.get("reason"), "detail": candidate.get("detail"),
                        "block": fork.get("block") or candidate.get("block"),
                        "net_profit_eth": float(fork.get("net_profit_eth") or 0),
                        "profit_eth": fork.get("profit_eth"),
                        "gas_cost_eth": fork.get("gas_cost_eth"),
                        "economic_net_profit_eth": corrected_economic_net_profit_eth(candidate),
                    }
                except Exception as exc:
                    result = {"candidate_id": candidate_id, "route": None, "status": "unconfirmed", "reason": "REFRESH_ERROR", "detail": redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:240]}
                field = "confirmed" if result["status"] == "confirmed" else "rejected" if result["status"] == "rejected" else "unconfirmed"
                await self.db.jobs.update_one({"_id": job_id}, {
                    "$inc": {"completed": 1, field: 1},
                    "$push": {"results": result}, "$set": {"last_result": result, "updated_at": time.time()},
                })
            job = await self.db.jobs.find_one({"_id": job_id})
            await self.db.jobs.update_one({"_id": job_id}, {"$set": {"status": "completed", "ready": job["unconfirmed"] == 0 and job["rejected"] == 0, "completed_at": time.time(), "updated_at": time.time()}})
            if job.get("kind") == "forkproof":
                results = job.get("results") or []
                economic_results = [
                    float(row["economic_net_profit_eth"])
                    for row in results
                    if row["status"] == "confirmed" and row.get("economic_net_profit_eth") is not None
                ]
                best = max(economic_results, default=None)
                passed = best is not None and best >= float(settings.target_fork_profit_eth)
                report = {
                    "created_at": datetime.now(timezone.utc).isoformat(), "passed": passed,
                    "executor": "local Anvil mainnet fork", "net_change_eth": best,
                    "target_net_profit_eth": settings.target_fork_profit_eth,
                    "routes_checked": job["completed"], "validated_routes": job["confirmed"],
                    "profit_tiers": [{"threshold_eth": threshold, "validated_routes": sum(1 for row in results if row["status"] == "confirmed" and row.get("economic_net_profit_eth") is not None and float(row["economic_net_profit_eth"]) >= threshold)} for threshold in (1.0, 5.0, 10.0, 1000.0)],
                    "profit_tier_basis": "corrected_economic_net_after_gas",
                    "steps": [{"step": "latest-state mainnet fork replay", **row} for row in results],
                    "error": None if passed else "No route cleared the corrected economic net target on the latest-state fork.",
                }
                await self.db.kv.update_one({"_id": "forkproof_report"}, {"$set": {"report": report}}, upsert=True)
        except Exception as exc:
            await self.db.jobs.update_one({"_id": job_id}, {"$set": {"status": "failed", "error": redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:240], "updated_at": time.time()}})

    async def job(self, job_id: str) -> dict[str, Any] | None:
        return public(await self.db.jobs.find_one({"_id": job_id}))

    async def forkproof(self) -> dict[str, Any]:
        running = await self.db.jobs.find_one({"kind": "forkproof", "status": {"$in": ["queued", "running"]}})
        saved = await self.db.kv.find_one({"_id": "forkproof_report"}) or {}
        report = saved.get("report")
        if report and report.get("profit_tier_basis") != "corrected_economic_net_after_gas":
            report = dict(report)
            step_rows = [dict(row) for row in report.get("steps") or []]
            candidate_ids = list({row.get("candidate_id") for row in step_rows if row.get("candidate_id")})
            candidates = (
                await self.db.candidates.find({"_id": {"$in": candidate_ids}}).to_list()
                if candidate_ids else []
            )
            candidates_by_id = {str(item.get("_id")): public(item) for item in candidates}
            for row in step_rows:
                candidate = candidates_by_id.get(str(row.get("candidate_id")))
                row["economic_net_profit_eth"] = corrected_economic_net_profit_eth(candidate) if candidate else None
            economic_results = [
                float(row["economic_net_profit_eth"])
                for row in step_rows
                if row.get("status") == "confirmed" and row.get("economic_net_profit_eth") is not None
            ]
            report["net_change_eth"] = max(economic_results, default=None)
            target = float(report.get("target_net_profit_eth") or 1.0)
            report["passed"] = report["net_change_eth"] is not None and report["net_change_eth"] >= target
            report["error"] = None if report["passed"] else "No route cleared the corrected economic net target on the latest-state fork."
            report["profit_tiers"] = [
                {
                    "threshold_eth": threshold,
                    "validated_routes": sum(
                        1 for row in step_rows
                        if row.get("status") == "confirmed"
                        and row.get("economic_net_profit_eth") is not None
                        and float(row["economic_net_profit_eth"]) >= threshold
                    ),
                }
                for threshold in (1.0, 5.0, 10.0, 1000.0)
            ]
            report["steps"] = step_rows
            report["profit_tier_basis"] = "corrected_economic_net_after_gas"
        return {"running": bool(running), "report": report}

    async def pause(self) -> dict[str, Any]:
        await self.db.kv.update_one({"_id": "fork_pause"}, {"$set": {"value": True}}, upsert=True)
        return await self.fork_validation()

    async def route_simulations(self) -> dict[str, Any]:
        live = await self.db.kv.find_one({"_id": "live_scanner_state"}) or {}
        documents = await self.db.candidates.find({"historical": {"$ne": True}, "fork": {"$exists": True}}).sort("created_at", -1).limit(200).to_list(200)
        results = []
        for document in documents:
            candidate = public(document)
            fork = candidate.get("fork") or {}
            results.append({
                "sweep_version": 1, "candidate_id": candidate.get("id"), "created_at": candidate.get("created_at"),
                "route": candidate.get("route"), "legs": candidate.get("legs"),
                "source_block": candidate.get("block"), "block": fork.get("block"), "multiplier": 1,
                "amount_eth": float(candidate.get("amount_in_eth") or 0),
                "passed": candidate.get("status") == "fork_validated" and (candidate.get("layer2") or {}).get("s1_approved") is True,
                "status": fork.get("status") or candidate.get("status"),
                "net_profit_eth": float(fork.get("net_profit_eth") or 0),
                "profit_eth": float(fork.get("profit_eth") or 0), "gas_cost_eth": float(fork.get("gas_cost_eth") or 0),
                "gas_used": int(fork.get("gas_used") or 0), "reason": candidate.get("reason"),
            })
        return {
            "automatic_multipliers": [1],
            "automatic": {
                "enabled": bool(live.get("running")), "status": "running" if live.get("running") else "idle",
                "sweep_version": 1, "multipliers": [1], "routes_processed": len({item["candidate_id"] for item in results}),
                "sizes_tested": len(results), "passed": sum(1 for item in results if item["passed"]),
                "failed": sum(1 for item in results if not item["passed"]), "skipped": 0,
                "message": "Showing actual fresh 1× fork checks. Higher-size multipliers are not claimed without separate landed proofs.",
                "last_error": live.get("last_error"), "last_result": results[0] if results else None,
                "results": results,
            },
        }

    async def layer2_status(self) -> dict[str, Any]:
        saved = await self.db.kv.find_one({"_id": "layer2_scanner_state"}) or {}
        state = dict(saved.get("value") or {})
        live = await self.db.kv.find_one({"_id": "live_scanner_state"}) or {}
        layer2_live = await self.db.kv.find_one({"_id": "layer2_live_worker_state"}) or {}
        fresh_after = time.time() - 600
        documents = await self.db.candidates.find({
            "historical": {"$ne": True}, "status": "fork_validated",
            "fork.passed": True, "fork.status": "landed", "layer2.s1_approved": True,
            "last_validated_at": {"$gt": fresh_after},
        }).sort("created_at", -1).limit(500).to_list(500)
        opportunities = []
        for document in documents:
            candidate = public(document)
            validation = candidate.get("layer2") or {}
            fork = candidate.get("fork") or {}
            opportunities.append({
                "route_id": validation.get("route_id") or candidate.get("id"),
                "candidate_id": candidate.get("id"), "route": candidate.get("route"),
                "block": fork.get("block") or candidate.get("block"), "status": "landed",
                "s1_approved": True, "flash_repayment_verified": validation.get("flash_repayment_verified") is True,
                "net_profit_eth": float(fork.get("net_profit_eth") or 0),
                "economic_net_profit_eth": corrected_economic_net_profit_eth(candidate),
                "tx_hash": fork.get("tx_hash"),
                "checked_at": validation.get("checked_at") or candidate.get("last_validated_at") or candidate.get("created_at"),
                "created_at": candidate.get("created_at"),
            })
        tiers = (1.0, 5.0, 10.0, 1000.0)
        visible_opportunities = [
            item for item in opportunities
            if item["flash_repayment_verified"] and item["net_profit_eth"] >= 1.0
        ]
        state.update({
            "name": "Layer 2 independent post-fork S1 validator",
            "active": self.layer2_worker_running,
            "layer2_worker_active": self.layer2_worker_running,
            "main_scanner_active": bool(live.get("running")),
            "layer2_worker_error": layer2_live.get("last_error"),
            "source": "fresh Layer 2 scans and landed Anvil transactions",
            "reporting_tiers_eth": list(tiers), "route_depths": [2, 3, 4, 5, 6],
            "s1_approved_routes": len({item["route_id"] for item in opportunities}),
            "profit_tiers": [
                {
                    "threshold_eth": tier,
                    "validated_routes": sum(
                        1 for item in visible_opportunities
                        if item["economic_net_profit_eth"] is not None
                        and item["economic_net_profit_eth"] >= tier
                    ),
                }
                for tier in tiers
            ],
            "profit_tier_basis": "corrected_economic_net_after_gas",
            "landed_opportunities": opportunities,
        })
        state.setdefault("blocks_scanned", 0)
        state.setdefault("plans_seen", 0)
        state.setdefault("fork_checks", 0)
        state.setdefault("fork_landed", 0)
        state.setdefault("recent", [])
        return state

    async def update_config(self, patch: dict[str, Any]) -> dict[str, Any]:
        cfg = await self.config()
        numeric = {"max_trade_weth", "max_gas_gwei", "daily_loss_limit_eth", "min_profit_eth", "min_trade_eth", "priority_tip_gwei", "quote_tolerance_bps", "min_pool_weth", "max_trade_notional_eth", "v3_depth_multiplier", "scan_floor_bps"}
        integers = {"base_fee_buffer_blocks", "max_lag_blocks", "max_sims_per_block", "max_fork_checks_per_block"}
        for key, value in patch.items():
            if key == "clear_max_trade" and value:
                cfg["max_trade_weth"] = None
            elif key in numeric:
                if value in (None, "") and key not in {"min_profit_eth", "max_gas_gwei", "daily_loss_limit_eth"}:
                    cfg[key] = None
                    continue
                number = float(value)
                if number < 0:
                    raise ValueError(f"{key} must be >= 0")
                if key == "min_trade_eth" and number < 5:
                    raise ValueError("min_trade_eth must be at least 5 ETH")
                if key in {"max_trade_weth", "max_trade_notional_eth"} and number > 10000:
                    raise ValueError(f"{key} must be <= 10000 ETH")
                if key == "min_profit_eth" and number < 1:
                    raise ValueError("min_profit_eth must be at least 1 ETH")
                cfg[key] = number
            elif key in integers:
                number = int(value)
                if number < 0 or number != float(value):
                    raise ValueError(f"{key} must be a non-negative whole number")
                cfg[key] = number
            elif key == "executor_address":
                address = str(value or "").strip()
                if address and not is_address(address):
                    raise ValueError("executor_address must be a 0x-prefixed 20-byte address")
                cfg[key] = to_checksum_address(address) if address else ""
            elif key in {"start_tokens", "hub_tokens"}:
                cfg[key] = [str(item).strip() for item in (value or []) if str(item).strip()][:24]
            elif key == "leg_counts":
                legs = sorted({int(item) for item in (value or [])})
                if not legs or any(item < 2 or item > 6 for item in legs):
                    raise ValueError("leg counts must be between 2 and 6")
                cfg[key] = legs
            elif key == "blacklist":
                clean = []
                for entry in value:
                    if not is_address(str(entry.get("address") or "")):
                        raise ValueError("invalid blacklist address")
                    clean.append({"symbol": str(entry.get("symbol") or "")[:32], "address": to_checksum_address(entry["address"]), "reason": str(entry.get("reason") or "")[:120]})
                cfg[key] = clean
            elif key in {"auto_fork_check", "require_fork_pass", "allow_unverified_v3"}:
                cfg[key] = bool(value)
        if float(cfg.get("min_trade_eth") or 5) > float(cfg.get("max_trade_weth") or 10000):
            raise ValueError("min_trade_eth cannot exceed max_trade_weth")
        await self.save_config(cfg)
        await self.add_event("info", "config", "Guardrails updated")
        return cfg

    async def set_mode(self, mode: str, confirm: str | None) -> dict[str, Any]:
        mode = mode.lower()
        if mode not in {"observe", "simulate", "live"}:
            raise ValueError("mode must be observe, simulate or live")
        cfg = await self.config()
        if mode == "live":
            if not settings.allow_live_mainnet:
                raise PermissionError("Live mainnet execution is disabled by deployment policy")
            if confirm != "LIVE":
                raise ValueError("Type LIVE to confirm")
            if not cfg.get("executor_address"):
                raise ValueError("Deploy and save an executor address before enabling LIVE")
            if not cfg.get("max_trade_weth") or not cfg.get("daily_loss_limit_eth"):
                raise ValueError("Set positive trade-size and daily-loss limits before enabling LIVE")
        cfg["mode"] = mode
        await self.save_config(cfg)
        await self.add_event("info", "mode", f"Mode set to {mode}")
        return cfg

    async def kill(self) -> dict[str, Any]:
        cfg = await self.config()
        cfg.update({"killed": True, "mode": "observe"})
        await self.save_config(cfg)
        await self.add_event("halt", "kill", "Kill switch engaged; execution stopped")
        return cfg

    async def resume(self) -> dict[str, Any]:
        cfg = await self.config()
        cfg.update({"killed": False, "halted": False, "halt_reason": None})
        await self.save_config(cfg)
        await self.add_event("info", "kill", "Halt released; mode unchanged")
        return cfg

    async def funnel(self) -> dict[str, Any]:
        saved = await self.db.kv.find_one({"_id": "historical_funnel"})
        return (saved or {}).get("value") or {key: saved[key] for key in ("hours", "stages", "rejections_by_stage")} if saved else {"hours": 24, "stages": [], "rejections_by_stage": {}}

    async def rootcause(self) -> dict[str, Any]:
        saved = await self.db.kv.find_one({"_id": "historical_rootcause"})
        return {key: saved[key] for key in ("rows", "by_class")} if saved else {"rows": [], "by_class": {}}

    async def events(self, limit: int) -> list[dict[str, Any]]:
        return [public(doc) async for doc in self.db.events.find().sort("created_at", -1).limit(limit)]

    async def trades(self, limit: int) -> dict[str, Any]:
        rows = [public(doc) async for doc in self.db.trades.find().sort("created_at", -1).limit(limit)]
        landed = [row for row in rows if row.get("status") == "landed"]
        return {"trades": rows, "total_pnl_eth": sum(float(row.get("pnl_eth") or 0) for row in landed), "landed": len(landed)}

    async def tokens(self) -> dict[str, Any]:
        found = {token.address.lower(): {"symbol": token.symbol, "address": token.address, "decimals": token.decimals} for token in registry.all()}
        async for doc in self.db.custom_tokens.find():
            found[doc["address"].lower()] = {"symbol": doc["symbol"], "address": doc["address"], "decimals": doc["decimals"]}
        return {"tokens": sorted(found.values(), key=lambda item: item["symbol"])}

    async def add_token(self, symbol: str, address: str, decimals: int) -> dict[str, Any]:
        token = registry.add_raw(symbol, address, decimals)
        await self.db.custom_tokens.update_one({"_id": token.address.lower()}, {"$set": {"symbol": token.symbol, "address": token.address, "decimals": token.decimals}}, upsert=True)
        await self.add_event("info", "config", f"Token added {token.symbol} {token.address}")
        return {"token": {"symbol": token.symbol, "address": token.address, "decimals": token.decimals}}

    async def candidate_tokens(self) -> dict[str, Any]:
        rows = await self.candidates("executable", 500, None)
        block = await asyncio.to_thread(self.rpc.block_number)
        tokens: dict[str, dict[str, Any]] = {}
        for candidate in rows:
            quote_legs = (candidate.get("quote") or {}).get("legs") or []
            for index, leg in enumerate(candidate.get("pools") or []):
                quote = quote_legs[index] if index < len(quote_legs) else {}
                for side in ("in", "out"):
                    address = quote.get(f"token_{side}")
                    symbol = leg.get(f"token_{side}")
                    if not address or not symbol or not is_address(str(address)):
                        continue
                    key = str(address).lower()
                    tokens.setdefault(key, {
                        "symbol": symbol, "address": to_checksum_address(address),
                        "decimals": int((candidate.get("fork_replay") or {}).get("decimals") or 18),
                        "candidate_id": candidate["id"], "route": candidate.get("route"),
                        "fork_block": (candidate.get("fork") or {}).get("block") or candidate.get("block"),
                        "fork_age_blocks": max(0, block - int((candidate.get("fork") or {}).get("block") or candidate.get("block") or 0)),
                        "proof_source": "original_scanner",
                    })
        default = next(iter(tokens), None)
        return {"current_block": block, "candidates_scanned": len(rows), "candidate_limit_reached": len(rows) >= 500, "scanner_passed_candidates": len(rows), "tokens": list(tokens.values()), "default_token": default}

    async def validate_tokens(self, token_addresses: list[str], account: str | None) -> dict[str, Any]:
        cfg = await self.config()
        if not cfg.get("executor_address"):
            raise ValueError("Set the executor contract in Guardrails first")
        if account:
            account = to_checksum_address(account)
        block = await asyncio.to_thread(self.rpc.block_number)
        executor = Executor(self.rpc, cfg["executor_address"], "", 1)
        if not await asyncio.to_thread(executor.has_code):
            raise ValueError("configured executor has no contract code")
        profile = await asyncio.to_thread(executor.detect_profile)
        if not profile:
            raise ValueError("executor profile could not be verified")
        owner = await asyncio.to_thread(executor.owner)
        paused = await asyncio.to_thread(executor.paused)
        results = []
        for address in token_addresses:
            address = to_checksum_address(address)
            code = await asyncio.to_thread(self.rpc.call, "eth_getCode", [address, "latest"])
            has_code = bool(code and int(str(code), 16))
            allowed = await asyncio.to_thread(executor.token_allowed, address) if has_code else None
            status = "not_a_contract" if not has_code else "allowed" if allowed else "not_allowed" if allowed is False else "unreadable"
            transaction = None
            if status == "not_allowed" and account and owner and owner.lower() == account.lower():
                data = codec.encode_set_token_allowed(address, True)
                await asyncio.to_thread(self.rpc.eth_call, executor.address, data, "latest", account)
                transaction = {"from": account, "to": executor.address, "data": data, "value": "0x0", "chain_id": 1}
            results.append({"address": address, "symbol": (registry.get(address).symbol if registry.get(address) else address), "has_code": has_code, "allowed": allowed, "status": status, "allow_transaction": transaction})
        return {
            "chain_id": 1, "block": block, "checked_at": time.time(), "executor": executor.address,
            "owner": owner, "owner_matches": bool(account and owner and owner.lower() == account.lower()),
            "paused": paused, "profile": profile, "supported_dexes": [{"name": dex.name, "kind": dex.kind, "factory": dex.factory} for dex in DEX_BY_KEY.values()],
            "tokens": results,
        }

    async def wallet_preflight(self, candidate_id: str, account: str) -> dict[str, Any]:
        cfg = await self.config()
        if not settings.allow_live_mainnet or cfg.get("mode") != "live":
            raise ValueError("Enable LIVE mode with explicit confirmation before wallet preflight")
        if cfg.get("killed") or cfg.get("halted"):
            raise ValueError(cfg.get("halt_reason") or "Execution is stopped by the guardrails")
        account = to_checksum_address(account)
        if not cfg.get("executor_address"):
            raise ValueError("Deploy the executor and save its address in Guardrails first")
        candidate = await self.candidate(candidate_id)
        if not candidate or candidate.get("status") != "fork_validated":
            raise ValueError("Only a freshly fork-validated candidate can be prepared")
        fork = candidate.get("fork") or {}
        replay = candidate.get("fork_replay")
        if candidate.get("historical") or (candidate.get("revalidation") or {}).get("status") != "passed":
            raise ValueError("Refresh this historical route on a latest-block fork first")
        if fork.get("passed") is not True or fork.get("status") != "landed" or not self.valid_replay(replay):
            raise ValueError("Candidate does not have a landed fork proof and complete replay")
        current_block = await asyncio.to_thread(self.rpc.block_number)
        replay_block = int(replay["block"])
        if current_block < replay_block or current_block - replay_block > 2:
            raise ValueError("Fork proof is stale; refresh it before preflight")
        if float(fork.get("net_profit_eth") or 0) < float(cfg.get("min_profit_eth") or 1.0):
            raise ValueError("Candidate fork net is below the execution target")
        if float(candidate.get("amount_in_eth") or 0) > float(cfg.get("max_trade_weth") or 0):
            raise ValueError("Candidate exceeds the max trade size guardrail")
        if (candidate.get("wallet_execution") or {}).get("status") in {"submitted", "landed", "reverted"}:
            raise ValueError("This candidate already has a wallet transaction")
        executor = Executor(self.rpc, cfg["executor_address"], "", 1)
        if not await asyncio.to_thread(executor.has_code):
            raise ValueError("Configured executor has no code on Ethereum mainnet")
        profile = await asyncio.to_thread(executor.detect_profile)
        if not profile:
            raise ValueError("Configured executor profile could not be verified")
        owner = await asyncio.to_thread(executor.owner)
        if not owner or (profile != "flasharb_auto" and owner.lower() != account.lower()):
            raise ValueError("Connected wallet is not the executor owner")
        if await asyncio.to_thread(executor.paused):
            raise ValueError("Executor contract is paused")
        if profile == "flasharb_auto" and not await asyncio.to_thread(executor.trading_enabled):
            raise ValueError("Auto executor trading is disabled")
        start_token = str(replay["start_token"])
        swaps = [tuple(swap) for swap in replay["swaps"]]
        if profile == "atomic_two_leg" and len(swaps) != 2:
            raise ValueError("This executor supports exactly two legs")
        expected_lender = BALANCER_VAULT if int(replay["lender_kind"]) == 0 else AAVE_V3_POOL
        if str(replay["lender_address"]).lower() != expected_lender.lower():
            raise ValueError("Candidate flash-loan provider does not match the executor")
        token_addresses = list(dict.fromkeys([start_token, *[str(swap[2]) for swap in swaps], *[str(swap[3]) for swap in swaps]]))
        route_legs = []
        for index, swap in enumerate(swaps):
            route_legs.append({"leg": index + 1, "dex": str((candidate.get("pools") or [{}])[index].get("dex") or "DEX") if index < len(candidate.get("pools") or []) else "DEX", "kind": "v2" if int(swap[0]) == 0 else "v3", "pool": to_checksum_address(str(swap[1])), "token_in": to_checksum_address(str(swap[2])), "token_in_symbol": (registry.get(str(swap[2])).symbol if registry.get(str(swap[2])) else str(swap[2])), "token_out": to_checksum_address(str(swap[3])), "token_out_symbol": (registry.get(str(swap[3])).symbol if registry.get(str(swap[3])) else str(swap[3])), "fee": int(swap[4])})
        route_tokens = []
        missing = []
        for address in token_addresses:
            address = to_checksum_address(address)
            code = await asyncio.to_thread(self.rpc.call, "eth_getCode", [address, "latest"])
            if not code or not int(str(code), 16):
                raise ValueError(f"Route token {address} has no contract code")
            allowed = await asyncio.to_thread(executor.token_allowed, address)
            if allowed is None:
                raise ValueError("Could not read the executor token allowlist")
            route_tokens.append({"address": address, "symbol": (registry.get(address).symbol if registry.get(address) else address), "allowed": allowed})
            if not allowed:
                missing.append(address)
        if missing:
            transactions = []
            for address in missing[:1]:
                data = codec.encode_set_token_allowed(address, True)
                await asyncio.to_thread(self.rpc.eth_call, executor.address, data, "latest", account)
                transactions.append({"from": account, "to": executor.address, "data": data, "value": "0x0", "chain_id": 1, "tokens": [address]})
            return {"ready": False, "reason": "Approve this route's missing token permission in the owner wallet, then refresh preflight.", "missing_tokens": missing, "allowlist_transaction": transactions[0], "allowlist_transactions": transactions, "executor_profile": profile, "fork_block": replay_block, "current_block": current_block, "fork_age_blocks": current_block - replay_block, "route_legs": route_legs, "route_tokens": route_tokens}
        decimals = int(replay.get("decimals") or 18)
        price_eth = Decimal(str(replay.get("price_eth") or 0))
        if price_eth <= 0:
            raise ValueError("Current ETH valuation is unavailable")
        units = Decimal(10) ** decimals
        target = Decimal(str(cfg.get("min_profit_eth") or 1.0))
        minimum_profit = int((target / price_eth * units).to_integral_value(rounding=ROUND_CEILING))
        gas_price = await asyncio.to_thread(self.rpc.gas_price)
        gas_gwei = gas_price / 1e9
        if gas_gwei > float(cfg.get("max_gas_gwei") or 0):
            raise ValueError("Current gas price exceeds the configured cap")
        deadline = int(time.time()) + 120
        gas_estimate = 0
        data = ""
        for _ in range(3):
            data = codec.encode_profiled_executor_trade(profile, start_token, int(replay["amount"]), int(replay["lender_kind"]), str(replay["lender_address"]), swaps, max(1, minimum_profit), deadline)
            ok, result = await asyncio.to_thread(executor.simulate_calldata, data, account, current_block)
            if not ok:
                decoded = decode_revert_reason(str(result))
                raise ValueError(f"Current mainnet simulation rejected this route{ f' ({decoded})' if decoded else ''}: {redact_rpc_urls(str(result))[:240]}")
            transaction = {"from": account, "to": executor.address, "data": data, "value": "0x0"}
            gas_estimate = int(await asyncio.to_thread(self.rpc.call, "eth_estimateGas", [transaction, hex(current_block)]), 16)
            gas_fee = gas_estimate * gas_price / 1e18
            required = int(((target + Decimal(str(gas_fee * 1.25))) / price_eth * units).to_integral_value(rounding=ROUND_CEILING))
            if required <= minimum_profit:
                break
            minimum_profit = required
        else:
            raise ValueError("Could not satisfy the gas-cover floor")
        minimum_eth = float(Decimal(minimum_profit) / units * price_eth)
        net_floor = minimum_eth - gas_fee * 1.25
        calldata_hash = "0x" + keccak(bytes.fromhex(data[2:])).hex()
        stored = {"status": "preflight", "account": account, "executor_address": executor.address, "executor_profile": profile, "calldata_hash": calldata_hash, "minimum_profit_raw": str(minimum_profit), "deadline": deadline, "fork_block": replay_block, "prepared_at": int(time.time())}
        await self.db.candidates.update_one({"_id": candidate_id}, {"$set": {"wallet_execution": stored}})
        return {
            "ready": True, "transaction": {"from": account, "to": executor.address, "data": data, "value": "0x0", "chain_id": 1, "gas_estimate": gas_estimate},
            "route": candidate.get("route"), "route_legs": route_legs, "route_tokens": route_tokens,
            "fork_block": replay_block, "current_block": current_block, "fork_age_blocks": current_block - replay_block,
            "target_net_profit_eth": float(target), "minimum_profit_raw": str(minimum_profit),
            "minimum_profit_eth": minimum_eth, "estimated_gas_fee_eth": gas_fee,
            "estimated_net_profit_eth": net_floor, "gas_price_gwei": gas_gwei, "deadline": deadline,
            "executor_profile": profile,
            "warning": "Simulation passed a gas-buffered on-chain floor; it is not a profit guarantee. A reverted transaction still costs gas.",
        }

    async def record_trade(self, candidate_id: str, account: str, tx_hash: str) -> dict[str, Any]:
        if not TX_HASH.fullmatch(tx_hash or ""):
            raise ValueError("Transaction hash is invalid")
        account = to_checksum_address(account)
        candidate = await self.candidate(candidate_id)
        if not candidate:
            raise ValueError("Candidate not found")
        cfg = await self.config()
        preflight = candidate.get("wallet_execution") or {}
        tx_hash = tx_hash.lower()
        tx = await asyncio.to_thread(self.rpc.call, "eth_getTransactionByHash", [tx_hash])
        if not tx:
            return {"status": "pending", "tx_hash": tx_hash}
        if str(tx.get("from") or "").lower() != account.lower() or str(tx.get("to") or "").lower() != str(cfg.get("executor_address") or "").lower():
            raise ValueError("Transaction sender or executor does not match")
        data = str(tx.get("input") or tx.get("data") or "")
        calldata_hash = "0x" + keccak(bytes.fromhex(data.removeprefix("0x"))).hex()
        if preflight.get("status") != "preflight" or preflight.get("account", "").lower() != account.lower() or preflight.get("calldata_hash", "").lower() != calldata_hash.lower():
            raise ValueError("Transaction does not match the latest wallet preflight")
        receipt = await asyncio.to_thread(self.rpc.call, "eth_getTransactionReceipt", [tx_hash])
        if not receipt:
            await self.db.candidates.update_one({"_id": candidate_id}, {"$set": {"wallet_execution": {**preflight, "status": "submitted", "tx_hash": tx_hash}}})
            return {"status": "pending", "tx_hash": tx_hash}
        status = "landed" if str(receipt.get("status", "0x0")).lower() == "0x1" else "reverted"
        gas_used = int(receipt.get("gasUsed", "0x0"), 16)
        gas_price = int(receipt.get("effectiveGasPrice", "0x0"), 16)
        trade = {
            "_id": tx_hash, "created_at": time.time() * 1000, "route": candidate.get("route"),
            "tx_hash": tx_hash, "status": status, "amount_in_eth": candidate.get("amount_in_eth"),
            "expected_profit_eth": (candidate.get("fork") or {}).get("net_profit_eth"),
            "realized_profit_eth": None, "gas_cost_eth": gas_used * gas_price / 1e18,
            "pnl_eth": None, "included_block": int(receipt.get("blockNumber", "0x0"), 16),
        }
        await self.db.trades.update_one({"_id": tx_hash}, {"$set": trade}, upsert=True)
        await self.db.candidates.update_one({"_id": candidate_id}, {"$set": {"wallet_execution": {**preflight, "status": status, "tx_hash": tx_hash, "block": trade["included_block"]}}})
        await self.add_event("info" if status == "landed" else "error", "wallet", f"Wallet transaction {status}: {tx_hash}")
        return {"status": status, "tx_hash": tx_hash, "trade": public(trade)}

    def deployment_data(self, account: str) -> dict[str, Any]:
        return atomic_flash_deployment_data(account)
