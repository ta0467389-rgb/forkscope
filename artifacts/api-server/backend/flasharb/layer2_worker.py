"""Independent Layer 2 discovery and fork-validation loop.

This worker reuses the existing route scanner and fork evaluator without
starting or changing the main scanner's own continuous worker.
"""
from __future__ import annotations

import logging
import math
import os
import threading
import time
from dataclasses import replace
from typing import Any

from .app.route_fairness import depth_balanced
from .app.rpc import redact_rpc_urls
from .worker import LiveScannerWorker

log = logging.getLogger(__name__)
LAYER2_WORKER_STATE_KEY = "layer2_live_worker_state"


class Layer2LiveWorker:
    def __init__(self) -> None:
        self.engine = LiveScannerWorker()
        self.db = self.engine.db
        self.stop_event = threading.Event()
        self.last_head = 0

    def _save_state(self, **patch: Any) -> None:
        self.db.kv.update_one(
            {"_id": LAYER2_WORKER_STATE_KEY},
            {"$set": {**patch, "updated_at": time.time()}},
            upsert=True,
        )

    def stop(self) -> None:
        self.stop_event.set()
        self.engine.fork.stop()
        self.engine.rpc.close()

    def run(self) -> None:
        self._save_state(running=True, started_at=time.time(), last_error=None)
        while not self.stop_event.is_set():
            try:
                block = self.engine.rpc.block_number()
                self._save_state(running=True, head=block, last_error=None)
                if block > self.last_head:
                    self.engine.chain_id = self.engine.rpc.chain_id()
                    self._scan(block)
                    self.last_head = block
                self._save_state(running=True, head=block, last_error=None)
            except Exception as exc:  # noqa: BLE001
                message = redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:300]
                self._save_state(running=True, scanning=False, last_error=message)
                log.exception("Layer 2 discovery tick failed")
            self.stop_event.wait(1.0)
        self._save_state(running=False, stopped_at=time.time())

    def _scan(self, block: int) -> None:
        started = time.time()
        self._save_state(running=True, scanning=True, scan_block=block, scan_started_at=started, last_error=None)
        cfg = self.engine._config()
        if cfg.killed or cfg.halted:
            self._save_state(
                running=True,
                scanning=False,
                paused=True,
                pause_reason="killed" if cfg.killed else cfg.halt_reason,
                last_scan_block=block,
                last_scan_at=time.time(),
            )
            return

        scanner = self.engine.scanner
        scanner.prepare(cfg, block)
        symbols = list(cfg.start_tokens)
        batch_size = max(1, int(os.environ.get("SCAN_START_TOKEN_BATCH", "4")))
        batch_count = max(1, math.ceil(len(symbols) / batch_size))
        batch_index = block % batch_count
        batch = symbols[batch_index * batch_size:(batch_index + 1) * batch_size]
        if not batch:
            batch = ["WETH"]

        result = scanner.scan(replace(cfg, start_tokens=batch), block)
        plans_by_key = {plan.route_key: plan for plan in result.plans}
        for plan in self.engine._algorithmic_plans(cfg, batch):
            if plan.route_key in plans_by_key:
                plans_by_key[plan.route_key].notes.extend(
                    note for note in plan.notes if note not in plans_by_key[plan.route_key].notes
                )
            elif (scanner.to_eth(plan.start, plan.net_raw) or 0) >= cfg.min_profit_eth:
                plans_by_key[plan.route_key] = plan
        plans = list(plans_by_key.values())
        self.engine.layer2.observe_scan(plans, block, scanner)

        configured_budget = min(
            max(0, int(cfg.max_sims_per_block)),
            max(0, int(cfg.max_fork_checks_per_block)),
        )
        budget = min(configured_budget, max(0, int(os.environ.get("LAYER2_FORK_CHECKS_PER_BLOCK", "2"))))
        selected = depth_balanced(
            plans,
            lambda plan: plan.legs or plan.route.n_legs,
            budget if cfg.auto_fork_check else 0,
            sort_key=lambda plan: -(scanner.to_eth(plan.start, plan.net_raw) or 0.0),
            start_offset=block,
        )
        for plan in selected:
            try:
                self.engine._evaluate(plan, cfg, block)
            except Exception as exc:  # noqa: BLE001
                self.engine._record(
                    plan,
                    block,
                    status="fork_failed",
                    stage="FORK",
                    rejected_stage="FORK",
                    reason="FORK_ERROR",
                    reason_class="infra",
                    detail=redact_rpc_urls(f"{type(exc).__name__}: {exc}")[:240],
                )

        log.info("Layer 2 scan block %s: %d plans discovered, %d fork checks selected", block, len(plans), len(selected))
        self._save_state(
            running=True,
            scanning=False,
            paused=False,
            last_scan_block=block,
            last_scan_at=time.time(),
            last_scan_ms=int((time.time() - started) * 1000),
            plans_seen=len(plans),
            fork_checks=len(selected),
            start_token_batch=batch,
            start_token_batch_index=batch_index + 1,
            start_token_batch_count=batch_count,
            last_error=None,
        )
