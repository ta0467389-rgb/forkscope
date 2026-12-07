export type Mode = "observe" | "simulate" | "live";

export interface EngineStatus {
  live_mainnet_execution_enabled?: boolean;
  custody_execution_enabled?: boolean;
  fork?: { enabled?: boolean; running?: boolean; [key: string]: unknown };
  route_depth_stats?: Record<string, {
    loops_found?: number;
    candidates?: number;
    fork_checks?: number;
  }>;
  eth_price_usd?: number | null;
  pool_price_table?: PoolPriceEntry[];
  price_updated_block?: number | null;
  price_updated_at?: number | null;
  owner_check: { ok?: boolean; has_code?: boolean; owner?: string | null };
  signer?: string | null;
  relay?: string;
  adapter?: string;
  flashbots_auth?: string | null;
  vault_weth?: number | null;
  aave_weth?: number | null;
  executor_paused?: boolean;
  allowed_tokens?: string[];
  opportunity_finder?: { qualified_count?: number; target_count?: number };
  [key: string]: any;
}

export interface PoolPriceEntry {
  symbol: string;
  address: string;
  price_eth: number;
  price_usd: number | null;
}

export interface StatusResponse {
  engine: EngineStatus;
  config: {
    mode: Mode;
    killed?: boolean;
    halted?: boolean;
    halt_reason?: string | null;
    executor_address?: string;
    start_tokens?: string[];
    hub_tokens?: string[];
    leg_counts?: number[];
    blacklist?: BlacklistEntry[];
    [key: string]: any;
  };
}

export interface Candidate {
  id: string;
  created_at: number | string;
  block: number;
  route: string;
  symbol?: string;
  legs?: number;
  status: string;
  stage_reached?: string;
  rejected_stage?: string | null;
  reason?: string | null;
  reason_class?: string | null;
  amount_in_eth?: number | null;
  gross_eth?: number | null;
  gas_cost_eth?: number | null;
  net_eth?: number | null;
  economic_price_eth_per_token?: number | null;
  economic_amount_in_eth?: number | null;
  economic_gross_profit_eth?: number | null;
  economic_gas_cost_eth?: number | null;
  economic_net_profit_eth?: number | null;
  sim?: any;
  quote?: any;
  execution?: any;
  pools: any[];
  fork?: any;
  fork_replay?: any;
  wallet_execution?: { status?: string; tx_hash?: string; account?: string; block?: number };
  [key: string]: any;
}

export interface BlacklistEntry {
  symbol?: string;
  address: string;
  reason?: string;
}

export interface EventItem {
  id: string;
  created_at: number;
  level: string;
  kind: string;
  message: string;
}

export interface ForkProofResponse {
  running: boolean;
  report?: {
    passed?: boolean;
    executor?: string;
    net_change_eth?: number | null;
    target_net_profit_eth?: number;
    routes_checked?: number;
    validated_routes?: number;
    profit_tiers?: { threshold_eth: number; validated_routes: number }[];
    profit_tier_basis?: string;
    created_at?: string;
    error?: string | null;
    steps?: { step: string; [key: string]: any }[];
  } | null;
}

export interface ForkValidationResponse {
  running: boolean;
  pause_requested: boolean;
  batch_size: number;
  total: number;
  processed: number;
  pending: number;
  validated: number;
  fresh_validated?: number;
  historical_validated?: number;
  failed: number;
  stale: number;
  next_candidate?: { id: string; route?: string; created_at?: number } | null;
  cursor?: string | null;
  last_error?: string | null;
  fork_available: boolean;
  target: number;
  minimum_net_profit_eth: number;
  qualified_count: number;
  shortfall: number;
  target_met: boolean;
  profit_tiers: { threshold_eth: number; validated_routes: number }[];
  profit_tier_basis?: string;
  rolling_target: number;
  rolling_window_seconds: number;
  rolling_validated: number;
  rolling_checks: number;
  rolling_shortfall: number;
  rolling_target_met: boolean;
  rolling_routes: { route_key: string; checked_at: number }[];
  latest_evidence?: {
    route?: string;
    net_profit_eth: number | null;
    scanner_net_profit_eth?: number;
    block?: number;
    created_at?: number;
    candidate_id?: string;
  } | null;
  qualified_routes: {
    route_id: string;
    route?: string;
    net_profit_eth: number;
    scanner_net_profit_eth?: number;
    block?: number;
    candidate_id?: string;
  }[];
  simulated_only: boolean;
  disclaimer: string;
}

export interface Layer2StatusResponse {
  name: string;
  active: boolean;
  layer2_worker_error?: string | null;
  source: string;
  reporting_tiers_eth: number[];
  route_depths: number[];
  blocks_scanned: number;
  plans_seen: number;
  last_scan_block?: number | null;
  last_scan_at?: number | null;
  last_scan_estimates_1000_plus: number;
  unique_estimated_routes: number;
  fork_checks: number;
  fork_landed: number;
  s1_approved_routes: number;
  profit_tiers: { threshold_eth: number; validated_routes: number }[];
  profit_tier_basis?: string;
  last_result?: {
    route?: string;
    block?: number;
    chain_id?: number | null;
    status?: string;
    fork_reason?: string | null;
    s1_approved?: boolean;
    flash_repayment_verified?: boolean;
    net_profit_eth?: number | null;
    economic_net_profit_eth?: number | null;
    tx_hash?: string | null;
    checks?: Record<string, boolean>;
    failures?: string[];
  } | null;
  recent: {
    route?: string;
    block?: number;
    status?: string;
    s1_approved?: boolean;
    net_profit_eth?: number | null;
    economic_net_profit_eth?: number | null;
    failures?: string[];
  }[];
  landed_opportunities?: {
    route_id: string;
    candidate_id?: string | null;
    route?: string;
    block?: number;
    status: string;
    s1_approved: boolean;
    flash_repayment_verified: boolean;
    net_profit_eth: number;
    economic_net_profit_eth?: number | null;
    tx_hash?: string | null;
    checked_at?: number;
    created_at?: number;
  }[];
}

export interface OpportunityForkRefreshJob {
  job_id: string;
  status: "queued" | "running" | "completed" | "failed";
  total: number;
  completed: number;
  confirmed: number;
  rejected: number;
  unconfirmed: number;
  last_result?: {
    route?: string;
    status: string;
    reason?: string;
    block?: number;
  };
  results: {
    candidate_id: string;
    route?: string;
    status: string;
    reason?: string;
    detail?: string;
    block?: number;
  }[];
  error?: string | null;
}

export interface FunnelResponse {
  hours: number;
  stages: { stage: string; count: number }[];
  rejections_by_stage: Record<string, number>;
}

export interface RootCauseResponse {
  rows: any[];
  by_class: Record<string, number>;
}

export interface Trade {
  id: string;
  created_at: number;
  route: string;
  amount_in_eth?: number | null;
  expected_profit_eth?: number | null;
  realized_profit_eth?: number | null;
  gas_cost_eth?: number | null;
  pnl_eth?: number | null;
  status: string;
  tx_hash?: string | null;
}

export interface TradesResponse {
  trades: Trade[];
  total_pnl_eth: number;
  landed: number;
}
