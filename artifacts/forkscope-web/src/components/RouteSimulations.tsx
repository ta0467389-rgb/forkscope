import { useCallback, useEffect, useState } from "react";
import { api, errMsg } from "../lib/api";
import { CLASS_COLOR, STATUS_COLOR, fmtEth, timeAgo } from "../lib/format";
import type { Candidate } from "../types";
import { CandidateExecutionButton } from "./CandidateExecutionButton";
import { CandidateSheet } from "./CandidateSheet";

type AutomaticResult = {
  sweep_version: number;
  candidate_id: string;
  created_at: number;
  route: string;
  legs: number;
  source_block: number;
  block: number | null;
  multiplier: number;
  amount_eth: number;
  passed: boolean;
  status: string;
  net_profit_eth: number;
  profit_eth: number;
  gas_cost_eth: number;
  gas_used: number;
  reason?: string | null;
};

type AutomaticStatus = {
  enabled: boolean;
  status: string;
  sweep_version: number;
  multipliers: number[];
  routes_processed: number;
  sizes_tested: number;
  passed: number;
  failed: number;
  skipped: number;
  message?: string | null;
  last_error?: string | null;
  last_result?: { route?: string; multiplier?: number; status?: string; block?: number };
  results: AutomaticResult[];
};

type RouteSimulationState = {
  automatic: AutomaticStatus;
  automatic_multipliers: number[];
};

const Th = ({ children, right }: { children: React.ReactNode; right?: boolean }) => (
  <th className={`label-eyebrow font-normal px-2 py-2 border-r border-zinc-800 ${right ? "text-right" : "text-left"}`}>
    {children}
  </th>
);

export function RouteSimulations({ onAuthFail }: { onAuthFail: () => void }) {
  const [state, setState] = useState<RouteSimulationState | null>(null);
  const [selectedCandidate, setSelectedCandidate] = useState<Candidate | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const { data } = await api.get<RouteSimulationState>("/route-simulations");
      setState(data);
      setError("");
    } catch (cause) {
      const message = errMsg(cause);
      if (/401|unauthorized/i.test(message)) onAuthFail();
      setError(message);
    } finally {
      setLoading(false);
    }
  }, [onAuthFail]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const automatic = state?.automatic;
  const shownMultipliers = new Set(state?.automatic_multipliers || [2, 5, 10, 25, 50, 75, 100]);
  const results = (automatic?.results || []).filter((result) =>
    shownMultipliers.has(result.multiplier) && result.sweep_version === automatic?.sweep_version
  );

  return (
    <section className="border border-zinc-800 bg-zinc-950/90" data-testid="route-simulations-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 p-4">
        <div>
          <h2 className="font-display text-base md:text-lg tracking-tight">Higher-size opportunity scanner</h2>
          <p className="mt-1 max-w-3xl text-[10px] text-zinc-500">
            Execute opens the standard wallet review at the base candidate size. The multiplier is a fork simulation only; the route is refreshed and simulated again before approval.
          </p>
        </div>
        <div className="mono text-[10px] text-zinc-400" data-testid="automatic-scanner-state">
          {loading ? "Loading…" : automatic?.status ?? "idle"}
          {" · "}{automatic?.routes_processed ?? 0} routes
          {" · "}{automatic?.sizes_tested ?? 0} checks
        </div>
      </div>
      {(automatic?.last_error || automatic?.message || error) && (
        <p role="status" className="border-b border-zinc-800 px-4 py-2 mono text-[10px] text-amber-300" data-testid="route-simulation-error">
          {error || automatic?.last_error || automatic?.message}
        </p>
      )}
      <div className="overflow-auto max-h-[460px]">
        <table className="w-full text-xs" data-testid="batch-candidates-table">
          <thead className="sticky top-0 bg-zinc-900 z-10 border-b border-zinc-800">
            <tr>
              <Th>age</Th><Th>block</Th><Th>legs</Th><Th>route</Th><Th right>size ETH</Th><Th right>gross</Th><Th right>gas</Th><Th right>net ETH</Th><Th>stage</Th><Th>status / reason</Th><Th>actions</Th>
            </tr>
          </thead>
          <tbody className="mono">
            {results.map((result) => (
              <tr
                key={`${result.candidate_id}-${result.multiplier}-${result.source_block}`}
                className="border-b border-zinc-900"
                data-testid={`batch-candidate-row-${result.candidate_id}-${result.multiplier}`}
              >
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-500">{result.created_at ? timeAgo(result.created_at) : "—"}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-400">{result.block ?? "—"}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-500">{result.legs || "—"}L</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-200 whitespace-nowrap">{result.route}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-right">{fmtEth(result.amount_eth, 4)}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-right">{fmtEth(result.profit_eth)}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-right text-zinc-400">{fmtEth(result.gas_cost_eth)}</td>
                <td className={`px-2 py-1.5 border-r border-zinc-900 text-right ${result.net_profit_eth > 0 ? "text-green-500" : "text-red-400"}`}>
                  {fmtEth(result.net_profit_eth)}
                </td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-400">
                  FORK <span className="text-[#00E599]">{result.multiplier}×</span>
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <span className={STATUS_COLOR[result.passed ? "fork_validated" : result.status] || "text-zinc-400"}>
                    {result.passed ? "fork_validated" : result.status}
                  </span>
                  {result.reason && (
                    <span className={`ml-2 border px-1.5 py-0.5 text-[10px] ${CLASS_COLOR[result.status === "skipped" ? "infra" : "real"]}`}>
                      {result.reason}
                    </span>
                  )}
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  {result.passed && result.status === "landed" && (
                    <CandidateExecutionButton
                      candidateId={result.candidate_id}
                      onAuthFail={onAuthFail}
                      onCandidate={setSelectedCandidate}
                      testId={`batch-execute-${result.candidate_id}-${result.multiplier}`}
                      title="Opens the standard route review at the base candidate size."
                    />
                  )}
                </td>
              </tr>
            ))}
            {!results.length && (
              <tr>
                <td colSpan={11} className="px-4 py-10 text-zinc-600" data-testid="batch-candidates-empty">
                  {loading ? "Loading…" : "No batch results yet."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <CandidateSheet
        c={selectedCandidate}
        onClose={() => setSelectedCandidate(null)}
        onCandidateRefresh={setSelectedCandidate}
        onExecuted={() => {
          setSelectedCandidate(null);
          void refresh();
        }}
      />
    </section>
  );
}
