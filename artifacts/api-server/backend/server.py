import hmac
import os
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / ".env")

from flasharb.service import FlashArbService
from flasharb.postgres_store import async_database as db, close_database, open_database
from flasharb.app.settings import settings
from telegram_bot.bot import TelegramBot
from telegram_bot.tooling import ensure_anvil
from telegram_bot.webapp_auth import verify_init_data

service = FlashArbService(db)
bot = TelegramBot(service, db)
app = FastAPI(title="GLDNPASS-4-SIM FlashArb API", docs_url=None, redoc_url=None)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=False,
    allow_origins=os.environ.get("CORS_ORIGINS", "*").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)


async def auth(x_operator_token: str | None = Header(default=None)) -> None:
    expected = os.environ.get("OPERATOR_TOKEN", "")
    if not expected:
        raise HTTPException(503, "operator token not configured on the server")
    allowed = [item.strip() for item in expected.replace(";", ",").split(",") if item.strip()]
    if not x_operator_token or not any(hmac.compare_digest(x_operator_token, token) for token in allowed):
        raise HTTPException(401, "invalid operator token")


protected = Depends(auth)


class ModeBody(BaseModel):
    mode: str
    confirm: str | None = None


class AccountBody(BaseModel):
    account: str


class TokenBody(BaseModel):
    symbol: str
    address: str
    decimals: int = Field(default=18, ge=0, le=255)


class TokenValidationBody(BaseModel):
    tokens: list[str] = Field(min_length=1, max_length=100)
    account: str | None = None
    simulate_allow: bool = False


class WalletTradeBody(BaseModel):
    candidate_id: str
    account: str
    tx_hash: str


def failure(exc: Exception, status: int = 409) -> None:
    raise HTTPException(status, str(exc)) from exc


@app.on_event("startup")
async def startup() -> None:
    if os.environ.get("AUTO_INSTALL_ANVIL", "0") == "1":
        ensure_anvil()
    await open_database()
    await service.startup()
    await bot.start()


@app.on_event("shutdown")
async def shutdown() -> None:
    await bot.stop()
    await service.shutdown()
    await close_database()


@app.get("/api")
async def root() -> dict[str, str]:
    return {"message": "GLDNPASS-4-SIM FlashArb API"}


@app.get("/api/health")
async def health() -> dict[str, Any]:
    scanner = await db.kv.find_one({"_id": "live_scanner_state"}) or {}
    layer2_saved = await db.kv.find_one({"_id": "layer2_scanner_state"}) or {}
    layer2_worker_state = await db.kv.find_one({"_id": "layer2_live_worker_state"}) or {}
    layer2_state = layer2_saved.get("value") or {}
    rpc_provider_count = len(service.rpc.urls) if service._rpc else len([url for url in os.environ.get("ETH_RPC_URLS", "").replace(";", ",").split(",") if url.strip()])
    return {
        "ok": True,
        "worker": service.worker_running,
        "worker_state_recorded": bool(scanner.get("running")),
        "layer2_worker": service.layer2_worker_running,
        "layer2_worker_configured": settings.layer2_worker_enabled,
        "layer2_last_scan_block": layer2_state.get("last_scan_block"),
        "layer2_last_scan_at": layer2_state.get("last_scan_at"),
        "layer2_last_error": layer2_worker_state.get("last_error"),
        "layer2_worker_head": layer2_worker_state.get("head"),
        "layer2_worker_scanning": layer2_worker_state.get("scanning", False),
        "layer2_worker_scan_block": layer2_worker_state.get("scan_block"),
        "layer2_worker_scan_started_at": layer2_worker_state.get("scan_started_at"),
        "rpc_provider_count": rpc_provider_count,
    }


@app.post("/api/scanner/start", dependencies=[protected])
async def start_scanner() -> dict[str, Any]:
    try:
        return await service.start_worker()
    except ValueError as exc:
        failure(exc, 503)


@app.post("/api/scanner/stop", dependencies=[protected])
async def stop_scanner() -> dict[str, Any]:
    return await service.stop_worker()


@app.post("/api/layer2/start", dependencies=[protected])
async def start_layer2_scanner() -> dict[str, Any]:
    try:
        return await service.start_layer2_worker()
    except ValueError as exc:
        failure(exc, 503)


@app.post("/api/layer2/stop", dependencies=[protected])
async def stop_layer2_scanner() -> dict[str, Any]:
    return await service.stop_layer2_worker()


@app.get("/api/status", dependencies=[protected])
async def status() -> dict[str, Any]:
    return await service.status()


@app.get("/api/candidates", dependencies=[protected])
async def candidates(view: str = "interesting", limit: int = Query(100, ge=1, le=500), legs: int | None = Query(None, ge=2, le=6)) -> list[dict[str, Any]]:
    return await service.candidates(view, limit, legs)


@app.get("/api/candidates/{candidate_id}", dependencies=[protected])
async def candidate(candidate_id: str) -> dict[str, Any]:
    result = await service.candidate(candidate_id)
    if not result:
        raise HTTPException(404, "candidate not found")
    return result


