"""Continuous original-scanner worker with newHeads triggers and real fork proofs."""
from __future__ import annotations

import json
import logging
import math
import os
import threading
import time
import uuid
from dataclasses import fields, replace
from decimal import Decimal, ROUND_CEILING
from typing import Any

import websocket

from .algorithms import AlgorithmicRouteFinder, SignalEngine
from .app.chain import registry
from .app.config import EngineConfig
from .app.flashloan import LenderBook
from .app.forkcheck import ForkPool, profit_floor_raw
from .app.layer2 import Layer2Scanner
from .app.pools import Pool, PoolBook
from .app.route_fairness import depth_balanced
from .app.rpc import RpcClient, redact_rpc_urls
from .app.scanner import Plan, Scanner
from .app.settings import MAX_TRADE_ETH, settings
from .economic_profit import corrected_economic_net_profit_eth, corrected_economic_values, economic_check
from .storage_safe import storage_safe
from .postgres_store import sync_database

log = logging.getLogger(__name__)


def exact_quote_can_clear_fork_floor(
    gross_raw: int,
    flash_fee_raw: float,
    min_profit_raw: int,
) -> bool:
    """Return whether a chain quote can meet the executor's post-fee floor."""
    required = int(min_profit_raw) + math.ceil(max(0.0, float(flash_fee_raw)))
    return int(gross_raw) >= required


def _pool_to_cache(pool: Pool) -> dict[str, Any]:
    cached: dict[str, Any] = {}
    for item in fields(pool):
        value = getattr(pool, item.name)
        cached[item.name] = "0x" + value.hex() if isinstance(value, bytes) else value
    return cached


def _pool_from_cache(value: dict[str, Any]) -> Pool:
    cached = dict(value)
    hook_data = cached.get("hook_data")
    if isinstance(hook_data, str):
        cached["hook_data"] = bytes.fromhex(hook_data.removeprefix("0x"))
    return Pool(**cached)


class DatabaseLayer2Store:
    def __init__(self, db: Any) -> None:
        self.db = db

    def get_json(self, key: str) -> dict | None:
        document = self.db.kv.find_one({"_id": key})
        return (document or {}).get("value")

    def set_json(self, key: str, value: dict) -> None:
        self.db.kv.update_one({"_id": key}, {"$set": {"value": storage_safe(value)}}, upsert=True)

    def candidates(self, view: str, limit: int = 500) -> list[dict]:
        query = {"status": "fork_validated", "fork.passed": True, "fork.status": "landed"}
        rows = []
        for document in self.db.candidates.find(query).sort("created_at", -1).limit(limit):
            document["id"] = str(document.pop("_id"))
            rows.append(document)
        return rows


