import { toast } from "sonner";
import { FlaskConical, Play } from "lucide-react";
import { Button } from "./ui/button";
import { api, errMsg } from "../lib/api";
import { getForkValidationMetrics } from "../lib/forkValidationMetrics";
import type { ForkProofResponse, ForkValidationResponse, OpportunityForkRefreshJob } from "../types";

export const ForkProof = ({ f, history, job, refreshing, refreshError, onRun, reload }: {
  f: ForkProofResponse | null;
  history: ForkValidationResponse | null;
  job: OpportunityForkRefreshJob | null;
  refreshing: boolean;
  refreshError: string;
  onRun: () => void;
  reload: () => void;
}) => {
  const metrics = getForkValidationMetrics(history);
  const run = async () => {
    try {
      await api.post("/forkproof/run");
      toast.success("Mainnet fork proof started");
      reload();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };
  const r = f?.report;
  return (
    <div data-testid="forkproof-panel">
      <section className="border border-zinc-800 bg-zinc-950/90 p-4 mb-6" data-testid="opportunity-fork-check">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="label-eyebrow">Current opportunities · latest mainnet fork</div>
            <h2 className="font-display text-lg mt-1">Confirm opportunities against current chain state</h2>
            <p className="text-xs text-zinc-500 mt-1 max-w-3xl">
              Rebuilds and simulates up to 100 unused executable routes against a local Anvil fork of the latest Ethereum mainnet block. No mainnet trade is submitted.
            </p>
          </div>
          <div className="flex gap-2">
            <Button data-testid="opportunity-fork-run" disabled={!history?.fork_available || refreshing} onClick={onRun} className="rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa]">
              <Play className="h-4 w-4 mr-2" /> {refreshing ? "Fork-checking…" : "Fork-check opportunities"}
            </Button>
          </div>
        </div>
        {!history?.fork_available && <p className="mono text-xs text-amber-400 mt-3">Local Anvil is unavailable; opportunity fork checks cannot run.</p>}
        {metrics.hasCountMismatch && (
          <div className="mt-4 border border-amber-700/60 bg-amber-950/20 p-3 text-xs text-amber-200" role="status" data-testid="fork-validation-integrity-warning">
            <strong>Validation summary is incomplete.</strong>{" "}
            The reported landed count ({metrics.reportedValidated?.toLocaleString()}) does not match the fresh plus archive counts ({metrics.landedTotal?.toLocaleString()}).
            Qualified-route and profit-tier totals may be partial. Candidate discovery and the opportunity list are unchanged.
          </div>
        )}
        <div className="mt-5 border border-zinc-800 bg-zinc-900/40 p-3" data-testid="rolling-fork-validation-goal">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <div className="label-eyebrow">Automatic validation · rolling 10 minutes</div>
              <div className={`mono text-xl ${history?.rolling_target_met ? "text-[#00E599]" : "text-amber-300"}`}>
                {history?.rolling_validated ?? 0} / {history?.rolling_target ?? 10} unique routes confirmed
              </div>
            </div>
            <div className="mono text-[11px] text-zinc-500">
              {history?.rolling_checks ?? 0} fork checks · {history?.rolling_shortfall ?? 10} to target
            </div>
          </div>
          <p className="text-[11px] text-zinc-500 mt-2">
            The scanner keeps checking new candidates automatically. Only landed fork routes above the configured net-profit floor count; market conditions and RPC availability can prevent the target from being met.
          </p>
        </div>
        {refreshError && <p className="mono text-xs text-amber-300 mt-3" role="alert">{refreshError}</p>}
        {job && (
          <div className="mt-5 space-y-2" data-testid="opportunity-fork-progress">
            <div className="flex flex-wrap gap-x-4 gap-y-1 mono text-[11px]">
              <span>{job.status === "completed" ? "Fork check complete" : job.status === "failed" ? "Fork check stopped" : "Checking current opportunities"}</span>
              <span>{job.completed}/{job.total}</span>
              <span className="text-green-400">confirmed {job.confirmed}</span>
              <span className="text-red-300">rejected {job.rejected}</span>
              <span className="text-amber-300">unconfirmed {job.unconfirmed}</span>
            </div>
            <p className="text-[11px] text-zinc-500">
              Only a landed route above the configured net-profit floor is confirmed. Rejected and unavailable checks do not count; no mainnet trade is sent.
            </p>
            {job.last_result && (
              <p className="mono break-all text-[10px] text-zinc-300" role="status">
                Latest: {job.last_result.route || "route"} · {job.last_result.status}
                {job.last_result.reason ? ` · ${job.last_result.reason}` : ""}
                {job.last_result.block ? ` · block ${job.last_result.block}` : ""}
              </p>
            )}
            {job.results?.some((result) => result.status !== "confirmed") && (
              <div className="max-h-36 overflow-auto border border-zinc-800">
                {job.results.filter((result) => result.status !== "confirmed").map((result, index) => (
                  <div key={`${result.candidate_id}-${index}`} className="border-b border-zinc-900 px-2 py-1 mono text-[10px]">
                    <span className={result.status === "rejected" ? "text-red-300" : "text-amber-300"}>{result.status}</span>
                    <span className="ml-2 text-zinc-300">{result.route || result.candidate_id}</span>
                    <span className="ml-2 text-zinc-500">{result.detail || result.reason || "No confirmation details"}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-5">
          <div>
            <div className="label-eyebrow">landed candidates · all records</div>
            <div className="mono text-xl" data-testid="landed-route-count">
              {metrics.landedTotal?.toLocaleString() ?? "—"}
            </div>
            {metrics.hasCompleteBreakdown && (
              <div className="mono text-[10px] text-zinc-500">
                {metrics.freshValidated?.toLocaleString()} fresh · {metrics.historicalValidated?.toLocaleString()} archive
              </div>
            )}
          </div>
          <div><div className="label-eyebrow">historical qualifying routes{metrics.hasCountMismatch ? " · partial" : ""}</div><div className={`mono text-xl ${metrics.hasCountMismatch ? "text-amber-300" : "text-[#00E599]"}`} data-testid="qualified-route-count">{history?.qualified_count ?? 0} / {history?.target ?? 100}</div></div>
          <div><div className="label-eyebrow">historical shortfall{metrics.hasCountMismatch ? " · partial" : ""}</div><div className="mono text-xl">{history?.shortfall ?? history?.target ?? 100}</div></div>
          <div><div className="label-eyebrow">latest historical evidence</div><div className="mono text-sm mt-1">{history?.latest_evidence?.block ?? "—"}</div></div>
        </div>
        {history?.profit_tiers && (
          <div className="mt-4" data-testid="stored-fork-profit-tiers">
            <div className="label-eyebrow mb-2">
              Stored landed routes by corrected economic net after gas{metrics.hasCountMismatch ? " · partial summary" : ""}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              {history.profit_tiers.map((tier) => (
                <div key={tier.threshold_eth} className="border border-zinc-800 bg-zinc-950/70 p-3">
                  <div className="label-eyebrow">≥ {tier.threshold_eth.toLocaleString()} ETH</div>
                  <div className="mono mt-1 text-lg text-zinc-100">{tier.validated_routes} routes</div>
                </div>
              ))}
            </div>
            <p className="text-[10px] text-zinc-500 mt-2">
              {metrics.hasCountMismatch
                ? "These aggregate tiers may omit routes while the validation summary is inconsistent. Values use corrected economic net after gas; fork results remain simulated evidence, not realized profit."
                : "Counts use corrected economic net after gas. S1 estimates and unlanded routes do not count; fork results are not realized profit."}
            </p>
          </div>
        )}
        {history?.latest_evidence && <p className="mono text-[11px] text-zinc-400 mt-2" data-testid="latest-route-evidence">
          Latest qualifying evidence: {history.latest_evidence.route || history.latest_evidence.candidate_id} · {history.latest_evidence.net_profit_eth?.toFixed(6) ?? "unpriced"} economic ETH net after gas · block {history.latest_evidence.block ?? "—"}
        </p>}
        <p className="text-[11px] text-zinc-500 mt-3" data-testid="simulated-profit-disclaimer">
          {history?.disclaimer || "Fork simulations are historical local test results, not realized or guaranteed earnings."}
        </p>
      </section>
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <Button data-testid="forkproof-run-button" disabled={f?.running} onClick={() => void run()} className="rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa]">
          <FlaskConical className="h-4 w-4 mr-2" /> {f?.running ? "Replaying on Anvil…" : "Run mainnet fork proof"}
        </Button>
        {r && (
          <span data-testid="forkproof-result" className={`mono text-sm border px-2 py-1 ${r.passed ? "text-green-500 border-green-500/50" : "text-red-400 border-red-500/50"}`}>
            {r.passed ? "PASSED" : "NO QUALIFYING ROUTE"} · best net {r.net_change_eth?.toFixed(6) ?? "—"} ETH · {r.created_at ? new Date(r.created_at).toLocaleString() : "—"}
          </span>
        )}
      </div>
      <p className="text-xs text-zinc-500 mb-4 max-w-3xl">
        Replays up to 100 distinct stored 2–6 hop scanner routes against the latest available Ethereum mainnet state on local Anvil. Pool reserves are not altered, no synthetic price gap is created, and no mainnet transaction is sent. A route counts only when the forked execution lands and clears the configured net-profit floor.
      </p>
      {r?.profit_tiers && (
        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" data-testid="forkproof-profit-tiers">
          {r.profit_tiers.map((tier) => (
            <div key={tier.threshold_eth} className="border border-zinc-800 bg-zinc-950/70 p-3">
              <div className="label-eyebrow">≥ {tier.threshold_eth.toLocaleString()} ETH economic net</div>
              <div className="mono mt-1 text-lg text-zinc-100">{tier.validated_routes} routes</div>
            </div>
          ))}
        </div>
      )}
      {r?.error && <div className="mono text-xs text-red-400 mb-3" data-testid="forkproof-error">{r.error}</div>}
      {r?.steps?.map((s, i) => (
        <details key={i} className="border-b border-zinc-900 py-2">
          <summary className="mono text-xs cursor-pointer text-zinc-200">{i + 1}. {s.step}</summary>
          <pre className="mono text-[11px] text-zinc-400 bg-zinc-900 p-3 mt-2 overflow-auto max-h-72">{JSON.stringify(s, null, 2)}</pre>
        </details>
      ))}
    </div>
  );
};
