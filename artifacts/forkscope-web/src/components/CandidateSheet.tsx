import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "./ui/sheet";
import { Button } from "./ui/button";
import { api, errMsg } from "../lib/api";
import { CLASS_COLOR, fmtEth } from "../lib/format";
import type { AutoExecutionOutcome } from "../lib/autoExecution";
import type { Candidate } from "../types";
import { WalletExecution } from "./WalletExecution";

const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div className="flex justify-between gap-4 py-1.5 border-b border-zinc-900">
    <span className="label-eyebrow">{k}</span>
    <span className="mono text-xs text-zinc-100 text-right break-all">{v}</span>
  </div>
);

const Block = ({ title, data, testid }: { title: string; data: any; testid: string }) =>
  data ? (
    <details className="mt-3 border border-zinc-800 bg-zinc-950/50">
      <summary className="cursor-pointer list-none px-3 py-2 label-eyebrow">
        {title} · view diagnostic data
      </summary>
      <pre data-testid={testid} className="mono text-[11px] border-t border-zinc-800 p-3 overflow-auto max-h-64 text-zinc-300">
        {JSON.stringify(data, null, 2)}
      </pre>
    </details>
  ) : null;

type RefreshJob = {
  job_id: string;
  candidate_id: string;
  status: "queued" | "running" | "completed" | "failed";
  ready: boolean;
  preflight_available?: boolean;
  proof_reused?: boolean;
  candidate?: Candidate;
  error?: string | null;
};