class LiveScannerWorker:
    def __init__(self) -> None:
        self.db = sync_database
        self.rpc = RpcClient(settings.rpc_urls, settings.rpc_headers(), timeout=45.0)
        self.book = PoolBook(self.rpc, registry)
        self._pool_cache_saved_at = 0.0
        self._restore_pool_cache()
        self.lenders = LenderBook(self.rpc)
        self.scanner = Scanner(self.rpc, self.book, registry, self.lenders)
        self.algorithms = AlgorithmicRouteFinder(self.scanner)
        self.signals = SignalEngine()
        self.fork = ForkPool()
        self.layer2 = Layer2Scanner(DatabaseLayer2Store(self.db))
        self.stop_event = threading.Event()
        self.ws_wakeup = threading.Event()
        self.ws_head = 0
        self.ws_connected = False
        self.ws_error: str | None = None
        self.last_head = 0
        self.chain_id: int | None = None
        self._state_lock = threading.Lock()
        for token in self.db.custom_tokens.find():
            try:
                registry.add_raw(token["symbol"], token["address"], int(token["decimals"]))
            except Exception:
                continue

    def _restore_pool_cache(self) -> None:
        cached = self.db.kv.find_one({"_id": "scanner_pool_cache"})
        if not cached or int(cached.get("chain_id", 0)) != settings.chain_id:
            return
        saved_at = float(cached.get("saved_at") or 0)
        max_age = max(300.0, settings.pool_refresh_seconds * 2)
        if saved_at <= 0 or time.time() - saved_at > max_age:
            return
        try:
            pools = [_pool_from_cache(item) for item in cached.get("pools", []) if isinstance(item, dict)]
        except (TypeError, ValueError, KeyError) as exc:
            log.warning("ignoring invalid PostgreSQL pool cache: %s", type(exc).__name__)
            return
        self.book.pools = {pool.key: pool for pool in pools}
        self.book.v4_cache = {pool.key: pool for pool in pools if pool.kind == "v4"}
        self.book.v4_indexed_pairs = {
            (str(pair[0]), str(pair[1]))
            for pair in cached.get("v4_indexed_pairs", [])
            if isinstance(pair, (list, tuple)) and len(pair) == 2
        }
        self.book.v4_last_head = int(cached.get("v4_last_head") or 0)
        self.book.last_discovery = time.time()
        self.book.discovery_tokens = len(registry.all())
        self.book.active_token_batch = self.book.discovery_tokens
        self._pool_cache_saved_at = saved_at
        log.info("restored %d cached pools from PostgreSQL", len(pools))

    def _persist_pool_cache(self) -> None:
        now = time.time()
        if not self.book.pools or now - self._pool_cache_saved_at < max(300.0, settings.pool_refresh_seconds):
            return
        self.db.kv.update_one(
            {"_id": "scanner_pool_cache"},
            {"$set": {
                "chain_id": settings.chain_id,
                "saved_at": now,
                "pools": [_pool_to_cache(pool) for pool in self.book.pools.values()],
                "v4_indexed_pairs": [list(pair) for pair in self.book.v4_indexed_pairs],
                "v4_last_head": self.book.v4_last_head,
            }},
            upsert=True,
        )
        self._pool_cache_saved_at = now

    def stop(self) -> None:
        self.stop_event.set()
        self.ws_wakeup.set()
        self.fork.stop()
        self.rpc.close()
        self._save_state(running=False, stopped_at=time.time())

    def _save_state(self, **patch: Any) -> None:
        with self._state_lock:
            self.db.kv.update_one(
                {"_id": "live_scanner_state"},
                {"$set": {**patch, "updated_at": time.time()}},
                upsert=True,
            )

    def _event(self, level: str, kind: str, message: str) -> None:
        self.db.events.insert_one({
            "_id": uuid.uuid4().hex,
            "created_at": time.time() * 1000,
            "level": level,
            "kind": kind,
            "message": redact_rpc_urls(message)[:500],
        })

    def _config(self) -> EngineConfig:
        saved = self.db.kv.find_one({"_id": "engine_config"}) or {}
        known = {item.name for item in fields(EngineConfig)}
        values = {key: value for key, value in saved.items() if key in known}
        cfg = EngineConfig(**values)
        symbols = registry.symbols()
        # Keep discovery broad and stable; only the start-token scan batch rotates.
        cfg.hub_tokens = symbols
        cfg.start_tokens = symbols
        cfg.leg_counts = [2, 3, 4, 5, 6]
        cfg.min_trade_eth = max(5.0, float(cfg.min_trade_eth or 5.0))
        cfg.max_trade_weth = min(MAX_TRADE_ETH, float(cfg.max_trade_weth or MAX_TRADE_ETH))
        cfg.min_profit_eth = max(1.0, float(cfg.min_profit_eth or 1.0))
        return cfg

    def _websocket_loop(self) -> None:
        urls = [item.strip() for item in (os.environ.get("ETH_WS_URLS", "") + "," + os.environ.get("ETH_WS_FALLBACK_URLS", "")).replace(";", ",").split(",") if item.strip()]
        self._save_state(websocket_configured=bool(urls))
        while not self.stop_event.is_set():
            if not urls:
                self.stop_event.wait(30)
                continue
            for url in urls:
                if self.stop_event.is_set():
                    return
                connection = None
                try:
                    connection = websocket.create_connection(url, timeout=20)
                    connection.send(json.dumps({
                        "jsonrpc": "2.0", "id": 1,
                        "method": "eth_subscribe", "params": ["newHeads"],
                    }))
                    self.ws_connected = True
                    self.ws_error = None
                    self._save_state(websocket_connected=True, websocket_error=None)
                    while not self.stop_event.is_set():
                        message = json.loads(connection.recv())
                        header = (message.get("params") or {}).get("result") or {}
                        raw_number = header.get("number")
                        if raw_number:
                            self.ws_head = max(self.ws_head, int(raw_number, 16))
                            self.ws_wakeup.set()
                            self._save_state(websocket_last_block=self.ws_head)
                except Exception as exc:
                    self.ws_connected = False
                    self.ws_error = type(exc).__name__
                    self._save_state(websocket_connected=False, websocket_error=type(exc).__name__)
                    log.info("WebSocket newHeads reconnecting after %s", type(exc).__name__)
                finally:
                    if connection is not None:
                        try:
                            connection.close()
                        except Exception:
                            pass
                self.stop_event.wait(2)

    def run(self) -> None:
        self._save_state(running=True, started_at=time.time(), last_error=None)
        self._event("info", "scanner", "Continuous original scanner started with 2–6 leg coverage")
        threading.Thread(target=self._websocket_loop, name="flasharb-newheads", daemon=True).start()
        while not self.stop_event.is_set():
            try:
                http_head = self.rpc.block_number()
                head = max(http_head, self.ws_head)
                self.chain_id = self.rpc.chain_id() if self.chain_id is None else self.chain_id
                if head > self.last_head:
                    self._scan(head)
                    self.last_head = head
                self._save_state(
                    running=True,
                    head=head,
                    websocket_connected=self.ws_connected,
                    websocket_last_block=self.ws_head or None,
                    last_error=None,
                )
            except Exception as exc:
                message = redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:300]
                self._save_state(running=True, last_error=message)
                log.exception("live scanner tick failed")
                self.stop_event.wait(3)
            self.ws_wakeup.wait(1.0)
            self.ws_wakeup.clear()
        self._save_state(running=False)

    def _scan(self, block: int) -> None:
        started = time.time()
        self._save_state(running=True, last_scan_block=block, last_scan_started_at=started, last_error=None)
        cfg = self._config()
        if cfg.killed or cfg.halted:
            self._save_state(paused=True, pause_reason="killed" if cfg.killed else cfg.halt_reason)
            return
        self.scanner.prepare(cfg, block)
        self._persist_pool_cache()
        symbols = list(cfg.start_tokens)
        batch_size = max(1, int(os.environ.get("SCAN_START_TOKEN_BATCH", "4")))
        batch_count = max(1, math.ceil(len(symbols) / batch_size))
        batch_index = block % batch_count
        start = batch_index * batch_size
        batch = symbols[start:start + batch_size]
        if not batch:
            batch = ["WETH"]
        result = self.scanner.scan(replace(cfg, start_tokens=batch), block)
        self.signals.observe(self.book)
        algorithmic_plans = self._algorithmic_plans(cfg, batch)
        plans_by_key = {plan.route_key: plan for plan in result.plans}
        for plan in algorithmic_plans:
            if plan.route_key in plans_by_key:
                plans_by_key[plan.route_key].notes.extend(note for note in plan.notes if note not in plans_by_key[plan.route_key].notes)
            elif (self.scanner.to_eth(plan.start, plan.net_raw) or 0) >= cfg.min_profit_eth:
                plans_by_key[plan.route_key] = plan
                result.legs_candidate_histogram[plan.legs] = result.legs_candidate_histogram.get(plan.legs, 0) + 1
        result.plans = list(plans_by_key.values())
        self.layer2.observe_scan(result.plans, block, self.scanner)
        for plan in result.misses[:2]:
            self._record(
                plan, block, status="no_gap", stage="S1", rejected_stage="S1",
                reason="NO_GAP" if plan.gross_raw <= 0 else "BELOW_MIN_PROFIT",
                reason_class="real", detail="Local estimate did not clear the 1 ETH discovery floor",
            )
        budget = min(max(0, cfg.max_sims_per_block), max(0, cfg.max_fork_checks_per_block))
        def robust_rank(plan: Plan) -> float:
            net_eth = self.scanner.to_eth(plan.start, plan.net_raw) or 0.0
            score, engines = self.signals.plan_score(plan, net_eth, max(0, block - self.ws_head) if self.ws_head else 0)
            plan.notes.extend(engine for engine in engines if engine not in plan.notes)
            return score

        selected = depth_balanced(
            result.plans,
            lambda plan: plan.legs or plan.route.n_legs,
            budget,
            sort_key=lambda plan: -robust_rank(plan),
            start_offset=block,
        ) if cfg.auto_fork_check else []
        depth_stats = {
            str(depth): {
                "loops_found": result.legs_histogram.get(depth, 0),
                "candidates": result.legs_candidate_histogram.get(depth, 0),
                "fork_checks": 0,
            }
            for depth in cfg.leg_counts
        }
        for plan in selected:
            try:
                if self._evaluate(plan, cfg, block):
                    depth_stats[str(plan.legs)]["fork_checks"] += 1
            except Exception as exc:
                self._record(
                    plan, block, status="fork_failed", stage="FORK", rejected_stage="FORK",
                    reason="FORK_ERROR", reason_class="infra",
                    detail=redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:240],
                )
        price_table = []
        for address, price_eth in self.book.prices_eth.items():
            token = registry.get(address)
            price = float(price_eth)
            if token is None or not math.isfinite(price) or price <= 0:
                continue
            price_usd = price * self.book.eth_price_usd if self.book.eth_price_usd else None
            if price_usd is not None and (not math.isfinite(price_usd) or price_usd <= 0):
                price_usd = None
            price_table.append({
                "symbol": token.symbol,
                "address": token.address,
                "price_eth": price,
                "price_usd": price_usd,
            })
        price_table.sort(key=lambda row: (row["symbol"].upper(), row["address"].lower()))
        self._save_state(
            paused=False,
            pause_reason=None,
            last_scan_block=block,
            last_scan_at=time.time(),
            last_scan_ms=int((time.time() - started) * 1000),
            eth_price_usd=self.book.eth_price_usd,
            pool_price_table=price_table,
            price_updated_block=block,
            price_updated_at=time.time(),
            pools=len(self.book.pools),
            active_pools=sum(1 for pool in self.book.pools.values() if pool.is_ready()),
            loops_found=result.loops_found,
            plans_seen=len(result.plans),
            start_token_batch=batch,
            start_token_batch_index=batch_index + 1,
            start_token_batch_count=batch_count,
            route_depth_stats=depth_stats,
            algorithm_coverage=self.signals.coverage(),
            neural_training_samples=self.signals.neural.samples,
        )
        self._event(
            "info", "scan",
            f"Block {block}: {len(selected)} plans selected for fork validation from {len(result.plans)} local plans; start tokens {', '.join(batch)}",
        )

    def _algorithmic_plans(self, cfg: EngineConfig, batch: list[str]) -> list[Plan]:
        gas_price = self.scanner.gas_price(cfg)
        generated: dict[str, Plan] = {}
        for item in self.algorithms.find(batch):
            start = self.scanner.token_of(item.route.start)
            if start is None:
                continue
            kinds = {edge.pool.kind for edge in item.route.edges}
            cap = self.scanner.notional_cap_raw(cfg, start, kinds)
            if cap <= 0:
                continue
            minimum = self.scanner.from_eth(start, cfg.min_trade_eth) or 1
            floor = max(1, min(cap, max(minimum, int(cap * 0.02))))
            probe = max(floor, int(cap * 0.35))
            plan = self.scanner._size(item.route, start, cap, floor, gas_price, cfg, probe)
            if plan is None:
                continue
            plan.notes.append(item.engine)
            if plan.route_key in generated:
                generated[plan.route_key].notes.extend(note for note in plan.notes if note not in generated[plan.route_key].notes)
            else:
                generated[plan.route_key] = plan
        return list(generated.values())

    def _evaluate(self, plan: Plan, cfg: EngineConfig, block: int) -> bool:
        start, route = plan.start, plan.route
        price = self.scanner.eth_per_token(start) or 0.0
        kinds = {edge.pool.kind for edge in route.edges}
        lender, note = self.lenders.best_for_route(start, plan.amount, kinds)
        if lender is None:
            self.layer2.record_unchecked(plan, block=block, reason="FLASH_LIQUIDITY", symbol_of=self.scanner.symbol_of)
            self._record(plan, block, status="rejected", stage="S1", rejected_stage="S1", reason="FLASH_LIQUIDITY", reason_class="real", detail=note)
            return False
        cap = self.scanner.notional_cap_raw(cfg, start)
        if "balancer" in kinds:
            aave_cap = int(self.lenders.capacity(lender, start) * 0.98)
            cap = min(cap, aave_cap) if cap else aave_cap
        amount = min(plan.amount, cap) if cap else plan.amount
        amount_eth = self.scanner.to_eth(start, amount) or 0.0
        if 0 < amount_eth < cfg.min_trade_eth:
            minimum_amount = self.scanner.from_eth(start, cfg.min_trade_eth) or 0
            if minimum_amount > 0 and minimum_amount <= cap and self.lenders.capacity(lender, start) >= minimum_amount:
                amount = minimum_amount
                amount_eth = self.scanner.to_eth(start, amount) or 0.0
        if amount <= 0 or amount_eth < cfg.min_trade_eth or amount_eth > float(cfg.max_trade_weth or MAX_TRADE_ETH) * 1.001:
            self._record(plan, block, status="rejected", stage="S1", rejected_stage="GUARD", reason="SIZE_CAP", reason_class="guard", detail="Route principal is outside the 5–10,000 ETH guardrail")
            return False
        if plan.gas_price / 1e9 > cfg.max_gas_gwei:
            self._record(plan, block, status="rejected", stage="S1", rejected_stage="GUARD", reason="GAS_PRICE_CAP", reason_class="guard", detail="Current gas exceeds the configured cap")
            return False
        exact_out, exact_legs, verified = self.scanner.exact_quote(route, amount, block)
        if not verified or exact_out <= 0 or len(exact_legs) != len(route.edges):
            self._record(
                plan, block, status="fork_failed", stage="FORK", rejected_stage="FORK",
                reason="QUOTE_UNVERIFIED", reason_class="infra",
                detail="A chained on-chain quote was unavailable; no fork proof was attempted",
            )
            return False
        fork_swaps = []
        legs = []
        current = amount
        for index, edge in enumerate(route.edges):
            quoted = exact_legs[index]
            out = int(quoted["amount_out"])
            if out <= 0:
                raise ValueError("on-chain pool quote returned zero")
            kind_code = {"v2": 0, "v3": 1, "balancer": 2, "curve": 3, "v4": 4}.get(edge.pool.kind)
            if kind_code is None:
                raise ValueError("unsupported swap adapter")
            adapter_data = edge.pool.adapter_data(edge.token_in, edge.token_out)
            swap = (
                kind_code, edge.pool.address, edge.token_in, edge.token_out,
                edge.pool.adapter_fee, max(1, int(out * (1 - cfg.quote_tolerance_bps / 10_000))),
            )
            fork_swaps.append((*swap, adapter_data) if adapter_data else swap)
            legs.append({"pool": edge.pool.address, "token_in": edge.token_in, "token_out": edge.token_out, "amount_in": str(current), "amount_out": str(out), "source": quoted.get("source")})
            current = out
        replay_swaps = [
            [*swap[:-1], "0x" + swap[-1].hex()] if len(swap) == 7 and isinstance(swap[-1], bytes) else list(swap)
            for swap in fork_swaps
        ]
        replay = {
            "version": 1, "block": block, "start_token": start.address, "amount": str(amount),
            "lender_kind": lender.kind, "lender_address": lender.address, "swaps": replay_swaps,
            "decimals": start.decimals, "price_eth": price,
        }
        minimum_net = max(1.0, float(cfg.min_profit_eth))
        target_raw = profit_floor_raw(minimum_net, price, start.decimals)
        gas_buffer = int(Decimal(str(max(0.0, plan.gas_cost_raw))).to_integral_value(rounding=ROUND_CEILING))
        gross = exact_out - amount
        flash_fee = amount * lender.fee_bps / 10_000.0
        net = gross - flash_fee - plan.gas_cost_raw
        min_profit_raw = max(target_raw + gas_buffer, int(max(0, net) * 0.8))
        if not exact_quote_can_clear_fork_floor(gross, flash_fee, min_profit_raw):
            self._record(
                plan,
                block,
                status="no_gap",
                stage="S1",
                rejected_stage="S1",
                reason="BELOW_MIN_PROFIT",
                reason_class="real",
                detail="Sequential on-chain quotes cannot clear the fork profit floor; simulation skipped",
                amount=amount,
                gross=gross,
                gas_cost=plan.gas_cost_raw,
                net=net,
                extra={
                    "quote": {
                        "amount_in": str(amount),
                        "amount_out": str(exact_out),
                        "source": "chained_onchain_quotes",
                        "validator": "mainnet_fork",
                    },
                },
            )
            return False
        verdict = self.fork.check(
            block=block, start_token=start.address, amount=amount,
            lender_kind=lender.kind, lender_address=lender.address, swaps=fork_swaps,
            deadline=int(time.time()) + 120, decimals=start.decimals, price_eth=price,
            min_profit_raw=min_profit_raw, minimum_net_profit_eth=minimum_net,
        )
        fork_payload = verdict.as_dict()
        economic_candidate = {"fork": fork_payload, "fork_replay": replay}
        economic_passed, economic_reason = economic_check(economic_candidate, minimum_net)
        layer2 = self.layer2.record_fork_result(
            plan, block=block, amount=amount, amount_eth=amount_eth,
            max_trade_eth=min(float(cfg.max_trade_weth or MAX_TRADE_ETH), MAX_TRADE_ETH),
            chain_id=self.chain_id, lender=lender,
            lender_capacity=self.lenders.capacity(lender, start), fork=fork_payload,
            estimated_net_eth=self.scanner.to_eth(start, plan.net_raw), symbol_of=self.scanner.symbol_of,
        )
        passed = verdict.passed and layer2["s1_approved"] and economic_passed
        if passed:
            status, stage, rejected_stage, reason, reason_class = "fork_validated", "FORK", None, None, None
            detail = None
        else:
            status = ("fork_rejected" if verdict.passed and layer2["s1_approved"] and not economic_passed
                      else "layer2_rejected" if verdict.passed else "stale" if verdict.reason == "FORK_STATE_UNAVAILABLE"
                      else "fork_rejected" if verdict.reason in {"FORK_UNPROFITABLE", "FORK_NO_PROFIT", "FORK_SLIPPAGE", "FORK_BELOW_MIN_NET"} else "fork_failed")
            stage, rejected_stage = "FORK", "FORK"
            reason = (economic_reason if verdict.passed and layer2["s1_approved"] and not economic_passed
                      else "LAYER2_VALIDATION" if verdict.passed else verdict.reason or "FORK_ERROR")
            reason_class = "real" if status == "fork_rejected" else "infra"
            detail = ", ".join(layer2["failures"]) if verdict.passed else verdict.error or "Mainnet fork rejected candidate"
        self._record(
            plan, block, status=status, stage=stage, rejected_stage=rejected_stage,
            reason=reason, reason_class=reason_class, detail=detail, amount=amount,
            gross=gross, gas_cost=plan.gas_cost_raw, net=net,
            extra={
                "quote": {"legs": legs, "amount_in": str(amount), "amount_out": str(current), "source": "chained_onchain_quotes", "validator": "mainnet_fork"},
                "sim": {"replaced_stages": ["S2", "S3"], "fork": fork_payload},
                "fork": fork_payload, "fork_replay": replay, "layer2": layer2,
            },
        )
        if passed:
            economic_net = corrected_economic_net_profit_eth({
                "fork": fork_payload,
                "fork_replay": replay,
            })
            reported_net = f"{economic_net:.6f} ETH corrected net after gas" if economic_net is not None else "economic net unavailable"
            self._event(
                "info", "fork",
                f"Fresh landed fork proof: {route.label(self.scanner.symbol_of)} · {reported_net} · scanner net {fork_payload['net_profit_eth']:.6f} ETH · block {block}",
            )
        return True

    def _record(self, plan: Plan, block: int, *, status: str, stage: str, rejected_stage: str | None, reason: str | None, reason_class: str | None, detail: str | None, amount: int | None = None, gross: float | None = None, gas_cost: float | None = None, net: float | None = None, extra: dict | None = None) -> None:
        start = plan.start
        amount = plan.amount if amount is None else amount
        gross = plan.gross_raw if gross is None else gross
        gas_cost = plan.gas_cost_raw if gas_cost is None else gas_cost
        net = plan.net_raw if net is None else net
        passed = status == "fork_validated"
        now = time.time()
        scanner_price = self.scanner.eth_per_token(start)
        candidate = {
            "_id": uuid.uuid4().hex[:12], "block": block, "created_at": now,
            "route": plan.route.label(self.scanner.symbol_of), "route_key": plan.route_key,
            "symbol": start.symbol, "legs": plan.legs, "start_token": start.symbol,
            "pools": self.scanner.pools_payload(plan.route), "status": status,
            "stage_reached": stage, "rejected_stage": rejected_stage,
            "reason": reason, "reason_class": reason_class, "detail": detail,
            "amount_in_eth": self.scanner.to_eth(start, amount),
            "amount_in_token": amount / 10 ** start.decimals,
            "scanner_price_eth": scanner_price,
            "gross_eth": self.scanner.to_eth(start, gross),
            "gas_units_est": plan.gas_units, "gas_price_gwei": plan.gas_price / 1e9,
            "gas_cost_eth": self.scanner.to_eth(start, gas_cost) if gas_cost else 0.0,
            "net_eth": self.scanner.to_eth(start, net),
            "sim": None, "quote": None, "execution": None,
            "historical": False, "source": "fresh_local_fork" if passed else "live_scanner",
            "layers": ["original_scanner", "opportunity_finder", "mainnet_fork", "layer2"],
            "detection_engines": list(dict.fromkeys(plan.notes)),
            "last_validated_at": now if passed else None,
            "revalidation": {"status": "passed", "checked_at": now, "checked_block": block} if passed else None,
        }
        if extra:
            candidate.update(extra)
        candidate.update(corrected_economic_values(candidate))
        self.db.candidates.insert_one(storage_safe(candidate))
        if stage == "FORK":
            self.db.fork_activity.insert_one({
                "_id": uuid.uuid4().hex, "candidate_id": candidate["_id"], "route_key": plan.route_key,
                "checked_at": now, "passed": passed,
            })
