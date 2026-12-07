import asyncio
import hashlib
import hmac
import logging
import os
import time
from typing import Any

from flasharb.app import codec
from flasharb.app.chain import DEX_BY_KEY, registry
from flasharb.app.flashloan import LENDERS, LenderBook
from flasharb.app.rpc import redact_rpc_urls
from flasharb.app.settings import settings

from . import views as v
from .client import TelegramClient, TelegramError
from .signer import Signer

log = logging.getLogger(__name__)
PER_PAGE = 5
LIQ_TOKENS = ["WETH", "USDC", "USDT", "DAI", "WBTC", "wstETH"]


class TelegramBot:
    def __init__(self, service: Any, db: Any) -> None:
        self.service = service
        self.db = db
        self.token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
        self.client: TelegramClient | None = None
        self.secret = hashlib.sha256(self.token.encode()).hexdigest()[:48] if self.token else ""
        self._cache: dict[str, tuple[float, Any]] = {}
        self._pending: dict[str, dict] = {}
        self._fork_calls: dict[int, float] = {}
        self._tasks: set[asyncio.Task] = set()
        self.username: str | None = None

    @property
    def enabled(self) -> bool:
        return bool(self.token)

    def spawn(self, coroutine: Any) -> None:
        task = asyncio.create_task(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    # ---------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        if not self.enabled:
            log.warning("TELEGRAM_BOT_TOKEN not set; Telegram bot disabled")
            return
        self.client = TelegramClient(self.token)
        try:
            me = await self.client.call("getMe")
            self.username = me.get("username")
            await self.client.call("setMyCommands", commands=[{"command": c, "description": d} for c, d in v.COMMANDS])
            await self.client.call("setMyDescription", description="⚡ Institutional-grade Ethereum flash-loan arbitrage terminal. Live scanner, mainnet-fork validation, flash-loan liquidity and instant alerts.")
            await self.client.call("setMyShortDescription", short_description="⚡ Fork-validated Ethereum flash arbitrage · live feed & alerts")
            base = await self.base_url()
            if base:
                await self.ensure_webhook(base, force=False)
        except Exception as exc:
            log.error("telegram startup failed: %s", exc)
        self.spawn(self.alert_loop())

    async def stop(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        if self.client:
            await self.client.close()

    async def base_url(self) -> str | None:
        saved = await self.db.kv.find_one({"_id": "tg_public_base"})
        return (saved or {}).get("url") or os.environ.get("TELEGRAM_WEBHOOK_BASE", "").rstrip("/") or None

    async def ensure_webhook(self, base: str, force: bool) -> dict:
        target = f"{base}/api/telegram/webhook"
        info = await self.client.call("getWebhookInfo")
        current = info.get("url") or ""
        if force or not current or current == target:
            await self.client.call("setWebhook", url=target, secret_token=self.secret,
                                   allowed_updates=["message", "callback_query"], drop_pending_updates=False)
            await self.client.call("setChatMenuButton", menu_button={"type": "web_app", "text": "🖥 Terminal", "web_app": {"url": f"{base}/tg"}})
            await self.db.kv.update_one({"_id": "tg_public_base"}, {"$set": {"url": base}}, upsert=True)
            async for user in self.db.tg_users.find({}, {"_id": 1}):
                try:
                    await self.client.call("setChatMenuButton", chat_id=user["_id"], menu_button={"type": "web_app", "text": "🖥 Terminal", "web_app": {"url": f"{base}/tg"}})
                except TelegramError:
                    pass
            return {"webhook": target, "set": True}
        return {"webhook": current, "set": False}

    def verify(self, header: str | None) -> bool:
        return bool(self.secret) and hmac.compare_digest(header or "", self.secret)

    # ---------------------------------------------------------------- data
    async def cached(self, key: str, ttl: float, loader: Any) -> Any:
        hit = self._cache.get(key)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
        value = await loader()
        self._cache[key] = (time.time(), value)
        return value

    async def snapshot(self) -> dict:
        async def load() -> dict:
            status = await self.service.status()
            fork = await self.service.fork_validation()
            return {**status, "fork": fork}
        return await self.cached("snapshot", 8, load)

    async def liquidity(self) -> tuple[list[dict], int | None]:
        async def load() -> tuple[list[dict], int | None]:
            rpc = self.service.rpc
            block = await asyncio.to_thread(rpc.block_number)
            tokens = [t for t in (registry.get(s) for s in LIQ_TOKENS) if t]
            book = LenderBook(rpc)
            await asyncio.to_thread(book.refresh, tokens, block)
            aave = await asyncio.to_thread(self._aave_liquidity, rpc, tokens, block)
            rows = [{
                "symbol": t.symbol,
                "balancer": book.capacity(LENDERS[0], t) / 10 ** t.decimals,
                "aave": aave.get(t.key, 0) / 10 ** t.decimals,
            } for t in tokens]
            return rows, block
        try:
            return await self.cached("liquidity", 45, load)
        except Exception as exc:
            log.warning("liquidity snapshot failed: %s", redact_rpc_urls(str(exc)))
            return [], None

    @staticmethod
    def _aave_liquidity(rpc: Any, tokens: list, block: int) -> dict[str, int]:
        """Aave V3 available liquidity = underlying.balanceOf(aToken), aToken from getReserveData word 8."""
        pool = LENDERS[1].address
        res = rpc.batch([("eth_call", [{"to": pool, "data": codec.aave_reserve_data(pool, t.address)}, hex(block)]) for t in tokens])
        pairs = []
        for t, raw in zip(tokens, res):
            if isinstance(raw, str) and len(raw) >= 2 + 64 * 9:
                pairs.append((t, "0x" + raw[2 + 64 * 8 + 24: 2 + 64 * 9]))
        if not pairs:
            return {}
        bal = rpc.batch([("eth_call", [{"to": t.address, "data": codec.balance_of(t.address, at)}, hex(block)]) for t, at in pairs])
        return {t.key: int(b, 16) for (t, _), b in zip(pairs, bal) if isinstance(b, str) and b not in ("0x", "")}

    def dexes(self) -> list[dict]:
        return [{"key": d.key, "name": d.name, "kind": d.kind} for d in DEX_BY_KEY.values()]

    async def feed_items(self, view: str, page: int) -> tuple[list[dict], int]:
        query: dict[str, Any] = {"fork.passed": True, "fork.status": "landed"}
        if view == "live":
            query.update({"status": "fork_validated", "historical": {"$ne": True}})
            sort = "last_validated_at"
        else:
            query["historical"] = True
            sort = "fork.net_profit_eth"
        total = await self.db.candidates.count_documents(query)
        cursor = self.db.candidates.find(query, {"_id": 1}).sort(sort, -1).skip(page * PER_PAGE).limit(PER_PAGE)
        ids = [doc["_id"] async for doc in cursor]
        items = [await self.service.candidate(i) for i in ids]
        return [i for i in items if i], total

    async def user(self, chat: dict, sender: dict | None = None) -> dict:
        doc = await self.db.tg_users.find_one({"_id": chat["id"]})
        if not doc:
            doc = {"_id": chat["id"], "alerts": True, "first_name": (sender or chat).get("first_name"),
                   "username": (sender or chat).get("username"), "joined_at": time.time()}
            await self.db.tg_users.insert_one(doc)
        return doc

    async def is_owner(self, user_id: int) -> bool:
        return bool(await self.db.tg_owners.find_one({"_id": user_id}))

    # ---------------------------------------------------------------- dispatch
    async def handle(self, update: dict) -> None:
        try:
            if "callback_query" in update:
                await self.on_callback(update["callback_query"])
            elif "message" in update:
                await self.on_message(update["message"])
        except Exception as exc:
            log.exception("telegram update failed: %s", exc)

    async def on_message(self, message: dict) -> None:
        chat = message["chat"]
        sender = message.get("from") or {}
        text = (message.get("text") or "").strip()
        user = await self.user(chat, sender)
        command = text.split()[0].split("@")[0] if text.startswith("/") else ""
        if command == "/lock":
            await self.db.tg_owners.delete_one({"_id": sender.get("id")})
            await self.client.send(chat["id"], "🔒 <b>Operator access removed</b> for this account.", v.kb([v.btn("🏠 Menu", "nav:home")]))
            return
        if command == "/unlock":
            await self.unlock(message, text)
            return
        if command == "/start":
            await self.boot(chat["id"], user, sender)
            return
        route = v.COMMAND_ROUTES.get(command) or v.KEY_ROUTES.get(text)
        if not route:
            route = "nav:home"
        if route == "scan:start":
            note = await self.start_scanner(await self.is_owner(sender.get("id", chat["id"])))
            body, markup = await self.render("nav:net", chat["id"], sender.get("id", chat["id"]))
            await self.client.send(chat["id"], f"{note}\n\n{body}", markup)
            return
        await self.client.call("sendChatAction", chat_id=chat["id"], action="typing")
        body, markup = await self.render(route, chat["id"], sender.get("id", chat["id"]))
        await self.client.send(chat["id"], body, markup)

    async def boot(self, chat_id: int, user: dict, sender: dict) -> None:
        base = await self.base_url()
        if base:
            try:
                await self.client.call("setChatMenuButton", chat_id=chat_id, menu_button={"type": "web_app", "text": "🖥 Terminal", "web_app": {"url": f"{base}/tg"}})
            except TelegramError:
                pass
        name = v.e(sender.get("first_name") or "trader")
        await self.client.send(chat_id, f"👋 Welcome aboard, <b>{name}</b>.\nYour keyboard now has the full terminal menu ⌨️", v.reply_keyboard(f"{base}/tg" if base else None))
        frames = v.boot_frames()
        sent = await self.client.send(chat_id, frames[0])
        for frame in frames[1:]:
            await asyncio.sleep(0.6)
            await self.client.edit(chat_id, sent["message_id"], frame)
        body, markup = await self.render("nav:home", chat_id, sender.get("id", chat_id))
        await asyncio.sleep(0.4)
        await self.client.edit(chat_id, sent["message_id"], body, markup)

    async def unlock(self, message: dict, text: str) -> None:
        chat_id = message["chat"]["id"]
        parts = text.split(maxsplit=1)
        token = parts[1].strip() if len(parts) > 1 else ""
        try:
            await self.client.call("deleteMessage", chat_id=chat_id, message_id=message["message_id"])
        except TelegramError:
            pass
        if token and any(hmac.compare_digest(token, t) for t in settings.operator_tokens):
            await self.db.tg_owners.update_one({"_id": message["from"]["id"]}, {"$set": {"unlocked_at": time.time()}}, upsert=True)
            await self.client.send(chat_id, "👑 <b>Operator access granted.</b>\nExecution, guardrails and fork batches are now unlocked.", v.kb([v.btn("⚙️ Guardrails", "nav:set"), v.btn("🏠 Menu", "nav:home")]))
        else:
            await self.client.send(chat_id, "🔒 <b>Invalid operator token.</b> Your message was deleted for safety.")

    async def on_callback(self, query: dict) -> None:
        data = query.get("data") or ""
        message = query.get("message") or {}
        chat_id = message.get("chat", {}).get("id")
        user_id = query["from"]["id"]
        await self.user(message.get("chat") or {"id": user_id}, query["from"])
        if data == "scan:start":
            toast = await self.start_scanner(await self.is_owner(user_id))
            await self.client.answer(query["id"], toast)
            await self.refresh_view("nav:home", chat_id, message["message_id"], user_id)
            return
        if data.startswith(("fork:", "exec:", "conf:", "allow:", "set:", "alerts:")):
            toast = await self.action(data, chat_id, user_id, message)
            await self.client.answer(query["id"], toast, alert=bool(toast and len(toast) > 60))
            return
        await self.client.answer(query["id"])
        body, markup = await self.render(data, chat_id, user_id)
        await self.client.edit(chat_id, message["message_id"], body, markup)

    async def render(self, route: str, chat_id: int, user_id: int) -> tuple[str, dict]:
        owner = await self.is_owner(user_id)
        user = await self.db.tg_users.find_one({"_id": chat_id}) or {"alerts": True}
        kind, _, rest = route.partition(":")
        try:
            if kind == "feed":
                view, _, page = rest.partition(":")
                items, total = await self.feed_items(view, int(page or 0))
                base = await self.base_url()
                return v.feed(view, items, int(page or 0), total, PER_PAGE, f"{base}/tg" if base else None)
            if kind == "opp":
                c = await self.service.candidate(rest)
                if not c:
                    return v.header("🔍 NOT FOUND") + "This opportunity no longer exists.", v.kb([v.btn("⚡ Live Feed", "feed:live:0")])
                snap = await self.snapshot()
                base = await self.base_url()
                return v.opportunity(c, (snap.get("engine") or {}).get("head_a"), owner, Signer.configured(), f"{base}/tg" if base else None)
            snap = await self.snapshot()
            if rest == "home":
                base = await self.base_url()
                return v.home(snap, user, owner, f"{base}/tg" if base else None)
            if rest == "fork":
                return v.fork_lab(snap["fork"], self.service.fork.status(), owner)
            if rest == "net":
                return v.network(snap, len(settings.rpc_urls))
            if rest == "liq":
                rows, block = await self.liquidity()
                return v.liquidity(rows, block)
            if rest == "dex":
                return v.dex_routes(self.dexes(), len(registry.all()), snap.get("config") or {})
            if rest == "pnl":
                return v.pnl(await self.service.trades(20))
            if rest == "alerts":
                return v.alerts(user)
            if rest == "set":
                running = bool(((snap.get("engine") or {}).get("scanner") or {}).get("running"))
                return v.settings_view(snap.get("config") or {}, owner, running, Signer.address())
            if rest == "help":
                return v.help_view()
        except Exception as exc:
            log.exception("render failed")
            return v.header("⚠️ TEMPORARY ISSUE") + f"<code>{v.e(redact_rpc_urls(str(exc))[:200])}</code>", v.kb([v.btn("🔄 Retry", route), v.btn("🏠 Menu", "nav:home")])
        return v.home(snap, user, owner, None)

    # ---------------------------------------------------------------- actions
    async def action(self, data: str, chat_id: int, user_id: int, message: dict) -> str | None:
        kind, _, rest = data.partition(":")
        mid = message.get("message_id")
        if kind == "alerts":
            doc = await self.db.tg_users.find_one({"_id": chat_id}) or {}
            on = not doc.get("alerts", True)
            await self.db.tg_users.update_one({"_id": chat_id}, {"$set": {"alerts": on}}, upsert=True)
            body, markup = v.alerts({"alerts": on})
            await self.client.edit(chat_id, mid, body, markup)
            return "🔔 Alerts ON" if on else "🔕 Alerts OFF"
        if kind == "fork":
            last = self._fork_calls.get(user_id, 0)
            if time.time() - last < 30 and not await self.is_owner(user_id):
                return "⏳ One fork re-validation per 30s — try again shortly"
            self._fork_calls[user_id] = time.time()
            try:
                job = await self.service.queue_candidate(rest)
            except ValueError as exc:
                return f"⏳ {exc}"
            self.spawn(self.watch_job(chat_id, mid, job["id"], rest, user_id))
            return "🧪 Fork re-validation queued"
        if not await self.is_owner(user_id):
            return "🔒 Operator only — use /unlock <token> first"
        try:
            if kind == "set":
                return await self.setting(rest, chat_id, mid, user_id)
            if kind == "exec":
                return await self.preflight(rest, chat_id, mid, user_id)
            if kind == "allow":
                return await self.send_pending(f"{user_id}:allow:{rest}", chat_id, mid, rest)
            if kind == "conf":
                return await self.send_pending(f"{user_id}:trade:{rest}", chat_id, mid, rest)
        except (ValueError, PermissionError, RuntimeError) as exc:
            return f"⚠️ {redact_rpc_urls(str(exc))[:180]}"
        return None

    async def refresh_view(self, route: str, chat_id: int, mid: int, user_id: int) -> None:
        self._cache.pop("snapshot", None)
        body, markup = await self.render(route, chat_id, user_id)
        await self.client.edit(chat_id, mid, body, markup)

    async def setting(self, rest: str, chat_id: int, mid: int, owner_id: int) -> str | None:
        if rest.startswith("mode:"):
            await self.service.set_mode(rest.split(":")[1], None)
            await self.refresh_view("nav:set", chat_id, mid, owner_id)
            return f"🎛 Mode → {rest.split(':')[1].upper()}"
        if rest == "live":
            text = v.header("🔴 ENABLE LIVE MAINNET MODE", "Real funds · real gas") + "LIVE mode lets operators send fork-validated routes to Ethereum mainnet after a fresh preflight.\n\n⚠️ <b>A reverted transaction still costs gas.</b> Confirm only if you understand the risk."
            await self.client.edit(chat_id, mid, text, v.kb([v.btn("✅ Yes, go LIVE", "set:liveok"), v.btn("✖️ Cancel", "nav:set")]))
            return None
        if rest == "liveok":
            await self.service.set_mode("live", "LIVE")
            await self.refresh_view("nav:set", chat_id, mid, owner_id)
            return "🔴 LIVE mode enabled"
        if rest.startswith("tier:"):
            await self.service.update_config({"min_profit_eth": float(rest.split(":")[1])})
            await self.refresh_view("nav:set", chat_id, mid, owner_id)
            return f"💎 Min net profit → {rest.split(':')[1]} ETH"
        if rest == "scanner":
            snap = await self.snapshot()
            running = bool(((snap.get("engine") or {}).get("scanner") or {}).get("running"))
            await (self.service.stop_worker() if running else self.service.start_worker())
            await self.db.kv.update_one({"_id": "scanner_manual_stop"}, {"$set": {"value": running}}, upsert=True)
            await asyncio.sleep(1)
            await self.refresh_view("nav:set", chat_id, mid, owner_id)
            return "⏹ Scanner stopped" if running else "▶️ Scanner started"
        if rest == "kill":
            await self.service.kill()
            await self.refresh_view("nav:set", chat_id, mid, owner_id)
            return "🛑 Kill switch engaged"
        if rest == "resume":
            await self.service.resume()
            await self.refresh_view("nav:set", chat_id, mid, owner_id)
            return "▶️ Guardrail halt released"
        if rest == "forkrun":
            await self.service.queue_batch("validation")
            return "🧪 Fork batch started"
        if rest == "forkpause":
            await self.service.pause()
            return "⏸ Pause requested"
        if rest == "deploy":
            return await self.prepare_deploy(chat_id, mid, owner_id)
        if rest == "deployok":
            return await self.send_pending(f"{owner_id}:deploy:executor", chat_id, mid, "")
        return None

    def require_signer(self) -> str:
        address = Signer.address()
        if not address:
            raise ValueError("Signer not configured. Add EXECUTOR_PRIVATE_KEY in the app secrets to execute from Telegram.")
        return address

    async def prepare_deploy(self, chat_id: int, mid: int, user_id: int) -> str | None:
        account = self.require_signer()
        data = self.service.deployment_data(account)
        tx = {"from": account, "data": data["transaction_data"], "value": "0x0"}
        gas = await Signer(self.service.rpc).estimate(tx)
        self._pending[f"{user_id}:deploy:executor"] = {"tx": {**tx, "gas": int(gas * 1.2)}, "at": time.time()}
        text = v.header("🏗 DEPLOY EXECUTOR CONTRACT", "AtomicFlashExecutor · Ethereum mainnet") + f"👑 Owner <code>{v.e(account)}</code>\n⛽ Gas estimate <code>{v.num(gas)}</code> units\n\nThe contract address is saved to Guardrails automatically once mined."
        await self.client.edit(chat_id, mid, text, v.kb([v.btn("✅ Deploy now", "set:deployok"), v.btn("✖️ Cancel", "nav:set")]))
        return None

    async def preflight(self, candidate_id: str, chat_id: int, mid: int, user_id: int) -> str | None:
        account = self.require_signer()
        await self.client.edit(chat_id, mid, v.header("🛫 RUNNING MAINNET PREFLIGHT") + "<code>▰▰▰▱▱▱▱▱▱▱</code>\nChecking fork freshness, executor, allowlist, gas and live simulation…")
        try:
            pre = await self.service.wallet_preflight(candidate_id, account)
        except ValueError as exc:
            await self.client.edit(chat_id, mid, v.header("⛔ PREFLIGHT BLOCKED") + f"{v.e(redact_rpc_urls(str(exc))[:300])}", v.kb([v.btn("🔄 Re-validate on fork", f"fork:{candidate_id}"), v.btn("⬅️ Back", f"opp:{candidate_id}")]))
            return None
        if not pre.get("ready"):
            tx = pre.get("allowlist_transaction")
            if tx:
                gas = await Signer(self.service.rpc).estimate(tx)
                self._pending[f"{user_id}:allow:{candidate_id}"] = {"tx": {**tx, "gas": int(gas * 1.3)}, "at": time.time()}
            text = v.header("🔐 TOKEN PERMISSION NEEDED") + f"{v.e(pre.get('reason'))}\n\nMissing: <code>{v.e(', '.join(pre.get('missing_tokens') or []))}</code>"
            await self.client.edit(chat_id, mid, text, v.kb([v.btn("✅ Approve token on executor", f"allow:{candidate_id}")] if tx else [], [v.btn("⬅️ Back", f"opp:{candidate_id}")]))
            return None
        tx = pre["transaction"]
        self._pending[f"{user_id}:trade:{candidate_id}"] = {"tx": {**tx, "gas": int(int(tx["gas_estimate"]) * 1.25)}, "at": time.time()}
        candidate = await self.service.candidate(candidate_id)
        body, markup = v.confirm_execute(candidate, pre)
        await self.client.edit(chat_id, mid, body, markup)
        return "✅ Preflight passed"

    async def send_pending(self, key: str, chat_id: int, mid: int, candidate_id: str) -> str | None:
        pending = self._pending.pop(key, None)
        if not pending or time.time() - pending["at"] > 90:
            raise ValueError("This approval expired. Run preflight again.")
        cfg = await self.service.config()
        signer = Signer(self.service.rpc)
        tx_hash = await signer.send(pending["tx"], float(cfg.get("priority_tip_gwei") or 0.5))
        await self.client.edit(chat_id, mid, v.header("📡 TRANSACTION BROADCAST") + f"⏳ Waiting for inclusion…\n<code>{v.e(tx_hash)}</code>\n🔗 <a href=\"https://etherscan.io/tx/{tx_hash}\">View on Etherscan</a>")
        self.spawn(self.watch_tx(key, tx_hash, chat_id, mid, candidate_id))
        return "📡 Sent to mainnet"

    async def watch_tx(self, key: str, tx_hash: str, chat_id: int, mid: int, candidate_id: str) -> None:
        signer = Signer(self.service.rpc)
        receipt = await signer.receipt(tx_hash)
        ok = bool(receipt) and str(receipt.get("status")).lower() == "0x1"
        extra = ""
        if ok and key.endswith(":deploy:executor"):
            address = receipt.get("contractAddress")
            await self.service.update_config({"executor_address": address})
            extra = f"\n🏗 Executor saved: <code>{v.e(address)}</code>"
        if ":trade:" in key:
            try:
                await self.service.record_trade(candidate_id, Signer.address(), tx_hash)
            except ValueError:
                pass
        status = "✅ <b>LANDED</b>" if ok else "❌ <b>REVERTED</b>" if receipt else "⌛ <b>NOT MINED YET</b>"
        back = f"opp:{candidate_id}" if candidate_id else "nav:set"
        await self.client.edit(chat_id, mid, v.header("🧾 TRANSACTION RESULT") + f"{status}{extra}\n<code>{v.e(tx_hash)}</code>\n🔗 <a href=\"https://etherscan.io/tx/{tx_hash}\">Etherscan</a>", v.kb([v.btn("⬅️ Back", back), v.btn("📈 PnL", "nav:pnl")]))

    async def watch_job(self, chat_id: int, mid: int, job_id: str, candidate_id: str, user_id: int) -> None:
        frames = ["🛰 Snapshotting latest block", "🔥 Spinning Anvil mainnet fork", "⚡ Borrowing flash loan & swapping", "🧮 Settling profit & gas"]
        tick = 0
        while True:
            job = await self.service.job(job_id) or {}
            if job.get("status") in {"completed", "failed"}:
                break
            step = frames[tick % len(frames)]
            await self.client.edit(chat_id, mid, v.header("🧪 FORK RE-VALIDATION", "Executing the full trade on a latest-block fork") + f"<code>{v.bar(((tick % 10) + 1) / 10, 12)}</code>\n{step}…")
            tick += 1
            await asyncio.sleep(2.5)
            if tick > 120:
                break
        candidate = (job.get("candidate") or {}) if job else {}
        snap = await self.snapshot()
        if job.get("status") == "failed" or not candidate:
            await self.client.edit(chat_id, mid, v.header("⚠️ FORK CHECK FAILED") + f"<code>{v.e(job.get('error') or 'timeout')}</code>", v.kb([v.btn("🔄 Retry", f"fork:{candidate_id}"), v.btn("⬅️ Back", f"opp:{candidate_id}")]))
            return
        banner = "🎉 <b>Route re-landed on a fresh fork!</b>\n\n" if job.get("ready") else "🚫 <b>Route did not pass on the latest fork.</b>\n\n"
        owner = await self.is_owner(user_id)
        base = await self.base_url()
        body, markup = v.opportunity(candidate, (snap.get("engine") or {}).get("head_a"), owner, Signer.configured(), f"{base}/tg" if base else None)
        await self.client.edit(chat_id, mid, banner + body, markup)

    # ---------------------------------------------------------------- alerts
    async def alert_loop(self) -> None:
        state = await self.db.kv.find_one({"_id": "tg_alert_cursor"})
        cursor = float((state or {}).get("ts") or time.time())
        while True:
            try:
                query = {"status": "fork_validated", "fork.passed": True, "fork.status": "landed",
                         "historical": {"$ne": True}, "last_validated_at": {"$gt": cursor}}
                fresh = await self.db.candidates.find(query).sort("last_validated_at", 1).limit(10).to_list(10)
                for doc in fresh:
                    cursor = max(cursor, float(doc.get("last_validated_at") or cursor))
                    candidate = await self.service.candidate(doc["_id"])
                    await self.broadcast(candidate)
                if fresh:
                    await self.db.kv.update_one({"_id": "tg_alert_cursor"}, {"$set": {"ts": cursor}}, upsert=True)
            except Exception as exc:
                log.warning("alert loop error: %s", redact_rpc_urls(str(exc)))
            await self.watchdog()
            if int(time.time()) // 12 % 5 == 0:
                await self.guard_webhook()
            await asyncio.sleep(12)

    async def guard_webhook(self) -> None:
        """Reclaims the webhook if another (non-Emergent) server has taken this bot token."""
        try:
            base = await self.base_url()
            info = await self.client.call("getWebhookInfo")
            current = info.get("url") or ""
            ours = any(host in current for host in (".emergentagent.com", ".emergent.host", ".emergent.sh"))
            if base and (not current or not ours):
                log.warning("webhook was pointing to %s; reclaiming", current or "nothing")
                await self.ensure_webhook(base, force=True)
        except Exception as exc:
            log.warning("webhook guard failed: %s", exc)

    async def start_scanner(self, override: bool = True) -> str:
        manual = await self.db.kv.find_one({"_id": "scanner_manual_stop"})
        if (manual or {}).get("value") and not override:
            return "⏸ Scanner was stopped by an operator"
        await self.db.kv.update_one({"_id": "scanner_manual_stop"}, {"$set": {"value": False}}, upsert=True)
        self._cache.pop("snapshot", None)
        try:
            result = await self.service.start_worker()
        except ValueError as exc:
            return f"⚠️ {exc}"
        return "🟢 Scanner already running — sweeping every new block" if result.get("already_running") else "▶️ Scanner started — sweeping 2–6 leg routes every block"

    async def watchdog(self) -> None:
        """Keeps the scanner running: auto-starts it and restarts it after an 8-minute stall."""
        if getattr(self.service, "_worker", None) is None:
            manual = await self.db.kv.find_one({"_id": "scanner_manual_stop"})
            if not (manual or {}).get("value"):
                await self.start_scanner()
            return
        state = await self.db.kv.find_one({"_id": "live_scanner_state"}) or {}
        last = float(state.get("last_scan_at") or 0)
        started = float(state.get("started_at") or 0)
        if time.time() - max(last, started) < 480:
            return
        cfg = await self.service.config()
        if cfg.get("killed"):
            return
        log.warning("scanner stalled; restarting worker")
        try:
            await asyncio.wait_for(self.service.stop_worker(), 20)
        except (asyncio.TimeoutError, Exception) as exc:
            log.warning("worker stop issue: %s", exc)
            self.service._worker = None
        await self.service.start_worker()

    async def broadcast(self, candidate: dict) -> int:
        text = v.alert_card(candidate)
        base = await self.base_url()
        rows = [[v.btn("🔍 Open dossier", f"opp:{candidate['id']}"), v.btn("🔄 Re-validate", f"fork:{candidate['id']}")]]
        if base:
            rows.insert(0, [{"text": "🚀 Execute Live (Mainnet)", "web_app": {"url": f"{base}/tg?opp={candidate['id']}"}}])
        markup = v.kb(*rows)
        sent = 0
        async for user in self.db.tg_users.find({"alerts": {"$ne": False}}):
            try:
                await self.client.send(user["_id"], text, markup)
                sent += 1
            except TelegramError as exc:
                if "blocked" in str(exc) or "deactivated" in str(exc) or "chat not found" in str(exc):
                    await self.db.tg_users.update_one({"_id": user["_id"]}, {"$set": {"alerts": False}})
            await asyncio.sleep(0.05)
        return sent

    # ---------------------------------------------------------------- mini app
    @staticmethod
    def card(c: dict) -> dict:
        f = v.figures(c)
        lender, _ = v.lender_of(c)
        fork = c.get("fork") or {}
        return {
            "id": c.get("id"), "route": c.get("route"), "legs": c.get("legs"), "historical": bool(c.get("historical")),
            "dexes": [p.get("dex") for p in c.get("pools") or []], "lender": lender, "start_token": c.get("start_token"),
            "loan_eth": f["loan"], "gross_eth": f["gross"], "flash_fee_eth": f["flash_fee"], "gas_eth": f["gas"], "net_eth": f["net"], "scanner_net_eth": f["scanner_net"],
            "gas_units": c.get("gas_units_est"), "fork_block": fork.get("block") or c.get("block"), "fork_status": fork.get("status"),
            "fork_passed": bool(fork.get("passed")), "validated_at": c.get("last_validated_at") or c.get("created_at"),
        }

    async def dashboard(self) -> dict:
        snap = await self.snapshot()
        live, live_total = await self.feed_items("live", 0)
        hist, hist_total = await self.feed_items("hist", 0)
        rows, block = await self.liquidity()
        eng = snap.get("engine") or {}

        card = self.card
        fv = snap.get("fork") or {}
        return {
            "bot_username": self.username,
            "walletconnect_project_id": os.environ.get("WALLETCONNECT_PROJECT_ID", "").strip() or None,
            "network": {
                "chain_id": eng.get("chain_id"), "head": eng.get("head_a"), "gas_gwei": eng.get("gas_price_gwei"),
                "lag": eng.get("lag"), "paused": eng.get("paused"), "pause_reason": eng.get("pause_reason"),
                "websocket": bool((eng.get("websocket") or {}).get("connected")), "rpc_providers": len(settings.rpc_urls),
                "scanner_running": bool((eng.get("scanner") or {}).get("running")), "pools": eng.get("pools"),
                "active_pools": eng.get("active_pools"), "last_scan_ms": eng.get("last_block_ms"),
            },
            "fork": {k: fv.get(k) for k in ("fork_available", "running", "total", "validated", "fresh_validated", "historical_validated", "failed", "stale", "rolling_validated", "rolling_target", "rolling_checks", "profit_tiers", "latest_evidence", "disclaimer")},
            "liquidity": {"block": block, "rows": rows},
            "dexes": self.dexes(), "tokens": len(registry.all()),
            "config": {k: (snap.get("config") or {}).get(k) for k in ("mode", "killed", "min_profit_eth", "min_trade_eth", "max_trade_weth", "max_gas_gwei", "leg_counts")},
            "live": {"total": live_total, "items": [card(c) for c in live]},
            "archive": {"total": hist_total, "items": [card(c) for c in hist]},
            "generated_at": time.time(),
        }
