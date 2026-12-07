import html
import time
from typing import Any

LINE = "━━━━━━━━━━━━━━━━━━━━"
PRICING_WARN = "✅ <i>ETH values corrected: the scanner reads token prices inverted, so figures here are re-valued at the true price. Routes are still listed by the scanner's own pricing.</i>"
THIN = "┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄"
LENDERS = {0: ("Balancer V2", 0.0), 1: ("Aave V3", 5.0)}
DEX_ICON = {"v2": "🦄", "v3": "🌀", "balancer": "⚖️", "curve": "🌊", "v4": "💠"}
SPARK = "▁▂▃▄▅▆▇█"

def reply_keyboard(webapp: str | None) -> dict:
    keyboard = [row[:] for row in REPLY_KEYBOARD["keyboard"]]
    if webapp:
        keyboard.insert(0, [{"text": "🚀 Execute Live (Mainnet)", "web_app": {"url": f"{webapp}?exec=1"}}])
    return {**REPLY_KEYBOARD, "keyboard": keyboard}


REPLY_KEYBOARD = {
    "keyboard": [
        [{"text": "⚡ Live Feed"}, {"text": "🧪 Fork Lab"}],
        [{"text": "🌐 Network"}, {"text": "💧 Liquidity"}],
        [{"text": "🔀 DEX Routes"}, {"text": "📜 Proof Archive"}],
        [{"text": "▶️ Start Scanner"}, {"text": "🔔 Alerts"}, {"text": "🏠 Menu"}],
    ],
    "resize_keyboard": True, "is_persistent": True,
    "input_field_placeholder": "⚡ Pick a screen or type /help",
}
KEY_ROUTES = {
    "⚡ Live Feed": "feed:live:0", "🧪 Fork Lab": "nav:fork", "🌐 Network": "nav:net",
    "💧 Liquidity": "nav:liq", "🔀 DEX Routes": "nav:dex", "📜 Proof Archive": "feed:hist:0",
    "🔔 Alerts": "nav:alerts", "📈 PnL": "nav:pnl", "🏠 Menu": "nav:home", "▶️ Start Scanner": "scan:start",
}
COMMANDS = [
    ("start", "🚀 Launch the terminal"), ("scan", "▶️ Start the arbitrage scanner"), ("menu", "🏠 Main menu"), ("feed", "⚡ Live fork-validated feed"),
    ("fork", "🧪 Fork validation lab"), ("network", "🌐 Ethereum network status"), ("liquidity", "💧 Flash-loan liquidity"),
    ("routes", "🔀 Supported DEX routes"), ("archive", "📜 Historical proof archive"), ("pnl", "📈 Trades & PnL"),
    ("alerts", "🔔 Toggle push alerts"), ("settings", "⚙️ Guardrails & execution"), ("help", "❓ How it works"),
]
COMMAND_ROUTES = {
    "/start": "nav:home", "/scan": "scan:start", "/menu": "nav:home", "/feed": "feed:live:0", "/fork": "nav:fork", "/network": "nav:net",
    "/liquidity": "nav:liq", "/routes": "nav:dex", "/archive": "feed:hist:0", "/pnl": "nav:pnl",
    "/alerts": "nav:alerts", "/settings": "nav:set", "/help": "nav:help",
}


def e(value: Any) -> str:
    return html.escape(str(value if value is not None else "—"))


def btn(text: str, data: str) -> dict:
    return {"text": text, "callback_data": data}


def kb(*rows: list[dict]) -> dict:
    return {"inline_keyboard": [row for row in rows if row]}


def eth(value: Any, digits: int = 4, sign: bool = False) -> str:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return "—"
    text = f"{number:,.{digits}f}" if number == 0 or abs(number) >= 10 ** -digits else f"{number:.2e}"
    return f"+{text}" if sign and number > 0 else text


def num(value: Any) -> str:
    try:
        return f"{int(value):,}"
    except (TypeError, ValueError):
        return "—"


def ago(ts: Any) -> str:
    try:
        seconds = max(0, time.time() - float(ts))
    except (TypeError, ValueError):
        return "—"
    if seconds < 60:
        return f"{int(seconds)}s ago"
    if seconds < 3600:
        return f"{int(seconds // 60)}m ago"
    if seconds < 86400:
        return f"{int(seconds // 3600)}h ago"
    return f"{int(seconds // 86400)}d ago"