@app.post("/api/candidates/{candidate_id}/refresh-fork", dependencies=[protected])
async def refresh_candidate(candidate_id: str) -> dict[str, Any]:
    try:
        return await service.queue_candidate(candidate_id)
    except ValueError as exc:
        failure(exc)


@app.post("/api/candidates/{candidate_id}/fork", dependencies=[protected])
async def fork_candidate(candidate_id: str) -> dict[str, Any]:
    try:
        return await service.revalidate(candidate_id)
    except ValueError as exc:
        failure(exc)


@app.post("/api/candidates/refresh-executable", dependencies=[protected])
async def refresh_executable() -> dict[str, Any]:
    try:
        return await service.queue_batch()
    except ValueError as exc:
        failure(exc)


@app.get("/api/candidate-refresh-jobs/{job_id}", dependencies=[protected])
async def refresh_job(job_id: str) -> dict[str, Any]:
    result = await service.job(job_id)
    if not result:
        raise HTTPException(404, "candidate refresh job not found")
    return result


@app.get("/api/fork-validation", dependencies=[protected])
async def fork_validation() -> dict[str, Any]:
    return await service.fork_validation()


@app.post("/api/fork-validation/run", dependencies=[protected])
async def run_fork_validation() -> dict[str, Any]:
    try:
        return await service.queue_batch("validation")
    except ValueError as exc:
        failure(exc)


@app.post("/api/fork-validation/pause", dependencies=[protected])
async def pause_fork_validation() -> dict[str, Any]:
    return await service.pause()


@app.get("/api/fork-revalidation", dependencies=[protected])
async def fork_revalidation() -> dict[str, Any]:
    return await service.fork_validation()


@app.post("/api/fork-revalidation/run", dependencies=[protected])
async def run_fork_revalidation() -> dict[str, Any]:
    return await run_fork_validation()


@app.post("/api/fork-revalidation/pause", dependencies=[protected])
async def pause_fork_revalidation() -> dict[str, Any]:
    return await service.pause()


@app.get("/api/fork", dependencies=[protected])
async def fork_status() -> dict[str, Any]:
    return service.fork.status()


@app.get("/api/forkproof", dependencies=[protected])
async def forkproof() -> dict[str, Any]:
    return await service.forkproof()


@app.post("/api/forkproof/run", dependencies=[protected])
async def run_forkproof() -> dict[str, Any]:
    try:
        await service.queue_batch("forkproof")
        return {"running": True}
    except ValueError as exc:
        failure(exc)


@app.get("/api/opportunities/target", dependencies=[protected])
async def opportunity_target() -> dict[str, Any]:
    report = await service.fork_validation()
    report.update({"name": "mainnet-fork opportunity collector", "active": True, "source": "PostgreSQL landed fork results", "target_profit_eth": report["minimum_net_profit_eth"], "target_count": report["target"], "qualified": report["qualified_routes"], "live_mainnet_execution_enabled": os.environ.get("ALLOW_LIVE_MAINNET") == "1"})
    return report


@app.get("/api/funnel", dependencies=[protected])
async def funnel(hours: float = Query(24, ge=0.1, le=720)) -> dict[str, Any]:
    return await service.funnel()


@app.get("/api/rootcause", dependencies=[protected])
async def rootcause(hours: float = Query(24, ge=0.1, le=720)) -> dict[str, Any]:
    return await service.rootcause()


@app.get("/api/events", dependencies=[protected])
async def events(limit: int = Query(150, ge=1, le=1000)) -> list[dict[str, Any]]:
    return await service.events(limit)


@app.get("/api/trades", dependencies=[protected])
async def trades(limit: int = Query(100, ge=1, le=500)) -> dict[str, Any]:
    return await service.trades(limit)


@app.post("/api/mode", dependencies=[protected])
async def mode(body: ModeBody) -> dict[str, Any]:
    try:
        return {"config": await service.set_mode(body.mode, body.confirm)}
    except PermissionError as exc:
        failure(exc, 403)
    except ValueError as exc:
        failure(exc)


@app.post("/api/kill", dependencies=[protected])
async def kill() -> dict[str, Any]:
    return {"config": await service.kill()}


@app.post("/api/resume", dependencies=[protected])
async def resume() -> dict[str, Any]:
    return {"config": await service.resume()}


@app.put("/api/config", dependencies=[protected])
async def config(patch: dict[str, Any]) -> dict[str, Any]:
    try:
        if str(patch.get("mode", "")).lower() == "live":
            return {"config": await service.set_mode("live", patch.get("confirm"))}
        return {"config": await service.update_config(patch)}
    except PermissionError as exc:
        failure(exc, 403)
    except (ValueError, TypeError) as exc:
        failure(exc, 400)


@app.put("/api/blacklist", dependencies=[protected])
async def blacklist(entries: list[dict[str, Any]]) -> dict[str, Any]:
    try:
        return {"config": await service.update_config({"blacklist": entries})}
    except (ValueError, TypeError) as exc:
        failure(exc, 400)