export const CandidateSheet = ({ c, executorAddress, onClose, onExecuted, onCandidateRefresh, routeTokensDialogRequested = false, autoExecutionRequested = false, onAutoExecutionResult }: {
  c: Candidate | null;
  executorAddress?: string;
  onClose: () => void;
  onExecuted?: () => void;
  onCandidateRefresh?: (candidate: Candidate) => void;
  routeTokensDialogRequested?: boolean;
  autoExecutionRequested?: boolean;
  onAutoExecutionResult?: (
    candidateId: string,
    outcome: AutoExecutionOutcome,
    detail?: string,
  ) => void;
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState("");
  const [refreshedCandidateId, setRefreshedCandidateId] = useState<string | null>(null);
  const [historicalProofFallback, setHistoricalProofFallback] = useState(false);
  const refreshCallback = useRef(onCandidateRefresh);
  const autoResultCallback = useRef(onAutoExecutionResult);
  const autoRequestedRef = useRef(autoExecutionRequested);
  const activeCandidateId = useRef<string | null>(null);
  refreshCallback.current = onCandidateRefresh;
  autoResultCallback.current = onAutoExecutionResult;
  autoRequestedRef.current = autoExecutionRequested;

  const refreshProof = useCallback(async (candidateId: string) => {
    const startedAt = Date.now();
    setRefreshing(true);
    setRefreshedCandidateId(null);
    setHistoricalProofFallback(false);
    setRefreshStatus("Starting a latest-block fork proof…");
    try {
      const { data: queued } = await api.post<RefreshJob>(`/candidates/${candidateId}/refresh-fork`, {});
      if (activeCandidateId.current !== candidateId) return;
      let job = queued;
      while (activeCandidateId.current === candidateId) {
        if (job.status === "completed" && job.candidate) {
          refreshCallback.current?.(job.candidate);
          const preflightAvailable = job.preflight_available ?? job.ready;
          if (preflightAvailable) setRefreshedCandidateId(candidateId);
          setHistoricalProofFallback(!job.ready && preflightAvailable);
          const revalidation = job.candidate.revalidation;
            const scannerProof = job.candidate.scanner_proof || {};
            const originalFork = scannerProof.fork || {};
            const originalPassed = originalFork.passed === true && originalFork.status === "landed";
          const couldNotConfirm = ["stale", "fork_failed"].includes(job.candidate.status)
            || ["not_replayable", "failed"].includes(revalidation?.status);
          const failureDetail = revalidation?.detail
            || job.candidate.detail
            || job.candidate.reason
            || "fork or RPC validation was unavailable";
          setRefreshStatus(job.ready
            ? job.proof_reused
              ? `Recent landed fork proof reused at block ${job.candidate.fork?.block ?? job.candidate.block}.`
              : `Latest-block fork passed at block ${job.candidate.fork?.block ?? job.candidate.block}.`
            : preflightAvailable
              ? `The latest recheck was unavailable (${failureDetail}). The original landed proof is retained; exact current executor simulation and gas estimate must pass before execution.`
            : couldNotConfirm
              ? originalPassed
                ? `Original scanner fork passed at block ${originalFork.block ?? scannerProof.block}; the latest check is unavailable: ${failureDetail}. Execution remains blocked until current preflight passes.`
                : `Could not confirm this route on a latest-block fork: ${failureDetail}. This is not a confirmed unprofitable result.`
              : `Latest-block fork did not pass: ${job.candidate.detail || job.candidate.reason || "route is not currently profitable"}.`);
          if (!preflightAvailable && autoRequestedRef.current) {
            autoResultCallback.current?.(
              candidateId,
              "blocked",
              job.candidate.detail || job.candidate.reason || "Fresh route proof was not confirmed.",
            );
          }
          if (job.ready) toast.success("Latest-block fork proof refreshed.");
          else if (preflightAvailable) {
            toast.warning("Latest fork recheck unavailable; current exact executor preflight will decide readiness.");
          }
          else if (couldNotConfirm) {
            toast.warning(originalPassed
                ? "The original scanner proof is preserved; current execution remains blocked."
                : "The route could not be confirmed; this is not a profitability rejection.");
          } else toast.error("This route did not pass the latest-block fork check.");
          break;
        }
        if (job.status === "failed") {
          setRefreshStatus(`Could not refresh the fork proof: ${job.error || "refresh failed"}`);
          if (autoRequestedRef.current) {
            autoResultCallback.current?.(candidateId, "blocked", job.error || "Fork proof refresh failed.");
          }
          toast.error(job.error || "Candidate refresh failed.");
          break;
        }

        const elapsed = Date.now() - startedAt;
        setRefreshStatus(elapsed >= 5000
          ? "Still checking in the background. This route will not be marked live until its fork proof passes."
          : "Checking the route against the latest Ethereum block on a local fork…");
        await new Promise((resolve) => window.setTimeout(resolve, elapsed >= 5000 ? 1000 : 300));
        if (activeCandidateId.current !== candidateId) break;
        const { data: latest } = await api.get<RefreshJob>(`/candidate-refresh-jobs/${job.job_id}`);
        job = latest;
      }
    } catch (error) {
      if (activeCandidateId.current !== candidateId) return;
      const message = errMsg(error);
      setRefreshStatus(`Could not refresh the fork proof: ${message}`);
      if (autoRequestedRef.current) {
        autoResultCallback.current?.(candidateId, "blocked", message);
      }
      toast.error(message);
    } finally {
      if (activeCandidateId.current === candidateId) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    activeCandidateId.current = c?.id || null;
    setRefreshStatus("");
    setHistoricalProofFallback(false);
    if (c) void refreshProof(c.id);
    return () => {
      if (activeCandidateId.current === c?.id) activeCandidateId.current = null;
    };
  }, [c?.id, refreshProof]);

  const fork = c ? (c.fork || c.sim?.fork || c.scanner_proof?.fork) : null;
  const forkPassed = fork?.passed === true && fork?.status === "landed";
  const alreadyUsed = ["submitted", "landed", "reverted"].includes(c?.wallet_execution?.status || "");
  const eligible = !!c
    && c.status === "fork_validated"
    && forkPassed
    && !alreadyUsed
    && refreshedCandidateId === c.id
    && !refreshing;
  const routeTokenAddresses = [...new Set((c?.pools || [])
    .flatMap((pool: any) => [pool.token_in, pool.token_out])
    .map((token: any) => typeof token === "string" ? token : token?.address)
    .filter((address: unknown): address is string => typeof address === "string" && address.length > 0)
    .map((address: string) => address.toLowerCase()))];

  return (
    <Sheet open={!!c} onOpenChange={(o: boolean) => !o && onClose()}>
      <SheetContent className="w-full sm:max-w-xl bg-zinc-950 border-zinc-800 overflow-y-auto" data-testid="candidate-sheet">
        {c && (
          <>
            <SheetHeader>
              <div className="flex items-center justify-between gap-3">
                <SheetTitle className="font-display text-base tracking-tight text-left">{c.route}</SheetTitle>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={refreshing}
                  onClick={() => {
                    setRefreshedCandidateId(null);
                    void refreshProof(c.id);
                  }}
                  data-testid="refresh-candidate-proof"
                >
                  {refreshing ? (refreshStatus.startsWith("Still checking") ? "Still checking…" : "Checking…") : "Refresh proof"}
                </Button>
              </div>
            </SheetHeader>
            <div className="mt-3 mono text-[10px] text-zinc-500">
              Refresh estimates swap floors from local pool state, then validates the route on a latest-block mainnet fork. The fork is the profitability check; no mainnet transaction is sent.
            </div>
            {refreshStatus && (
              <div className="mt-3 border border-zinc-800 p-2 mono text-[11px] text-zinc-300" role="status" data-testid="candidate-refresh-status">
                {refreshStatus}
              </div>
            )}
            {c.reason && (
              <div className={`mt-4 border p-3 ${CLASS_COLOR[c.reason_class || "real"]}`} data-testid="candidate-sheet-reason">
                <div className="mono text-xs">{c.rejected_stage} · {c.reason} · class {c.reason_class}</div>
                {c.detail && <div className="mono text-[11px] mt-1 text-zinc-400">{c.detail}</div>}
              </div>
            )}
            <div className="mt-4">
              <Row k="block" v={c.block} />
              <Row k="status" v={c.status} />
              {c.scanner_proof?.fork && (
                <Row
                  k="original scanner proof"
                  v={`${c.scanner_proof.fork.status} · block ${c.scanner_proof.fork.block ?? c.scanner_proof.block}`}
                />
              )}
              {c.revalidation?.status && (
                <Row
                  k="latest route check"
                  v={`${c.revalidation.status}${c.revalidation.checked_block ? ` · block ${c.revalidation.checked_block}` : ""}`}
                />
              )}
              <Row k="stage reached" v={c.stage_reached} />
              {c.status === "simulated" && c.execution?.mode === "observe" && (
                <Row k="live readiness" v={c.execution.live_ready ? "Executor ready; not submitted in observe mode" : c.execution.readiness || "Executor not ready"} />
              )}
              {c.status === "simulation_pending" && (
                <Row k="fork status" v="Awaiting mainnet fork validation; not yet executable" />
              )}
              <Row k="size" v={`${fmtEth(c.amount_in_eth)} WETH`} />
              <Row k="S1 gross (local math)" v={fmtEth(c.gross_eth)} />
              <Row k="S1 gas units (heuristic)" v={c.gas_units_est ?? "—"} />
              <Row k="gas price (buffered)" v={`${c.gas_price_gwei?.toFixed(4) ?? "—"} gwei`} />
              <Row k="Corrected economic size ETH" v={fmtEth(c.economic_amount_in_eth)} />
              <Row k="Corrected ETH per token" v={c.economic_price_eth_per_token == null ? "—" : c.economic_price_eth_per_token.toExponential(6)} />
              <Row k="Corrected economic gross ETH" v={fmtEth(c.economic_gross_profit_eth)} />
              <Row k="Corrected economic gas ETH" v={fmtEth(c.economic_gas_cost_eth)} />
              <Row k="Corrected economic net after gas" v={fmtEth(c.economic_net_profit_eth)} />
              <Row k="Raw scanner size ETH" v={fmtEth(c.amount_in_eth)} />
              <Row k="Raw scanner gross ETH" v={fmtEth(c.gross_eth)} />
              <Row k="Raw scanner gas ETH" v={fmtEth(c.gas_cost_eth)} />
              <Row k="Raw scanner net ETH" v={fmtEth(c.net_eth)} />
              {c.fork?.net_profit_eth !== undefined && (
                <Row k="Raw fork scanner net ETH" v={fmtEth(c.fork.net_profit_eth)} />
              )}
              {c.sim?.profit_eth !== undefined && <Row k="Fork validation profit" v={fmtEth(c.sim.profit_eth)} />}
              {c.sim?.gas_used !== undefined && <Row k="Fork measured gas" v={c.sim.gas_used} />}
              {c.sim?.net_eth !== undefined && <Row k="Fork net ETH" v={fmtEth(c.sim.net_eth)} />}
              {c.quote?.diff_bps !== undefined && <Row k="Fork quote detail" v={`${Number(c.quote.diff_bps).toFixed(4)} bps`} />}
              {(c.pools || []).map((p, i) => (
                <Row key={p.address} k={`leg ${i + 1}`} v={`${p.dex} ${p.kind === "v3" ? p.fee : ""} ${p.address}`} />
              ))}
            </div>
            <Block title="original scanner fork proof" data={c.scanner_proof} testid="candidate-sheet-original-proof" />
            <Block title="latest route revalidation" data={c.revalidation} testid="candidate-sheet-revalidation" />
            <Block title="current fork validation" data={c.sim} testid="candidate-sheet-sim" />
            <Block title="original local pool estimate" data={c.scanner_proof?.quote || c.quote} testid="candidate-sheet-quote" />
            <Block title="execution" data={c.execution} testid="candidate-sheet-execution" />
            <WalletExecution
              candidateId={c.id}
              route={c.route}
              routeTokenAddresses={routeTokenAddresses}
              executorAddress={executorAddress}
              previousExecution={c.wallet_execution}
              eligible={eligible}
              historicalProofFallback={historicalProofFallback}
              routeTokensDialogRequested={routeTokensDialogRequested}
              autoExecute={autoExecutionRequested}
              onAutoExecutionResult={onAutoExecutionResult}
              onExecuted={() => onExecuted?.()}
            />
          </>
        )}
      </SheetContent>
    </Sheet>
  );
};
