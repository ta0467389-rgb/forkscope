import { useState } from "react";
import { usePoll } from "../lib/usePoll";
import { fmtEth, short, timeAgo } from "../lib/format";
import type { Candidate, Layer2StatusResponse } from "../types";
import { CandidateExecutionButton } from "./CandidateExecutionButton";
import { CandidateSheet } from "./CandidateSheet";
import { Button } from "./ui/button";

export function Layer2OpportunitiesTable({ onAuthFail }: { onAuthFail: () => void }) {
  const layer2 = usePoll<Layer2StatusResponse>("/layer2", 10_000, onAuthFail);
  const [selectedCandidate, setSelectedCandidate] = useState<Candidate | null>(null);
  const opportunities = (layer2.data?.landed_opportunities ?? []).filter((item) => (
    item.s1_approved === true
    && item.status === "landed"
    && item.flash_repayment_verified === true
    && Number.isFinite(item.net_profit_eth)
    && item.net_profit_eth >= 1
  ));
  const economicNetAtLeast = (threshold: number) => opportunities.filter((item) => (
    typeof item.economic_net_profit_eth === "number"
    && Number.isFinite(item.economic_net_profit_eth)
    && item.economic_net_profit_eth >= threshold
  )).length;
  const economicOnePlus = economicNetAtLeast(1);
  const economicFivePlus = economicNetAtLeast(5);
  const economicTenPlus = economicNetAtLeast(10);

  return (
    <>
    <section className="border border-zinc-800 bg-zinc-950/90" data-testid="layer2-opportunities-panel">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-zinc-800 p-4">
        <div>
          <div className="label-eyebrow">Additional opportunities · Layer 2</div>
          <h2 className="mt-1 font-display text-base md:text-lg tracking-tight">Landed net opportunities</h2>
          <p className="mt-1 max-w-3xl text-xs text-zinc-500">
            S1-approved fresh fork results keep the existing display rule. Profit tiers and displayed net use corrected economic profit after gas; historical proofs are excluded.
          </p>
        </div>
        <div className="mono text-[11px] text-zinc-400" data-testid="layer2-opportunity-counts">
          {opportunities.length} shown · economic net ≥1 ETH: {economicOnePlus} · ≥5 ETH: {economicFivePlus} · ≥10 ETH: {economicTenPlus}
        </div>
      </div>

      {layer2.error && (
        <p className="mono px-4 pt-3 text-xs text-amber-300" role="alert" data-testid="layer2-opportunities-error">
          {layer2.error}
        </p>
      )}

      <div className="max-h-[420px] overflow-auto">
        <table className="w-full text-xs" data-testid="layer2-opportunities-table">
          <thead className="sticky top-0 bg-zinc-950">
            <tr className="border-b border-zinc-800">
              <th className="label-eyebrow px-3 py-2 text-left font-normal">Tier</th>
              <th className="label-eyebrow px-3 py-2 text-left font-normal">Route</th>
              <th className="label-eyebrow px-3 py-2 text-right font-normal">Economic net after gas</th>
              <th className="label-eyebrow px-3 py-2 text-right font-normal">Checked</th>
              <th className="label-eyebrow px-3 py-2 text-right font-normal">Block</th>
              <th className="label-eyebrow px-3 py-2 text-right font-normal">Fork evidence</th>
              <th className="label-eyebrow px-3 py-2 text-right font-normal">Actions</th>
            </tr>
          </thead>
          <tbody>
            {opportunities.map((opportunity, index) => {
              const economicNet = opportunity.economic_net_profit_eth;
              const shownEconomicNet = typeof economicNet === "number" && Number.isFinite(economicNet)
                ? economicNet
                : null;
              const hasEconomicNet = shownEconomicNet !== null;
              const tierLabel = !hasEconomicNet
                ? "Unpriced"
                : shownEconomicNet >= 10
                  ? "≥10 ETH"
                  : shownEconomicNet >= 5
                    ? "≥5 ETH"
                    : shownEconomicNet >= 1
                      ? "≥1 ETH"
                      : "<1 ETH";
              const isHighTier = hasEconomicNet && shownEconomicNet >= 10;
              const timestamp = opportunity.checked_at ?? opportunity.created_at;
              const timestampMs = timestamp == null
                ? Number.NaN
                : typeof timestamp === "number" && timestamp < 1e12
                  ? timestamp * 1000
                  : new Date(timestamp).getTime();
              return (
                <tr
                  key={`${opportunity.route_id}-${opportunity.candidate_id ?? "route"}-${opportunity.block ?? "block"}-${index}`}
                  className="border-b border-zinc-900 hover:bg-zinc-900/50"
                  data-testid={`layer2-opportunity-row-${opportunity.route_id}`}
                >
                  <td className="px-3 py-2">
                    <span className={`mono border px-1.5 py-0.5 text-[10px] ${isHighTier ? "border-[#00E599]/40 text-[#00E599]" : "border-zinc-700 text-zinc-300"}`}>
                      {tierLabel}
                    </span>
                  </td>
                  <td className="mono max-w-[420px] truncate px-3 py-2 text-zinc-200" title={opportunity.route || "Route"}>
                    {opportunity.route || "Route"}
                  </td>
                  <td
                    className={`mono px-3 py-2 text-right ${hasEconomicNet && shownEconomicNet >= 0 ? "text-[#00E599]" : "text-red-300"}`}
                    title={`Raw scanner fork net: ${fmtEth(opportunity.net_profit_eth)} ETH`}
                  >
                    {fmtEth(shownEconomicNet)} ETH
                  </td>
                  <td className="px-3 py-2 text-right text-zinc-400">
                    {Number.isFinite(timestampMs) ? (
                      <time dateTime={new Date(timestampMs).toISOString()} title="Layer 2 fork-check timestamp">
                        {new Date(timestampMs).toLocaleString()}
                        <span className="mono block text-[10px] text-zinc-600">{timeAgo(timestamp as number)} ago</span>
                      </time>
                    ) : "—"}
                  </td>
                  <td className="mono px-3 py-2 text-right text-zinc-400">{opportunity.block ?? "—"}</td>
                  <td className="mono px-3 py-2 text-right text-zinc-500" title={opportunity.tx_hash || "No transaction hash"}>
                    {short(opportunity.tx_hash, 8)}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {opportunity.candidate_id ? (
                      <CandidateExecutionButton
                        candidateId={opportunity.candidate_id}
                        onAuthFail={onAuthFail}
                        onCandidate={setSelectedCandidate}
                        testId={`layer2-execute-${opportunity.route_id}`}
                        title="Opens the standard route review; current proof and executor simulation are checked again."
                      />
                    ) : (
                      <div>
                        <Button
                          type="button"
                          size="sm"
                          disabled
                          title="A current unused fork-validated candidate is required for exact route review."
                          className="h-7 rounded-none bg-zinc-800 px-2 text-[10px] text-zinc-500"
                        >
                          Execute
                        </Button>
                        <div className="mono mt-1 text-[9px] text-zinc-600">No current route</div>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
            {!layer2.data && !layer2.error && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-zinc-600">Loading Layer 2 opportunities…</td>
              </tr>
            )}
            {layer2.data && opportunities.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-zinc-600" data-testid="layer2-opportunities-empty">
                  No fresh qualifying landed Layer 2 routes at or above 1 ETH net yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
    <CandidateSheet
      c={selectedCandidate}
      onClose={() => setSelectedCandidate(null)}
      onCandidateRefresh={setSelectedCandidate}
      onExecuted={() => {
        setSelectedCandidate(null);
        void layer2.reload();
      }}
    />
    </>
  );
}