def bar(ratio: float, width: int = 10) -> str:
    filled = max(0, min(width, round(ratio * width)))
    return "▰" * filled + "▱" * (width - filled)


def dot(ok: bool | None) -> str:
    return "🟢" if ok else "🟡" if ok is None else "🔴"


def route_arrow(route: Any) -> str:
    return " → ".join(e(part) for part in str(route or "").split(">"))


def lender_of(c: dict) -> tuple[str, float]:
    replay = c.get("fork_replay") or {}
    if "lender_kind" in replay:
        return LENDERS.get(int(replay["lender_kind"]), ("Unknown", 0.0))
    name = (c.get("execution") or {}).get("lender") or "Balancer V2"
    return name, 5.0 if "aave" in name.lower() else 0.0


def figures(c: dict) -> dict[str, float]:
    """True ETH values: the scanner's price_eth is the reciprocal of the real price, so token values divide by price²."""
    fork = c.get("fork") or {}
    _, fee_bps = lender_of(c)
    price = float((c.get("fork_replay") or {}).get("price_eth") or 0)
    scale = 1 / (price * price) if price > 0 else 1.0
    gas = float(fork.get("gas_cost_eth") if fork.get("gas_cost_eth") is not None else c.get("gas_cost_eth") or 0)
    scanner_net = float(fork.get("net_profit_eth") if fork.get("net_profit_eth") is not None else c.get("net_eth") or 0)
    loan = float(c.get("amount_in_eth") or 0) * scale
    profit = float(fork["profit_eth"]) * scale if fork.get("profit_eth") is not None else scanner_net + gas
    flash_fee = loan * fee_bps / 10_000
    return {"loan": loan, "gross": profit + flash_fee, "flash_fee": flash_fee, "gas": gas, "net": profit - gas,
            "fee_bps": fee_bps, "scanner_net": scanner_net}


def status_badge(c: dict, head: int | None) -> str:
    fork = c.get("fork") or {}
    if c.get("historical"):
        return "🗄 <b>HISTORICAL PROOF</b> · re-validate before use"
    if fork.get("passed") and fork.get("status") == "landed":
        block = int(fork.get("block") or c.get("block") or 0)
        age = (head - block) if head and block else None
        fresh = "🟢 fresh" if age is not None and age <= 2 else "🟡 aging" if age is not None and age <= 10 else "⚪ stale"
        return f"✅ <b>FORK-VALIDATED · LANDED</b> · {fresh}{f' ({age} blk)' if age is not None else ''}"
    return f"🔴 <b>{e(str(c.get('status') or 'rejected').upper())}</b> · {e(c.get('reason'))}"


def header(title: str, subtitle: str = "") -> str:
    return f"<b>{title}</b>\n{('<i>' + subtitle + '</i>' + chr(10)) if subtitle else ''}{LINE}\n"


def boot_frames() -> list[str]:
    steps = ["Connecting to Ethereum mainnet", "Syncing PoolBook & LenderBook", "Arming Anvil fork validator", "Terminal online"]
    frames = []
    for index in range(len(steps)):
        lines = [f"{'✅' if i < index else '⏳' if i == index else '▫️'} {steps[i]}" for i in range(len(steps))]
        frames.append(header("⚡ FLASHARB · BOOT SEQUENCE") + f"<code>{bar((index + 1) / len(steps), 12)}</code>  {int((index + 1) / len(steps) * 100)}%\n\n" + "\n".join(lines))
    return frames