@app.get("/api/tokens", dependencies=[protected])
async def tokens() -> dict[str, Any]:
    return await service.tokens()


@app.post("/api/tokens", dependencies=[protected])
async def add_token(body: TokenBody) -> dict[str, Any]:
    try:
        return await service.add_token(body.symbol, body.address, body.decimals)
    except ValueError as exc:
        failure(exc, 400)


@app.get("/api/executor/token-allowlist/candidate-tokens", dependencies=[protected])
async def candidate_tokens() -> dict[str, Any]:
    return await service.candidate_tokens()


@app.post("/api/executor/token-allowlist/validate", dependencies=[protected])
async def validate_tokens(body: TokenValidationBody) -> dict[str, Any]:
    try:
        return await service.validate_tokens(body.tokens, body.account)
    except ValueError as exc:
        failure(exc)


@app.post("/api/executor/atomic-deployment-data", dependencies=[protected])
async def deployment_data(body: AccountBody) -> dict[str, Any]:
    try:
        return service.deployment_data(body.account)
    except ValueError as exc:
        failure(exc, 400)
    except RuntimeError as exc:
        failure(exc, 503)


@app.post("/api/candidates/{candidate_id}/wallet-preflight", dependencies=[protected])
async def wallet_preflight(candidate_id: str, body: AccountBody) -> dict[str, Any]:
    try:
        return await service.wallet_preflight(candidate_id, body.account)
    except ValueError as exc:
        failure(exc)


@app.post("/api/wallet-trades/record", dependencies=[protected])
async def record_wallet_trade(body: WalletTradeBody) -> dict[str, Any]:
    try:
        return await service.record_trade(body.candidate_id, body.account, body.tx_hash)
    except ValueError as exc:
        failure(exc)


@app.get("/api/layer2", dependencies=[protected])
async def layer2() -> dict[str, Any]:
    return await service.layer2_status()


@app.get("/api/route-simulations", dependencies=[protected])
async def route_simulations() -> dict[str, Any]:
    return await service.route_simulations()


@app.post("/api/telegram/webhook")
async def telegram_webhook(request: Request, x_telegram_bot_api_secret_token: str | None = Header(default=None)) -> dict[str, bool]:
    if not bot.verify(x_telegram_bot_api_secret_token):
        raise HTTPException(401, "invalid webhook secret")
    bot.spawn(bot.handle(await request.json()))
    return {"ok": True}


@app.post("/api/telegram/register", dependencies=[protected])
async def telegram_register(request: Request) -> dict[str, Any]:
    if not bot.enabled:
        raise HTTPException(503, "TELEGRAM_BOT_TOKEN is not configured")
    host = request.headers.get("x-forwarded-host") or request.headers.get("host")
    return await bot.ensure_webhook(f"https://{host}", force=True)


@app.get("/api/telegram/status")
async def telegram_status() -> dict[str, Any]:
    return {"enabled": bot.enabled, "username": bot.username}


@app.get("/api/tg/dashboard")
async def tg_dashboard() -> dict[str, Any]:
    return await bot.dashboard()


@app.post("/api/tg/scanner/start")
async def tg_scanner_start() -> dict[str, str]:
    return {"message": await bot.start_scanner(override=False)}


async def tg_owner(x_tg_init_data: str | None = Header(default=None)) -> dict[str, Any]:
    user = verify_init_data(x_tg_init_data or "", bot.token)
    if not user:
        raise HTTPException(401, "Open this from the Telegram bot")
    if not await bot.is_owner(int(user["id"])):
        raise HTTPException(403, "Operator only - send /unlock <token> to the bot first")
    return user


class TgPreflightBody(BaseModel):
    account: str


@app.get("/api/tg/me")
async def tg_me(x_tg_init_data: str | None = Header(default=None)) -> dict[str, Any]:
    user = verify_init_data(x_tg_init_data or "", bot.token)
    owner = bool(user) and await bot.is_owner(int(user["id"]))
    return {"telegram": bool(user), "owner": owner, "first_name": (user or {}).get("first_name")}


@app.get("/api/tg/candidate/{candidate_id}")
async def tg_candidate(candidate_id: str) -> dict[str, Any]:
    candidate = await service.candidate(candidate_id)
    if not candidate:
        raise HTTPException(404, "Candidate not found")
    return bot.card(candidate)


@app.post("/api/tg/candidate/{candidate_id}/preflight")
async def tg_preflight(candidate_id: str, body: TgPreflightBody, _user: dict = Depends(tg_owner)) -> dict[str, Any]:
    try:
        return await service.wallet_preflight(candidate_id, body.account)
    except (ValueError, PermissionError) as exc:
        raise HTTPException(409, str(exc)) from exc


@app.post("/api/tg/trades/record")
async def tg_record(body: WalletTradeBody, _user: dict = Depends(tg_owner)) -> dict[str, Any]:
    try:
        return await service.record_trade(body.candidate_id, body.account, body.tx_hash)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
