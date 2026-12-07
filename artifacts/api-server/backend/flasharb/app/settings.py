"""Environment driven settings for the flash-loan arbitrage engine.

Every secret (RPC URL, signer key, operator token, Flashbots auth key) is read
from the environment only.  Nothing here is ever serialised to the API.
"""
from __future__ import annotations

import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path

MAX_TRADE_ETH = 10000.0
MIN_NET_PROFIT_ETH = 1.0

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = Path(os.environ.get("FLASHARB_DATA_DIR", ROOT / "data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)


def _env_list(name: str, default: str = "") -> list[str]:
    raw = os.environ.get(name, default)
    return [p.strip() for p in raw.replace(";", ",").split(",") if p.strip()]


def _rpc_urls() -> list[str]:
    configured = _env_list("ETH_RPC_URLS") + _env_list("ETH_RPC_FALLBACK_URLS") or [
        os.environ.get("ETH_RPC_URL_PRIMARY", "").strip(),
        os.environ.get("ETH_RPC_URL_SECONDARY", "").strip(),
    ]
    result: list[str] = []
    for url in configured:
        normalized = str(url or "").strip()
        if normalized and normalized not in result:
            result.append(normalized)
    return result


def _find_anvil() -> str:
    env = os.environ.get("ANVIL_BIN")
    if env:
        return env
    found = shutil.which("anvil")
    if found:
        return found
    local = Path.home() / ".foundry" / "bin" / "anvil"
    return str(local) if local.exists() else "anvil"


@dataclass
class Settings:
    # --- chain access -------------------------------------------------
    rpc_urls: list[str] = field(default_factory=_rpc_urls)
    chain_id: int = int(os.environ.get("CHAIN_ID", "1"))

    # --- identity / execution ----------------------------------------
    operator_token: str = os.environ.get("OPERATOR_TOKEN", "")

    @property
    def operator_tokens(self) -> list[str]:
        return [t.strip() for t in self.operator_token.replace(";", ",").split(",") if t.strip()]
    privy_app_id: str = os.environ.get("PRIVY_APP_ID", "")
    privy_app_secret: str = os.environ.get("PRIVY_APP_SECRET", "")
    privy_authorization_private_key: str = os.environ.get("PRIVY_AUTHORIZATION_PRIVATE_KEY", "")
    privy_authorization_key_id: str = field(
        default_factory=lambda: (
            os.environ.get("PRIVY_AUTHORIZATION_KEY_ID", "")
            or os.environ.get("PRIVY_APP_AUTHORIZATION_KEY_ID", "")
        )
    )
    custody_execution_enabled: bool = os.environ.get("CUSTODY_EXECUTION_ENABLED", "0") == "1"
    executor_address: str = os.environ.get("EXECUTOR_ADDRESS", "")
    signer_key: str = os.environ.get("EXECUTOR_PRIVATE_KEY", "")
    flashbots_auth_key: str = os.environ.get("FLASHBOTS_AUTH_KEY", "")
    flashbots_relay: str = os.environ.get("FLASHBOTS_RELAY", "https://relay.flashbots.net")
    relay_mode: str = os.environ.get("RELAY_MODE", "auto")  # auto|flashbots|direct
    allow_public_mempool: bool = os.environ.get("ALLOW_PUBLIC_MEMPOOL", "0") == "1"
    # Live submission is opt-in at deployment, then separately confirmed in
    # operator mode or by a customer's signed Privy consent.
    allow_live_mainnet: bool = field(
        default_factory=lambda: os.environ.get("ALLOW_LIVE_MAINNET", "0") == "1"
    )

    # --- scan defaults (overridable from the dashboard) ---------------
    start_tokens: list[str] = field(default_factory=lambda: _env_list("START_TOKENS", ""))
    hub_tokens: list[str] = field(default_factory=lambda: _env_list(
        "HUB_TOKENS",
        ""))
    auto_token_discovery: bool = os.environ.get("AUTO_TOKEN_DISCOVERY", "1") not in ("0", "false", "no")
    max_token_candidates: int = int(os.environ.get("MAX_TOKEN_CANDIDATES", "6000"))
    token_catalog_url: str = os.environ.get(
        "TOKEN_CATALOG_URL",
        "https://api.coingecko.com/api/v3/coins/list?include_platform=true",
    )
    token_catalog_refresh_seconds: float = float(os.environ.get("TOKEN_CATALOG_REFRESH_SECONDS", "21600"))
    token_discovery_batch: int = int(os.environ.get("TOKEN_DISCOVERY_BATCH", "250"))
    balancer_pool_api_url: str = os.environ.get(
        "BALANCER_POOL_API_URL", "https://api-v3.balancer.fi/graphql",
    )
    curve_pool_api_url: str = os.environ.get(
        "CURVE_POOL_API_URL", "https://api.curve.finance/v1/getPools/ethereum/main",
    )
    uniswap_v4_discovery_from_block: int = int(
        os.environ.get("UNISWAP_V4_DISCOVERY_FROM_BLOCK", "21000000"),
    )
    min_legs: int = int(os.environ.get("MIN_LEGS", "2"))
    max_legs: int = int(os.environ.get("MAX_LEGS", "6"))
    max_route_nodes: int = int(os.environ.get("MAX_ROUTE_NODES", "250000"))
    max_results_per_leg: int = int(os.environ.get("MAX_RESULTS_PER_LEG", "250"))
    pool_refresh_seconds: float = float(os.environ.get("POOL_REFRESH_SECONDS", "600"))
    auto_fork_check: bool = os.environ.get("AUTO_FORK_CHECK", "1") not in ("0", "false", "no")
    auto_revalidate_candidates: bool = os.environ.get("AUTO_REVALIDATE_CANDIDATES", "1") not in ("0", "false", "no")
    fork_revalidation_batch_size: int = int(os.environ.get("FORK_REVALIDATION_BATCH_SIZE", "5"))
    fork_revalidation_delay_seconds: float = float(os.environ.get("FORK_REVALIDATION_DELAY_SECONDS", "2"))
    fork_rpc_url: str = os.environ.get("FORK_RPC_URL", "").strip()
    target_fork_profit_eth: float = max(
        MIN_NET_PROFIT_ETH,
        float(os.environ.get("TARGET_FORK_PROFIT_ETH", str(MIN_NET_PROFIT_ETH))),
    )
    target_fork_opportunities: int = max(100, int(os.environ.get("TARGET_FORK_OPPORTUNITIES", "100")))

    # --- infra --------------------------------------------------------
    db_path: Path = Path(os.environ.get("FLASHARB_DB", DATA_DIR / "flasharb.sqlite3"))
    log_level: str = os.environ.get("LOG_LEVEL", "INFO")
    worker_enabled: bool = os.environ.get("WORKER_ENABLED", "0") == "1"
    layer2_worker_enabled: bool = os.environ.get("LAYER2_WORKER_ENABLED", "0") == "1"
    anvil_bin: str = field(default_factory=_find_anvil)

    def rpc_headers(self) -> dict[str, str]:
        return {
            "content-type": "application/json",
            "accept": "application/json",
            "user-agent": "flasharb-engine/1.0",
        }


settings = Settings()