def home(snapshot: dict, user: dict, is_owner: bool, webapp_url: str | None) -> tuple[str, dict]:
    eng = snapshot.get("engine") or {}
    fv = snapshot.get("fork") or {}
    cfg = snapshot.get("config") or {}
    scanner = (eng.get("scanner") or {}).get("running")
    ws = (eng.get("websocket") or {}).get("connected")
    tiers = {t["threshold_eth"]: t["validated_routes"] for t in fv.get("profit_tiers") or []}
    rolling = int(fv.get("rolling_validated") or 0)
    target = int(fv.get("rolling_target") or 10)
    text = (
        header("⚡ FLASHARB · INSTITUTIONAL TERMINAL", "Ethereum flash-loan arbitrage · fork-validated")
        + f"{'🟢 <b>SCANNER LIVE</b>' if scanner else '🟠 <b>SCANNER IDLE</b>'}  ·  {'🛰 WS synced' if ws else '📶 HTTP polling'}\n"
        + f"🧱 Block <code>#{num(eng.get('head_a'))}</code>   ⛽ <code>{eth(eng.get('gas_price_gwei'), 3)} gwei</code>\n"
        + f"🎛 Mode <code>{e(str(cfg.get('mode') or 'observe').upper())}</code>{'   🛑 <b>KILLED</b>' if cfg.get('killed') else ''}\n\n"
        + "<b>🧪 Fork validation</b>\n"
        + f"├ Fresh landed proofs  <code>{num(fv.get('fresh_validated'))}</code>\n"
        + f"├ Rolling 10 min  <code>{rolling}/{target}</code> <code>{bar(rolling / max(1, target), 8)}</code>\n"
        + f"├ Fork checks (10 min)  <code>{num(fv.get('rolling_checks'))}</code>\n"
        + f"└ Archive proofs  <code>{num(fv.get('historical_validated'))}</code>\n\n"
        + "<b>💎 Validated route tiers (corrected economic net after gas)</b>\n"
        + f"<code>≥1 ETH {tiers.get(1.0, 0):>4}  ≥5 ETH {tiers.get(5.0, 0):>4}  ≥10 ETH {tiers.get(10.0, 0):>4}</code>\n"
        + f"{THIN}\n"
        + f"{'👑 Operator' if is_owner else '👤 Viewer'} · 🔔 Alerts {'ON' if user.get('alerts', True) else 'OFF'}"
    )
    rows = [
        [btn("▶️ START SCANNER" if not scanner else "🟢 Scanner running · tap to refresh", "scan:start")],
        [{"text": "🚀 EXECUTE LIVE · MAINNET", "web_app": {"url": f"{webapp_url}?exec=1"}}] if webapp_url else [btn("🚀 EXECUTE LIVE · MAINNET", "feed:live:0")],
        [btn("⚡ Live Feed", "feed:live:0"), btn("🧪 Fork Lab", "nav:fork")],
        [btn("🌐 Network", "nav:net"), btn("💧 Liquidity", "nav:liq")],
        [btn("🔀 DEX Routes", "nav:dex"), btn("📜 Archive", "feed:hist:0")],
        [btn("📈 PnL & Trades", "nav:pnl"), btn(f"🔔 Alerts {'ON' if user.get('alerts', True) else 'OFF'}", "alerts:toggle")],
        [btn("⚙️ Guardrails", "nav:set"), btn("❓ Help", "nav:help"), btn("🔄", "nav:home")],
    ]
    if webapp_url:
        rows.append([{"text": "🖥 Open Live Terminal", "web_app": {"url": webapp_url}}])
    return text, kb(*rows)


def opp_line(index: int, c: dict) -> str:
    f = figures(c)
    legs = c.get("legs") or len(c.get("pools") or [])
    dexes = " · ".join(dict.fromkeys(str(p.get("dex") or "?") for p in c.get("pools") or []))
    return (
        f"<b>{index}.</b> {route_arrow(c.get('route'))}\n"
        f"   💰 <b>{eth(f['net'], 6, True)} ETH</b> real net · scanner {eth(f['scanner_net'], 2, True)} · {legs} legs\n"
        f"   🔀 {e(dexes)} · 🧱 #{num((c.get('fork') or {}).get('block') or c.get('block'))} · {ago(c.get('last_validated_at') or c.get('created_at'))}"
    )


