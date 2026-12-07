"""Runtime scanner configuration shared by the Mongo adapter and live worker."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field

from .settings import MAX_TRADE_ETH, MIN_NET_PROFIT_ETH, settings


@dataclass
class EngineConfig:
    mode: str = "observe"
    killed: bool = False
    halted: bool = False
    halt_reason: str | None = None
    executor_address: str = ""
    min_trade_eth: float = 5.0
    max_trade_weth: float | None = MAX_TRADE_ETH
    max_gas_gwei: float = 80.0
    daily_loss_limit_eth: float = 0.25
    min_profit_eth: float = MIN_NET_PROFIT_ETH
    priority_tip_gwei: float = 0.5
    base_fee_buffer_blocks: int = 2
    quote_tolerance_bps: float = 15.0
    max_lag_blocks: int = 4
    max_sims_per_block: int = 12
    min_pool_weth: float = 3.0
    blacklist: list[dict] = field(default_factory=list)
    start_tokens: list[str] = field(default_factory=lambda: list(settings.start_tokens))
    leg_counts: list[int] = field(default_factory=lambda: [2, 3, 4, 5, 6])
    hub_tokens: list[str] = field(default_factory=lambda: list(settings.hub_tokens))
    relay_mode: str = field(default_factory=lambda: settings.relay_mode)
    max_trade_notional_eth: float | None = None
    v3_depth_multiplier: float = 5.0
    allow_unverified_v3: bool = False
    scan_floor_bps: float = -60.0
    auto_fork_check: bool = field(default_factory=lambda: settings.auto_fork_check)
    require_fork_pass: bool = True
    max_fork_checks_per_block: int = 12

    def to_dict(self) -> dict:
        return asdict(self)
