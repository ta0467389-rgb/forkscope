import { useEffect, useRef, useState } from "react";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { Button } from "./ui/button";
import { CandidateSheet } from "./CandidateSheet";
import { usePoll } from "../lib/usePoll";
import { CLASS_COLOR, STATUS_COLOR, fmtEth, timeAgo } from "../lib/format";
import { advanceAutoRun, type AutoRunState } from "../lib/autoExecution";
import { useBrowserWallet } from "./BrowserWallet";
import type { Candidate, StatusResponse } from "../types";

const VIEWS = [
  { id: "live", label: "Live fork passed" },
  { id: "interesting", label: "All landed proofs" },
  { id: "stage2plus", label: "Fork candidates" },
  { id: "executable", label: "Executable" },
  { id: "all", label: "All (incl. no-gap)" },
];

const Th = ({ children, right }: { children: React.ReactNode; right?: boolean }) => (
  <th className={`label-eyebrow font-normal px-2 py-2 border-r border-zinc-800 ${right ? "text-right" : "text-left"}`}>{children}</th>
);

const canOpenExecution = (candidate: Candidate) => {
  const fork = candidate.fork || candidate.sim?.fork;
  const used = ["submitted", "landed", "reverted"].includes(candidate.wallet_execution?.status || "");
  return ["fork_validated", "executable"].includes(candidate.status)
    && fork?.passed === true
    && fork?.status === "landed"
    && !candidate.historical
    && !used;
};

const canQueueAutoExecution = (candidate: Candidate) => canOpenExecution(candidate);

const displayValue = (corrected: number | null | undefined, raw: number | null | undefined) => {
  if (typeof corrected === "number" && Number.isFinite(corrected)) return fmtEth(corrected);
  if (typeof raw === "number" && Number.isFinite(raw)) return `${fmtEth(raw)}*`;
  return "Unavailable";
};

const forkValidatedNet = (candidate: Candidate): number | null => {
  const fork = candidate.fork || candidate.sim?.fork;
  const validated = fork?.passed === true && fork?.status === "landed";
  if (!validated) return null;
  if (typeof candidate.economic_net_profit_eth === "number" && Number.isFinite(candidate.economic_net_profit_eth)) {
    return candidate.economic_net_profit_eth;
  }
  return typeof fork?.net_profit_eth === "number" && Number.isFinite(fork.net_profit_eth)
    ? fork.net_profit_eth
    : null;
};