def feed(view: str, items: list[dict], page: int, total: int, per_page: int, webapp: str | None = None) -> tuple[str, dict]:
    live = view == "live"
    title = "⚡ LIVE FORK-VALIDATED FEED" if live else "📜 PROOF ARCHIVE"
    subtitle = ("Fresh opportunities that landed on a latest-block Anvil fork" if live
                else "Historical landed fork proofs · not live — re-validate first")
    text = header(title, subtitle)
    if not items:
        text += ("🛰 <b>No fresh proof right now.</b>\n\nThe scanner is sweeping 2–6 leg routes every block and only "
                 "promotes routes that land profitably on a mainnet fork. You'll get a push the moment one passes.\n\n"
                 "<i>Nothing is shown unless it was actually executed on a fork.</i>") if live else "Archive is empty."
    else:
        text += "\n\n".join(opp_line(page * per_page + i + 1, c) for i, c in enumerate(items))
        pages = max(1, (total + per_page - 1) // per_page)
        text += f"\n{THIN}\n{PRICING_WARN}\n📄 Page {page + 1}/{pages} · {num(total)} {'live' if live else 'archived'} proofs"
    pick = [btn(f"🔍 {page * per_page + i + 1}", f"opp:{c['id']}") for i, c in enumerate(items)]
    execs = [{"text": f"🚀 {page * per_page + i + 1}", "web_app": {"url": f"{webapp}?opp={c['id']}"}} for i, c in enumerate(items)] if webapp and live else []
    nav = []
    if page > 0:
        nav.append(btn("◀️ Prev", f"feed:{view}:{page - 1}"))
    nav.append(btn("🔄 Refresh", f"feed:{view}:{page}"))
    if (page + 1) * per_page < total:
        nav.append(btn("Next ▶️", f"feed:{view}:{page + 1}"))
    swap = btn("📜 Archive", "feed:hist:0") if live else btn("⚡ Live Feed", "feed:live:0")
    return text, kb(pick[:5], pick[5:], execs, nav, [swap, btn("🧪 Fork Lab", "nav:fork")], [btn("🏠 Menu", "nav:home")])


def opportunity(c: dict, head: int | None, is_owner: bool, signer_ready: bool, webapp: str | None = None) -> tuple[str, dict]:
    f = figures(c)
    fork = c.get("fork") or {}
    lender, fee_bps = lender_of(c)
    layer2 = c.get("layer2") or {}
    legs_text = []
    for i, pool in enumerate(c.get("pools") or []):
        icon = DEX_ICON.get(str(pool.get("kind")), "🔹")
        fee = pool.get("fee_bps")
        legs_text.append(f"{'└' if i == len(c['pools']) - 1 else '├'} {icon} <b>{e(pool.get('dex'))}</b> {e(pool.get('token_in'))}→{e(pool.get('token_out'))}"
                         f" <code>{eth(fee, 0) if fee is not None else '—'} bps</code>")
    table = (
        f"LOAN        {eth(f['loan'], 4):>14} ETH\n"
        f"GROSS       {eth(f['gross'], 6, True):>14} ETH\n"
        f"FLASH FEE   {eth(-f['flash_fee'], 6):>14} ETH\n"
        f"GAS (FORK)  {eth(-f['gas'], 6):>14} ETH\n"
        f"──────────────────────────────\n"
        f"NET (REAL)  {eth(f['net'], 6, True):>14} ETH\n"
        f"SCANNER NET {eth(f['scanner_net'], 4, True):>14} ETH"
    )
    text = (
        header("🔍 OPPORTUNITY DOSSIER", f"ID {e(c.get('id'))}")
        + f"{status_badge(c, head)}\n\n"
        + f"🔁 <b>{route_arrow(c.get('route'))}</b>\n"
        + f"🪙 Start token <code>{e(c.get('start_token') or c.get('symbol'))}</code> · {num(c.get('legs'))} legs\n"
        + f"🏦 Flash lender <b>{e(lender)}</b> · fee <code>{eth(fee_bps, 0)} bps</code>\n"
        + f"📦 Principal <code>{eth(c.get('amount_in_token'), 4)} {e(c.get('start_token') or c.get('symbol'))}</code>\n\n"
        + "<b>🔀 Route legs</b>\n" + "\n".join(legs_text) + "\n\n"
        + f"<b>💹 Profit breakdown (ETH)</b>\n<pre>{table}</pre>\n"
        + "<b>🧪 Fork evidence</b>\n"
        + f"├ Fork block <code>#{num(fork.get('block') or c.get('block'))}</code> · gas used <code>{num(fork.get('gas_used'))}</code>\n"
        + f"├ Est. gas <code>{num(c.get('gas_units_est'))}</code> units @ <code>{eth(c.get('gas_price_gwei'), 3)} gwei</code>\n"
        + f"├ Layer 2 check {dot(layer2.get('s1_approved')) if layer2 else '⚪'} {('approved' if layer2.get('s1_approved') else 'not approved') if layer2 else 'n/a'}\n"
        + f"└ Fork tx <code>{e(str(fork.get('tx_hash') or '—')[:18])}…</code>\n"
        + f"{THIN}\n{PRICING_WARN}\n<i>Fork results are simulations on a local mainnet fork — not guaranteed earnings.</i>"
    )
    rows = [[btn("🔄 Re-validate on fork", f"fork:{c['id']}")]]
    if webapp:
        rows.append([{"text": "🚀 Execute with my wallet", "web_app": {"url": f"{webapp}?opp={c['id']}"}}])
    if is_owner and signer_ready and not c.get("historical"):
        rows.append([btn("🤖 Execute with bot signer", f"exec:{c['id']}")])
    rows.append([btn("⚡ Live Feed", "feed:live:0"), btn("📜 Archive", "feed:hist:0"), btn("🏠", "nav:home")])
    return text, kb(*rows)


def fork_lab(fv: dict, fork_status: dict, is_owner: bool) -> tuple[str, dict]:
    tiers = fv.get("profit_tiers") or []
    latest = fv.get("latest_evidence") or {}
    rolling = int(fv.get("rolling_validated") or 0)
    target = int(fv.get("rolling_target") or 10)
    tier_lines = "\n".join(f"{'├' if i < len(tiers) - 1 else '└'} ≥{eth(t['threshold_eth'], 0)} ETH net  <code>{num(t['validated_routes'])}</code> routes" for i, t in enumerate(tiers))
    text = (
        header("🧪 FORK VALIDATION LAB", "Every route is executed on a latest-block Anvil fork")
        + f"{dot(fv.get('fork_available'))} Fork engine {'<b>ARMED</b>' if fv.get('fork_available') else '<b>UNAVAILABLE</b>'} · jobs {'⏳ running' if fv.get('running') else '💤 idle'}\n"
        + f"🔥 Warm fork {dot(bool(fork_status.get('running')))} {'running' if fork_status.get('running') else 'cold'} · checks <code>{num(fork_status.get('checks'))}</code> · passes <code>{num(fork_status.get('passes'))}</code>\n\n"
        + "<b>📊 Pipeline</b>\n"
        + f"├ Candidates scanned  <code>{num(fv.get('total'))}</code>\n"
        + f"├ Landed proofs  <code>{num(fv.get('validated'))}</code> (fresh <code>{num(fv.get('fresh_validated'))}</code>)\n"
        + f"├ Rejected/failed  <code>{num(fv.get('failed'))}</code> · stale <code>{num(fv.get('stale'))}</code>\n"
        + f"└ Rolling 10 min  <code>{rolling}/{target}</code> <code>{bar(rolling / max(1, target))}</code>\n\n"
        + f"<b>💎 Corrected economic net after gas</b>\n{tier_lines}\n\n"
        + "<b>🧾 Latest evidence</b>\n"
        + (f"{route_arrow(latest.get('route'))}\n💰 <b>{eth(latest.get('net_profit_eth'), 4, True)} ETH</b> · 🧱 #{num(latest.get('block'))} · {ago(latest.get('created_at'))}" if latest else "—")
        + f"\n{THIN}\n<i>{e(fv.get('disclaimer'))}</i>"
    )
    rows = []
    if is_owner:
        rows.append([btn("▶️ Run fork batch", "set:forkrun"), btn("⏸ Pause", "set:forkpause")])
    rows.append([btn("⚡ Live Feed", "feed:live:0"), btn("🔄 Refresh", "nav:fork"), btn("🏠", "nav:home")])
    return text, kb(*rows)


def network(status: dict, providers: int) -> tuple[str, dict]:
    eng = status.get("engine") or {}
    cfg = status.get("config") or {}
    scanner = eng.get("scanner") or {}
    ws = eng.get("websocket") or {}
    depth = eng.get("route_depth_stats") or {}
    gas = eng.get("gas_price_gwei")
    gas_level = "🟢 low" if gas is not None and gas < 5 else "🟡 normal" if gas is not None and gas < 30 else "🔴 high"
    depth_lines = "\n".join(
        f"{k}-leg  loops {num((v or {}).get('loops_found')):>7}  cand {num((v or {}).get('candidates')):>5}"
        for k, v in sorted(depth.items())
    ) or "warming up…"
    text = (
        header("🌐 ETHEREUM NETWORK STATUS", "Live from mainnet RPC + WebSocket")
        + f"{dot(not eng.get('paused'))} <b>{'ONLINE' if not eng.get('paused') else 'PAUSED'}</b> · chain id <code>{e(eng.get('chain_id'))}</code>"
        + (f"\n⚠️ {e(eng.get('pause_reason'))}" if eng.get("paused") else "") + "\n\n"
        + f"🧱 Head <code>#{num(eng.get('head_a'))}</code> · lag <code>{e(eng.get('lag'))}</code> blk\n"
        + f"⛽ Gas <code>{eth(gas, 3)} gwei</code> {gas_level} · cap <code>{eth(cfg.get('max_gas_gwei'), 0)} gwei</code>\n"
        + f"🛰 WebSocket {dot(ws.get('connected'))} {'newHeads streaming' if ws.get('connected') else 'not connected'} · last <code>#{num(ws.get('last_block'))}</code>\n"
        + f"🔁 RPC providers <code>×{providers}</code> with failover\n\n"
        + "<b>🤖 Scanner engine</b>\n"
        + f"├ State {dot(scanner.get('running'))} {'running' if scanner.get('running') else 'stopped'}\n"
        + f"├ Pools tracked <code>{num(eng.get('pools'))}</code> · active <code>{num(eng.get('active_pools'))}</code>\n"
        + f"├ Last block scan <code>{num(eng.get('last_block_ms'))} ms</code>\n"
        + f"└ Executor {dot((eng.get('owner_check') or {}).get('has_code'))} {'deployed' if (eng.get('owner_check') or {}).get('has_code') else 'not configured'}\n\n"
        + f"<b>🔀 Route depth</b>\n<pre>{depth_lines}</pre>"
    )
    return text, kb([btn("🔄 Refresh", "nav:net"), btn("💧 Liquidity", "nav:liq")], [btn("🏠 Menu", "nav:home")])


def liquidity(rows: list[dict], block: int | None) -> tuple[str, dict]:
    lines = []
    for row in rows:
        lines.append(
            f"🪙 <b>{e(row['symbol'])}</b>\n"
            f"├ ⚖️ Balancer V2 <code>{eth(row['balancer'], 2)}</code> · 0 bps\n"
            f"└ 👻 Aave V3     <code>{eth(row['aave'], 2)}</code> · 5 bps"
        )
    text = (
        header("💧 FLASH-LOAN LIQUIDITY", f"On-chain lender capacity at block #{num(block)}")
        + ("\n\n".join(lines) if lines else "Liquidity snapshot unavailable — RPC busy, try refresh.")
        + f"\n{THIN}\n<i>Engine always borrows from the cheapest lender that covers the principal. Balancer is skipped when a route swaps through its own Vault.</i>"
    )
    return text, kb([btn("🔄 Refresh", "nav:liq"), btn("🔀 DEX Routes", "nav:dex")], [btn("🏠 Menu", "nav:home")])


def dex_routes(dexes: list[dict], tokens: int, cfg: dict) -> tuple[str, dict]:
    groups: dict[str, list[str]] = {}
    for dex in dexes:
        groups.setdefault(dex["kind"], []).append(dex["name"])
    names = {"v2": "Constant-product AMMs", "v3": "Concentrated liquidity", "balancer": "Weighted pools", "curve": "StableSwap", "v4": "Singleton hooks"}
    blocks = [f"{DEX_ICON.get(kind, '🔹')} <b>{names.get(kind, kind)}</b>\n└ {e(', '.join(items))}" for kind, items in groups.items()]
    legs = ", ".join(str(x) for x in cfg.get("leg_counts") or [2, 3, 4, 5, 6])
    text = (
        header("🔀 SUPPORTED DEX ROUTES", f"{len(dexes)} venues · {num(tokens)} tokens registered")
        + "\n\n".join(blocks)
        + "\n\n<b>🧭 Route engine</b>\n"
        + f"├ Legs per cycle <code>{legs}</code>\n"
        + "├ Bellman-Ford negative cycles + Floyd-Warshall\n"
        + "├ Chained on-chain quotes before every fork check\n"
        + f"└ Trade window <code>{eth(cfg.get('min_trade_eth'), 0)}–{eth(cfg.get('max_trade_weth'), 0)} ETH</code>\n\n"
        + "<b>🏦 Flash lenders</b>\n├ ⚖️ Balancer V2 · 0 bps\n└ 👻 Aave V3 · 5 bps"
    )
    return text, kb([btn("💧 Liquidity", "nav:liq"), btn("⚡ Live Feed", "feed:live:0")], [btn("🏠 Menu", "nav:home")])


def pnl(trades: dict) -> tuple[str, dict]:
    items = trades.get("trades") or []
    lines = [
        f"{'✅' if t.get('status') == 'landed' else '❌' if t.get('status') == 'reverted' else '⏳'} {route_arrow(t.get('route'))}\n"
        f"   expected <code>{eth(t.get('expected_profit_eth'), 4, True)}</code> · gas <code>{eth(t.get('gas_cost_eth'), 5)}</code> · #{num(t.get('included_block'))}"
        for t in items[:8]
    ]
    text = (
        header("📈 TRADES & PnL", "Mainnet transactions sent by the executor")
        + (f"🧾 Trades <code>{len(items)}</code> · landed <code>{num(trades.get('landed'))}</code> · PnL <code>{eth(trades.get('total_pnl_eth'), 4, True)} ETH</code>\n\n" if items else "")
        + ("\n\n".join(lines) if lines else "No mainnet trades yet.\n\nTrades appear here once an operator executes a fresh fork-validated route.")
    )
    return text, kb([btn("🔄 Refresh", "nav:pnl"), btn("🏠 Menu", "nav:home")])


def alerts(user: dict) -> tuple[str, dict]:
    on = user.get("alerts", True)
    text = (
        header("🔔 PUSH ALERTS", "Instant notifications for new fork-validated routes")
        + f"Status {'🟢 <b>ON</b>' if on else '🔴 <b>OFF</b>'}\n\n"
        + "You'll receive a dossier the moment a route <b>lands profitably on a mainnet fork</b>. "
        + "Historical or rejected routes are never pushed."
    )
    return text, kb([btn("🔕 Turn OFF" if on else "🔔 Turn ON", "alerts:toggle")], [btn("🏠 Menu", "nav:home")])


def settings_view(cfg: dict, is_owner: bool, scanner_running: bool, signer: str | None) -> tuple[str, dict]:
    text = (
        header("⚙️ GUARDRAILS & EXECUTION", "Risk limits applied before any transaction")
        + f"🎛 Mode <code>{e(str(cfg.get('mode')).upper())}</code> · {'🛑 KILLED' if cfg.get('killed') else '🟢 armed'}\n"
        + f"💎 Min net profit <code>{eth(cfg.get('min_profit_eth'), 2)} ETH</code>\n"
        + f"📦 Trade size <code>{eth(cfg.get('min_trade_eth'), 0)}–{eth(cfg.get('max_trade_weth'), 0)} ETH</code>\n"
        + f"⛽ Max gas <code>{eth(cfg.get('max_gas_gwei'), 0)} gwei</code> · tip <code>{eth(cfg.get('priority_tip_gwei'), 2)}</code>\n"
        + f"🧯 Daily loss limit <code>{eth(cfg.get('daily_loss_limit_eth'), 2)} ETH</code>\n"
        + f"🏗 Executor <code>{e(cfg.get('executor_address') or 'not deployed')}</code>\n"
        + f"🔑 Signer <code>{e(signer or 'not configured')}</code>\n"
        + f"🤖 Scanner {'🟢 running' if scanner_running else '🟠 stopped'}"
    )
    if not is_owner:
        text += f"\n{THIN}\n🔒 <i>Viewer access. Operators unlock controls with</i> <code>/unlock &lt;token&gt;</code>"
        return text, kb([btn("🏠 Menu", "nav:home")])
    rows = [
        [btn("👁 Observe", "set:mode:observe"), btn("🧪 Simulate", "set:mode:simulate"), btn("🔴 LIVE", "set:live")],
        [btn("💎 1 ETH", "set:tier:1"), btn("💎 5 ETH", "set:tier:5"), btn("💎 10 ETH", "set:tier:10")],
        [btn("⏹ Stop scanner" if scanner_running else "▶️ Start scanner", "set:scanner")],
        [btn("▶️ Resume" if cfg.get("killed") else "🛑 Kill switch", "set:resume" if cfg.get("killed") else "set:kill")],
    ]
    if not cfg.get("executor_address"):
        rows.append([btn("🏗 Deploy executor contract", "set:deploy")])
    rows.append([btn("🔄 Refresh", "nav:set"), btn("🏠 Menu", "nav:home")])
    return text, kb(*rows)


def help_view() -> tuple[str, dict]:
    text = (
        header("❓ HOW FLASHARB WORKS")
        + "1️⃣ <b>Scan</b> — every new block, 2–6 leg cycles across Uniswap, Sushi, Pancake, Balancer, Curve & V4 are priced from live pool state.\n\n"
        + "2️⃣ <b>Quote</b> — promising cycles get chained on-chain quotes; unverifiable ones are dropped.\n\n"
        + "3️⃣ <b>Fork-validate</b> — the full flash-loan trade is executed on a latest-block Anvil mainnet fork. Only routes that <b>land with ≥1 ETH net</b> after gas & fees pass.\n\n"
        + "4️⃣ <b>Layer 2 check</b> — an independent validator re-checks sizing, lender capacity and profit.\n\n"
        + "5️⃣ <b>Alert / execute</b> — you get a push; operators can run a fresh preflight and send it on mainnet.\n\n"
        + "<b>⌨️ Commands</b>\n" + "\n".join(f"/{name} — {desc}" for name, desc in COMMANDS)
        + f"\n{THIN}\n<i>Fork profits are simulations, not guaranteed earnings. A reverted mainnet tx still costs gas.</i>"
    )
    return text, kb([btn("⚡ Live Feed", "feed:live:0"), btn("🏠 Menu", "nav:home")])


def alert_card(c: dict) -> str:
    f = figures(c)
    lender, _ = lender_of(c)
    dexes = " → ".join(str(p.get("dex") or "?") for p in c.get("pools") or [])
    return (
        f"🚨 <b>NEW FORK-LANDED OPPORTUNITY</b>\n{LINE}\n"
        f"🔁 <b>{route_arrow(c.get('route'))}</b>\n"
        f"🔀 {e(dexes)}\n\n"
        f"💰 Real net <b>{eth(f['net'], 6, True)} ETH</b> · scanner said {eth(f['scanner_net'], 2, True)}\n"
        f"📈 Gross <code>{eth(f['gross'], 4, True)}</code> · ⛽ <code>{eth(f['gas'], 5)}</code> · 🏦 fee <code>{eth(f['flash_fee'], 5)}</code>\n"
        f"🏦 {e(lender)} loan <code>{eth(f['loan'], 2)} ETH</code>\n"
        f"🧱 Landed on fork @ #{num((c.get('fork') or {}).get('block') or c.get('block'))}\n\n{PRICING_WARN}"
    )


def confirm_execute(c: dict, pre: dict) -> tuple[str, dict]:
    text = (
        header("🚀 CONFIRM MAINNET EXECUTION", "Real funds · real gas")
        + f"🔁 <b>{route_arrow(c.get('route'))}</b>\n\n"
        + f"<pre>MIN PROFIT  {eth(pre.get('minimum_profit_eth'), 6):>12} ETH\n"
        + f"EST. GAS    {eth(pre.get('estimated_gas_fee_eth'), 6):>12} ETH\n"
        + f"EST. NET    {eth(pre.get('estimated_net_profit_eth'), 6, True):>12} ETH\n"
        + f"GAS PRICE   {eth(pre.get('gas_price_gwei'), 3):>12} gwei\n"
        + f"FORK AGE    {num(pre.get('fork_age_blocks')):>12} blk</pre>\n"
        + f"⚠️ <i>{e(pre.get('warning'))}</i>\n⏱ Deadline 120s"
    )
    return text, kb([btn("✅ Confirm & send", f"conf:{c['id']}"), btn("✖️ Cancel", f"opp:{c['id']}")])
