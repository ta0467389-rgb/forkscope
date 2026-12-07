import { useState } from "react";
import { toast } from "sonner";
import { Activity, LogOut, RefreshCw } from "lucide-react";
import { Button } from "./ui/button";
import { KillSwitch } from "./KillSwitch";
import { ModeToggle } from "./ModeToggle";
import { ConnectWalletButton } from "./BrowserWallet";
import { WalletProviderButtons } from "./WalletProviderButtons";
import { api, errMsg } from "../lib/api";
import { fmtGwei } from "../lib/format";
import { getForkValidationMetrics } from "../lib/forkValidationMetrics";
import type { ForkValidationResponse, StatusResponse } from "../types";

const Stat = ({ label, value, testid, tone, title }: { label: string; value: React.ReactNode; testid: string; tone?: string; title?: string }) => (
  <div className="px-3 border-l border-zinc-800" title={title}>
    <div className="label-eyebrow">{label}</div>
    <div data-testid={testid} className={`mono text-sm ${tone || "text-zinc-100"}`}>{value}</div>
  </div>
);

export const TopBar = ({ s, historicalForkCount, connectionError, reload, refreshSite, onLogout }: {
  s: StatusResponse | null;
  historicalForkCount?: ForkValidationResponse | null;
  connectionError?: string | null;
  reload: () => void;
  refreshSite: () => Promise<unknown[]>;
  onLogout: () => void;
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const e = s?.engine;
  const c = s?.config;
  const validationMetrics = getForkValidationMetrics(historicalForkCount);
  const lagBad = !!e?.paused;
  const cloudflareDenied = connectionError?.startsWith("Backend access denied by Cloudflare");
  const backendNotFound = connectionError?.startsWith("Backend API route not found");
  const connectionMessage = cloudflareDenied
    ? `${connectionError} Retrying automatically.`
    : backendNotFound
      ? `${connectionError} Refresh site retries; a persistent 404 requires a reachable API route.`
      : "Dashboard connection interrupted. Displayed values may be stale; retrying automatically.";
  const resume = async () => {
    try {
      await api.post("/resume");
      toast.success("Released. Mode unchanged.");
      reload();
    } catch (err) {
      toast.error(errMsg(err));
    }
  };
  const refreshDashboard = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const results = await refreshSite();
      if (results.length > 0 && results.every((result) => result === "error")) {
        toast.error("Dashboard refresh failed. Check the connection warning for details.");
      } else {
        toast.success("Dashboard data refresh requested.");
      }
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <header className="sticky top-0 z-50 border-b border-zinc-800 bg-zinc-950/90 backdrop-blur-xl" data-testid="top-bar">
      <div className="flex flex-wrap items-center gap-y-3 gap-x-4 px-4 md:px-6 py-3">
        <div className="flex items-center gap-3 mr-2">
          <span className="relative flex h-2.5 w-2.5">
            <span className={`absolute inline-flex h-full w-full rounded-full opacity-60 animate-ping ${lagBad ? "bg-red-500" : "bg-[#00E599]"}`} />
            <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${lagBad ? "bg-red-500" : "bg-[#00E599]"}`} />
          </span>
          <div>
            <div className="font-display text-sm font-bold tracking-tight">GLDNPASS-4-SIM</div>
            <div className="label-eyebrow">original scanner + opportunity finder + mainnet fork · chain {e?.chain_id ?? "—"}</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center">
          <Stat label="RPC A" value={e?.head_a ?? "—"} testid="head-a" />
          <Stat label="RPC B" value={e?.head_b ?? "—"} testid="head-b" />
          <Stat label="lag" value={e?.lag ?? "—"} testid="rpc-lag" tone={lagBad ? "text-red-400" : "text-zinc-100"} />
          <Stat label="gas next" value={`${fmtGwei(e?.gas_price_gwei)} gw`} testid="gas-price" />
          <Stat label="block ms" value={e?.last_block_ms ?? "—"} testid="block-ms" />
          <Stat label={e?.active_pools === undefined ? "pools" : "active / pools"}
            value={e?.active_pools === undefined ? e?.pools ?? "—" : `${e.active_pools} / ${e.pools ?? "—"}`}
            testid="pool-count" />
          <Stat
            label="ETH/USD · pool"
            value={typeof e?.eth_price_usd === "number" && Number.isFinite(e.eth_price_usd) && e.eth_price_usd > 0
              ? `$${e.eth_price_usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : "—"}
            testid="eth-usd-market-value"
          />
          <Stat
            label="fork passes · 10 min"
            value={`${historicalForkCount?.rolling_validated ?? 0} / ${historicalForkCount?.rolling_target ?? 10}`}
            testid="rolling-fork-validation-count"
            tone={historicalForkCount?.rolling_target_met ? "text-[#00E599]" : "text-amber-300"}
          />
          <Stat
            label={`historical ≥1 ETH net fork${validationMetrics.hasCountMismatch ? " · partial" : ""}`}
            value={`${historicalForkCount?.qualified_count ?? 0} / ${historicalForkCount?.target ?? 100}`}
            testid="target-opportunity-count"
            tone={validationMetrics.hasCountMismatch ? "text-amber-300" : "text-[#00E599]"}
            title={validationMetrics.hasCountMismatch ? "The server's validated count differs from its fresh plus archive totals; qualifying-route totals may be incomplete." : undefined}
          />
        </div>
        <div className="flex-1" />
        {(c?.halted || c?.killed || e?.paused) && (
          <div className="flex items-center gap-2" data-testid="halt-banner">
            <span className="mono text-[11px] uppercase tracking-widest text-red-400 border border-red-500/50 px-2 py-1">
              {c?.killed ? "killed" : c?.halted ? `halted: ${c?.halt_reason}` : `paused: ${e?.pause_reason}`}
            </span>
            {(c?.halted || c?.killed) && (
              <Button data-testid="resume-button" variant="outline" onClick={resume} className="rounded-none h-10 border-zinc-700 text-xs">
                Release
              </Button>
            )}
          </div>
        )}
        {c && <ModeToggle mode={c.mode} onDone={reload} />}
        <KillSwitch killed={!!c?.killed} onDone={reload} />
        <div
          className="flex flex-wrap items-center gap-2 [&_button]:border [&_button]:border-violet-700 [&_button]:bg-violet-300 [&_button]:px-3 [&_button]:py-2 [&_button]:text-xs [&_button]:font-semibold [&_button]:text-zinc-950 [&_button]:hover:bg-violet-200 [&_button]:disabled:opacity-50 [&_select]:border [&_select]:border-zinc-700 [&_select]:bg-zinc-950 [&_select]:px-2 [&_select]:py-2 [&_select]:text-xs [&_select]:text-zinc-200 [&_p]:absolute [&_p]:right-4 [&_p]:top-16 [&_p]:z-[60] [&_p]:max-w-sm [&_p]:border [&_p]:border-red-800 [&_p]:bg-zinc-950 [&_p]:p-2 [&_p]:text-xs [&_p]:text-red-300"
          data-testid="global-wallet-connect"
        >
          <ConnectWalletButton />
          <WalletProviderButtons />
        </div>
        <button
          type="button"
          onClick={() => void refreshDashboard()}
          disabled={refreshing}
          data-testid="site-refresh-button"
          aria-label="Refresh site and retry dashboard requests"
          title="Retry all dashboard data requests"
          className="flex items-center gap-2 border border-zinc-800 px-3 py-2.5 text-xs mono text-zinc-400 hover:text-[#00E599] hover:border-[#00E599]/50 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
          <span>{refreshing ? "Refreshing…" : "Refresh site"}</span>
        </button>
        <button onClick={onLogout} data-testid="logout-button" className="text-zinc-500 hover:text-white transition-colors" title="Lock console" aria-label="Lock console">
          <LogOut className="h-4 w-4" />
        </button>
      </div>
      {connectionError && (
        <div className="px-6 py-2 bg-amber-500/10 border-t border-amber-500/30 mono text-[11px] text-amber-300 flex flex-wrap items-center gap-2 break-words" data-testid="connection-warning" role="status" aria-live="polite">
          <Activity className="h-3 w-3 shrink-0" /> {connectionMessage}
        </div>
      )}
      {e?.error && (
        <div className="px-6 py-1.5 bg-orange-500/10 border-t border-orange-500/30 mono text-[11px] text-orange-300 flex items-center gap-2" data-testid="engine-error">
          <Activity className="h-3 w-3" /> worker: {e.error}
        </div>
      )}
    </header>
  );
};