export const CandidatesTable = ({ onAuthFail, status, freshValidationCursor }: {
  onAuthFail: () => void;
  status: StatusResponse | null;
  freshValidationCursor?: string;
}) => {
  const [view, setView] = useState("live");
  const [legFilter, setLegFilter] = useState(0);
  const [routeTypeFilter, setRouteTypeFilter] = useState<"all" | "v3_to_v2">("all");
  const [sel, setSel] = useState<Candidate | null>(null);
  const [routeTokenSetupCandidateId, setRouteTokenSetupCandidateId] = useState<string | null>(null);
  const [refreshingCandidates, setRefreshingCandidates] = useState(false);
  const [autoRunCount, setAutoRunCount] = useState<1 | 3 | 5>(1);
  const [autoRun, setAutoRun] = useState<AutoRunState | null>(null);
  const wallet = useBrowserWallet();
  const legParam = legFilter ? `&legs=${legFilter}` : "";
  const candidateLimit = view === "executable" ? 500 : 100;
  const { data, reload } = usePoll<Candidate[]>(`/candidates?view=${view}&limit=${candidateLimit}${legParam}`, 5000, onAuthFail);
  const visibleData = data || [];
  const seen = useRef<Set<string>>(new Set());
  const refreshMarkers = useRef<{ scanBlock?: number; validation?: string }>({});
  const scanBlock = status?.engine.scanner?.last_scan_block;
  useEffect(() => {
    const previous = refreshMarkers.current;
    const scanAdvanced = typeof scanBlock === "number" && previous.scanBlock !== scanBlock;
    const forkValidationAdvanced = Boolean(
      freshValidationCursor
      && previous.validation !== freshValidationCursor,
    );
    refreshMarkers.current = {
      scanBlock: typeof scanBlock === "number" ? scanBlock : previous.scanBlock,
      validation: freshValidationCursor || previous.validation,
    };
    if (scanAdvanced || forkValidationAdvanced) void reload();
  }, [scanBlock, freshValidationCursor, reload]);
  const filteredRows = visibleData.filter((candidate) => {
    if (legFilter && (candidate.legs || 0) !== legFilter) return false;
    if (routeTypeFilter === "v3_to_v2") {
      return candidate.legs === 2
        && candidate.pools?.length === 2
        && candidate.pools[0]?.kind === "v3"
        && candidate.pools[1]?.kind === "v2";
    }
    return true;
  });
  const routeKeys = new Set<string>();
  const rows = view === "executable"
    ? filteredRows.filter((candidate) => {
      const pools = Array.isArray(candidate.pools) ? candidate.pools : [];
      const key = pools.length
        ? JSON.stringify(pools.map((pool: any) => [
          String(pool.address || "").toLowerCase(),
          String(pool.token_in || "").toLowerCase(),
          String(pool.token_out || "").toLowerCase(),
          Number(pool.fee || 0),
        ]))
        : candidate.route.toLowerCase();
      if (routeKeys.has(key)) return false;
      routeKeys.add(key);
      return true;
    }).slice(0, 100)
    : filteredRows;
  const autoQueueableRows = rows.filter(canQueueAutoExecution);
  const autoRunCandidateId = autoRun?.status === "running" ? autoRun.queue[autoRun.index] : null;
  const fresh = new Set(rows.filter((r) => !seen.current.has(r.id)).map((r) => r.id));
  rows.forEach((r) => seen.current.add(r.id));
  useEffect(() => {
    if (!sel || !visibleData.length) return;
    const updated = visibleData.find((candidate) => candidate.id === sel.id);
    if (updated) setSel(updated);
  }, [visibleData, sel?.id]);

  const refreshCandidates = async () => {
    setRefreshingCandidates(true);
    try {
      await reload();
    } finally {
      setRefreshingCandidates(false);
    }
  };

  const startAutoRun = () => {
    if (!wallet.address || !wallet.provider) {
      setAutoRun({
        queue: [],
        index: 0,
        status: "stopped",
        message: "Connect the owner wallet before starting auto-run.",
      });
      return;
    }
    const queue = autoQueueableRows.slice(0, autoRunCount).map((candidate) => candidate.id);
    if (!queue.length) return;
    const first = autoQueueableRows.find((candidate) => candidate.id === queue[0]);
    if (!first) return;
    setAutoRun({
      queue,
      index: 0,
      status: "running",
      message: `Preparing route 1 of ${queue.length}; each trade opens a separate wallet approval prompt.`,
    });
    setRouteTokenSetupCandidateId(null);
    setSel(first);
  };

  const stopAutoRun = () => {
    setAutoRun((current) => current?.status === "running"
      ? {
        ...current,
        status: "stopped",
        message: "Auto-run stopped. Resolve any wallet prompt already open; no later route will be prepared.",
      }
      : current);
  };

  const handleAutoExecutionResult = (
    candidateId: string,
    outcome: Parameters<typeof advanceAutoRun>[2],
    detail?: string,
  ) => {
    if (!autoRun || autoRun.status !== "running") return;
    const next = advanceAutoRun(autoRun, candidateId, outcome, detail);
    if (!next || next === autoRun) return;
    setAutoRun(next);
    if (next.status === "running") {
      const nextCandidate = data?.find((candidate) => candidate.id === next.queue[next.index]);
      setSel(nextCandidate || null);
    } else {
      setSel(null);
    }
  };

  return (
    <section className="border border-zinc-800 bg-zinc-950/90" data-testid="candidates-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-zinc-800">
        <div>
          <h2 className="font-display text-base md:text-lg tracking-tight">Fork-validated opportunities</h2>
          <div className="label-eyebrow mt-1" data-testid="historical-proof-notice">Imported historical proofs + fresh local fork checks · click a row for latest-block proof and execution</div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={refreshingCandidates}
          onClick={() => void refreshCandidates()}
          data-testid="refresh-candidates"
        >
          {refreshingCandidates ? "Refreshing…" : "Refresh candidates"}
        </Button>
        <div className="flex items-center gap-1 border border-zinc-800 px-2 py-1.5" data-testid="leg-filter">
          <span className="label-eyebrow mr-1">legs</span>
          {[0, 2, 3, 4, 5, 6].map((n) => (
            <button
              key={n}
              data-testid={`leg-filter-${n}`}
              onClick={() => {
                setLegFilter(n);
                if (n !== 0 && n !== 2) setRouteTypeFilter("all");
              }}
              className={`mono text-[11px] px-2 py-0.5 transition-colors ${legFilter === n ? "bg-[#00E599] text-zinc-950" : "text-zinc-400 hover:text-white"}`}
            >
              {n === 0 ? "all" : `${n}L`}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 border border-zinc-800 px-2 py-1.5" data-testid="route-type-filter">
          <span className="label-eyebrow mr-1">route type</span>
          {([
            ["all", "all types"],
            ["v3_to_v2", "V3 → V2"],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              data-testid={`route-type-filter-${value}`}
              aria-pressed={routeTypeFilter === value}
              onClick={() => {
                setRouteTypeFilter(value);
                if (value === "v3_to_v2") setLegFilter(2);
              }}
              className={`mono text-[11px] px-2 py-0.5 transition-colors ${routeTypeFilter === value ? "bg-[#00E599] text-zinc-950" : "text-zinc-400 hover:text-white"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <Tabs value={view} onValueChange={setView}>
          <TabsList className="rounded-none bg-zinc-900 border border-zinc-800">
            {VIEWS.map((v) => (
              <TabsTrigger key={v.id} value={v.id} data-testid={`candidates-view-${v.id}`} className="rounded-none mono text-[11px] uppercase tracking-wider">
                {v.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      {view === "executable" && (
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950 px-4 py-3" data-testid="auto-execution-controls">
          <span className="label-eyebrow">Auto-run · each trade needs wallet approval</span>
          <label className="mono text-[11px] text-zinc-400" htmlFor="auto-run-count">routes</label>
          <select
            id="auto-run-count"
            data-testid="auto-run-count"
            value={autoRunCount}
            disabled={autoRun?.status === "running"}
            onChange={(event) => setAutoRunCount(Number(event.target.value) as 1 | 3 | 5)}
            className="h-8 border border-zinc-700 bg-zinc-900 px-2 mono text-[11px] text-zinc-200"
          >
            {[1, 3, 5].map((count) => <option key={count} value={count}>{count}</option>)}
          </select>
          {autoRun?.status === "running" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="stop-auto-run"
              onClick={stopAutoRun}
              className="rounded-none border-amber-700 text-amber-300"
            >
              Stop auto-run
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="start-auto-run"
              disabled={!autoQueueableRows.length}
              onClick={startAutoRun}
              className="rounded-none border-amber-700 text-amber-300"
            >
              Start auto-run
            </Button>
          )}
          <span className="mono text-[10px] text-zinc-500">
            Auto-run refreshes each fork proof and preflight, then opens one wallet prompt at a time. It stops after any route that does not land.
          </span>
          {autoRun?.message && (
            <span className="mono w-full text-[10px] text-zinc-300" role="status" data-testid="auto-run-status">
              {autoRun.message}
            </span>
          )}
        </div>
      )}
      <div className="px-4 py-2 border-b border-zinc-800 text-[10px] text-zinc-500 mono" role="status" data-testid="scanner-value-basis-notice">
        Size, gross, and gas use corrected values when available; * marks their raw scanner/fork fallback. Net ETH is shown only for a landed, passed fork validation, preferring corrected economics and never using scanner estimates. Unavailable values are never inferred.
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 px-4 py-3 border-b border-zinc-800" data-testid="route-depth-counts">
        {[2, 3, 4, 5, 6].map((depth) => {
          const counts = status?.engine.route_depth_stats?.[String(depth)];
          return (
            <div key={depth} className="border border-zinc-800 px-2 py-1.5 mono text-[10px]" data-testid={`route-depth-${depth}`}>
              <div className="text-zinc-200">{depth}-leg</div>
              <div className="text-zinc-500">loops {counts?.loops_found ?? 0}</div>
              <div className="text-zinc-500">candidates {counts?.candidates ?? 0}</div>
              <div className="text-zinc-500">fork checks {counts?.fork_checks ?? 0}</div>
            </div>
          );
        })}
        <div className="col-span-full text-[10px] text-zinc-600 mono">Counts are from the latest completed scan, not lifetime totals.</div>
      </div>
      <div className="overflow-auto max-h-[460px]">
        <table className="w-full text-xs" data-testid="candidates-table">
          <thead className="sticky top-0 bg-zinc-900 z-10 border-b border-zinc-800">
            <tr>
              <Th>age</Th><Th>block</Th><Th>legs</Th><Th>route</Th><Th right>size ETH</Th><Th right>gross</Th><Th right>gas</Th><Th right>net ETH</Th><Th>stage</Th><Th>status / reason</Th><Th>actions</Th>
            </tr>
          </thead>
          <tbody className="mono">
            {rows.map((c, rowIndex) => (
              <tr
                key={`${c.id}-${c.created_at}-${c.block}-${rowIndex}`}
                data-testid={`candidate-row-${c.id}-${rowIndex}`}
                onClick={() => {
                  if (autoRun?.status === "running" && c.id !== autoRunCandidateId) return;
                  setRouteTokenSetupCandidateId(null);
                  setSel(c);
                }}
                className={`border-b border-zinc-900 cursor-pointer hover:bg-zinc-800/50 transition-colors ${fresh.has(c.id) ? "row-new" : ""}`}
              >
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-500">{timeAgo(c.created_at)}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-400">{c.block}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-500">{c.legs || "—"}L</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-200 whitespace-nowrap">{c.route}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-right" title="Corrected economic size; * is the raw scanner estimate.">{displayValue(c.economic_amount_in_eth, c.amount_in_eth)}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-right" title="Corrected economic gross profit; * is the recorded raw scanner/fork value.">{displayValue(c.economic_gross_profit_eth, c.fork?.profit_eth ?? c.gross_eth)}</td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-right text-zinc-400" title="Corrected or fork-measured gas cost; * is the recorded raw value.">{displayValue(c.economic_gas_cost_eth, c.fork?.gas_cost_eth ?? c.gas_cost_eth)}</td>
                <td
                  className={`px-2 py-1.5 border-r border-zinc-900 text-right ${(forkValidatedNet(c) ?? 0) > 0 ? "text-green-500" : "text-red-400"}`}
                  title={forkValidatedNet(c) === null
                    ? "Unavailable: no passed landed fork validation."
                    : "Fork-validated net profit after gas; corrected economic net is preferred when available."}
                >
                  {forkValidatedNet(c) === null ? "Unavailable" : fmtEth(forkValidatedNet(c)!)}
                </td>
                <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-400">{c.stage_reached}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <span className={STATUS_COLOR[c.status] || "text-zinc-400"}>{c.status}</span>
                  {c.reason && (
                    <span className={`ml-2 border px-1.5 py-0.5 text-[10px] ${CLASS_COLOR[c.reason_class || "real"]}`}>{c.reason}</span>
                  )}
                  {view === "executable" && c.revalidation?.status && c.revalidation.status !== "passed" && (
                    <span className="ml-2 border border-amber-800 px-1.5 py-0.5 text-[10px] text-amber-300">
                      latest check: {c.revalidation.status}
                    </span>
                  )}
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`candidate-execute-${c.id}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (autoRun?.status === "running" && c.id !== autoRunCandidateId) return;
                      setRouteTokenSetupCandidateId(null);
                      setSel(c);
                    }}
                    className="mr-1 h-7 rounded-none bg-[#00E599] px-2 text-[10px] text-zinc-950 hover:bg-[#00ffaa]"
                  >
                    {canOpenExecution(c) ? "Execute" : "Review"}
                  </Button>
                  {c.status === "fork_validated"
                    && (c.fork || c.sim?.fork)?.passed === true
                    && (c.fork || c.sim?.fork)?.status === "landed" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`candidate-setup-route-tokens-${c.id}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (autoRun?.status === "running" && c.id !== autoRunCandidateId) return;
                          setRouteTokenSetupCandidateId(c.id);
                          setSel(c);
                        }}
                        className="h-7 rounded-none border-amber-700 px-2 text-[10px] text-amber-300"
                      >
                        Set up route tokens
                      </Button>
                    )}
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={11} className="px-4 py-10 text-zinc-600" data-testid="candidates-empty">
                  {view === "live" && !legFilter && routeTypeFilter === "all"
                    ? "No current landed fork-passed opportunities are returned yet. New scan results appear here only after they pass a fresh fork check."
                    : view === "all" && !legFilter && routeTypeFilter === "all"
                    ? "The API returned no candidate records. Check the latest scan counters, discovery floor, and scanner error above."
                    : "Nothing matches these filters. Try all route types, widen the leg filter, or add tokens/start tokens in Guardrails."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <CandidateSheet
        c={sel}
        executorAddress={status?.config.executor_address}
        routeTokensDialogRequested={routeTokenSetupCandidateId === sel?.id}
        autoExecutionRequested={autoRun?.status === "running" && sel?.id === autoRunCandidateId}
        onAutoExecutionResult={handleAutoExecutionResult}
        onClose={() => {
          setSel(null);
          setRouteTokenSetupCandidateId(null);
        }}
        onCandidateRefresh={(candidate) => {
          setSel(candidate);
          void reload();
        }}
        onExecuted={() => {
          if (autoRun?.status !== "running") setSel(null);
          setRouteTokenSetupCandidateId(null);
          void reload();
        }}
      />
    </section>
  );
};
