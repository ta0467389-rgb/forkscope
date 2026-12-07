import { useState } from "react";
import { toast } from "sonner";
import { api, errMsg } from "../lib/api";
import type { StatusResponse } from "../types";

const ENGINE_GROUPS = [
  {
    label: "Route generators",
    engines: ["Original 2–6 leg scanner", "Bellman-Ford negative cycles", "Floyd-Warshall negative cycles", "Cross-exchange pricing"],
  },
  {
    label: "Observed-market ranking",
    engines: ["Statistical arbitrage", "Cointegration pairs", "Mean reversion", "Lead-lag", "Latency-aware", "AMM liquidity imbalance proxy", "Cross-market", "Online neural signal", "Haar wavelet", "Robust optimization"],
  },
  {
    label: "External derivatives feeds required",
    engines: ["Funding-rate arbitrage", "Spot-futures basis"],
  },
];

export function ScannerCoverage({ status }: { status: StatusResponse | null }) {
  const [starting, setStarting] = useState(false);
  const scanner = status?.engine.scanner;
  const websocket = status?.engine.websocket;
  const lastScanAt = typeof scanner?.last_scan_at === "number" && Number.isFinite(scanner.last_scan_at)
    ? scanner.last_scan_at
    : null;
  const scanAgeSeconds = lastScanAt === null ? null : Math.max(0, Math.floor(Date.now() / 1000 - lastScanAt));
  const scanIsStale = scanAgeSeconds !== null && scanAgeSeconds > 120;
  const routeStats = Object.values(status?.engine.route_depth_stats || {});
  const loopsFound = typeof scanner?.loops_found === "number"
    ? scanner.loops_found
    : routeStats.reduce((total, item) => total + (item.loops_found || 0), 0);
  const plansSeen = typeof scanner?.plans_seen === "number"
    ? scanner.plans_seen
    : routeStats.reduce((total, item) => total + (item.candidates || 0), 0);
  const forkChecks = routeStats.reduce((total, item) => total + (item.fork_checks || 0), 0);
  const minTradeEth = typeof status?.config.min_trade_eth === "number" && Number.isFinite(status.config.min_trade_eth)
    ? status.config.min_trade_eth
    : null;
  const minProfitEth = typeof status?.config.min_profit_eth === "number" && Number.isFinite(status.config.min_profit_eth)
    ? status.config.min_profit_eth
    : null;
  const start = async () => {
    setStarting(true);
    try {
      await api.post("/scanner/start");
      toast.success("Continuous scanner started");
    } catch (error) {
      toast.error(errMsg(error));
    } finally {
      setStarting(false);
    }
  };
  return (
    <section className="border border-zinc-800 bg-zinc-950/90 p-4" data-testid="scanner-coverage-panel">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="label-eyebrow">Live discovery coverage</div>
          <h2 className="mt-1 font-display text-base md:text-lg">Algorithmic scanner stack</h2>
          <p className="mt-1 max-w-3xl text-xs text-zinc-500">Signals generate or prioritize routes only. A fresh landed Anvil transaction and Layer 2 approval are still mandatory.</p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <div className={`mono text-[11px] ${scanIsStale ? "text-amber-300" : "text-zinc-400"}`} data-testid="scanner-live-status">
            {!scanner ? "STATUS UNKNOWN" : scanner.running ? scanIsStale ? "RUNNING · STALE" : scanAgeSeconds === null ? "RUNNING · WAITING FOR SCAN" : "RUNNING" : "STOPPED"}
            {" · "}block {scanner?.last_scan_block ?? "—"} · {scanner?.last_scan_ms ?? "—"} ms
          </div>
          <div className="mono text-[10px] text-zinc-500 text-right" data-testid="scanner-scan-freshness" role="status">
            {scanAgeSeconds === null
              ? "No completed scan recorded"
              : `Last scan ${scanAgeSeconds < 2 ? "just now" : `${scanAgeSeconds}s ago`} · ${loopsFound} loops · ${plansSeen} qualifying plans · ${forkChecks} fork checks`}
          </div>
          {typeof scanner?.last_error === "string" && scanner.last_error.trim() && (
            <div className="max-w-xs text-right text-[10px] text-rose-300" data-testid="scanner-last-error" role="alert">
              Last scanner error: {scanner.last_error}
            </div>
          )}
          {!scanner?.running && (
            <button type="button" data-testid="start-scanner-button" disabled={starting} onClick={() => void start()} className="border border-[#00E599]/50 px-3 py-2 mono text-[11px] text-[#00E599] hover:bg-[#00E599]/10 disabled:opacity-50">
              {starting ? "Starting…" : "Start scanner"}
            </button>
          )}
        </div>
      </div>
      <div className="mt-4 grid gap-3 lg:grid-cols-3">
        {ENGINE_GROUPS.map((group) => (
          <div key={group.label} className="border border-zinc-800 p-3">
            <div className="label-eyebrow">{group.label}</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {group.engines.map((engine) => <span key={engine} className="mono border border-zinc-800 px-1.5 py-1 text-[10px] text-zinc-400">{engine}</span>)}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 mono text-[10px] text-zinc-500" data-testid="scanner-coverage-details">
        <span>WebSocket: {websocket?.connected ? "connected" : websocket?.configured ? "reconnecting / HTTP fallback" : "HTTP only"}</span>
        <span>Start batch: {(scanner?.start_token_batch || []).join(", ") || "—"}</span>
        <span>Rotation: {scanner?.start_token_batch_index ?? "—"} / {scanner?.start_token_batch_count ?? "—"}</span>
        <span>Neural samples: {scanner?.neural_training_samples ?? 0}</span>
      </div>
      <div className="mt-2 mono text-[10px] text-zinc-500" data-testid="scanner-discovery-floor">
        {minTradeEth !== null && minProfitEth !== null
          ? `Discovery floor: ≥ ${minTradeEth} ETH size · ≥ ${minProfitEth} ETH estimated net after gas`
          : "Discovery floor is not available from the API"}
      </div>
    </section>
  );
}
