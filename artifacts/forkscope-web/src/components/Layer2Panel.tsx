import { usePoll } from "../lib/usePoll";
import { timeAgo } from "../lib/format";
import type { Layer2StatusResponse } from "../types";

const Metric = ({ label, value }: { label: string; value: string | number }) => (
  <div className="border border-zinc-800 bg-zinc-950/70 p-3">
    <div className="label-eyebrow">{label}</div>
    <div className="mono mt-1 text-lg text-zinc-100">{value}</div>
  </div>
);

export function Layer2Panel({ onAuthFail }: { onAuthFail: () => void }) {
  const layer2 = usePoll<Layer2StatusResponse>("/layer2", 5000, onAuthFail);
  const data = layer2.data;
  const latest = data?.last_result;

  return (
    <section className="border border-zinc-800 bg-zinc-950/90 p-4" data-testid="layer2-panel">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="label-eyebrow">Independent validation · Layer 2</div>
          <h2 className="font-display mt-1 text-lg">Post-fork S1 results</h2>
          <p className="mt-1 max-w-3xl text-xs text-zinc-500">
            Reads Layer 1 scanner plans without changing them. Positive-net landed fork results are recorded at every level; the 1, 5, and 10 ETH cards are reporting bands, not minimum-net gates.
          </p>
        </div>
        <div className={`mono border px-2 py-1 text-xs ${data?.active ? "border-[#00E599]/40 text-[#00E599]" : "border-zinc-700 text-zinc-500"}`}>
          {data?.active ? "MONITORING" : "WAITING"}
        </div>
      </div>

      {layer2.error && <p className="mono mt-3 text-xs text-amber-300" role="alert">{layer2.error}</p>}
      {data?.layer2_worker_error && (
        <p className="mono mt-3 text-xs text-amber-300" role="alert" data-testid="layer2-worker-error">
          Layer 2 scan issue: {data.layer2_worker_error}
        </p>
      )}

      <div className="mt-5 grid grid-cols-2 gap-2 md:grid-cols-4">
        <Metric label="S1 plans seen" value={data?.plans_seen ?? "—"} />
        <Metric label="Unique estimated routes" value={data?.unique_estimated_routes ?? "—"} />
        <Metric label="Full fork checks" value={data?.fork_checks ?? "—"} />
        <Metric label="Layer 2 approvals" value={data?.s1_approved_routes ?? "—"} />
      </div>
      <p className="mono mt-2 text-[10px] text-zinc-500" data-testid="layer2-last-scan">
        Last Layer 2 scan: {data?.last_scan_at
          ? `${new Date(data.last_scan_at * 1000).toLocaleString()} · ${timeAgo(data.last_scan_at)} ago`
          : "waiting for the first scan"}
      </p>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="layer2-profit-tiers">
        {(data?.profit_tiers ?? [
          { threshold_eth: 1, validated_routes: 0 },
          { threshold_eth: 5, validated_routes: 0 },
          { threshold_eth: 10, validated_routes: 0 },
          { threshold_eth: 1_000, validated_routes: 0 },
        ]).map((tier) => (
          <Metric
            key={tier.threshold_eth}
            label={`Economic net after gas ≥${tier.threshold_eth.toLocaleString()} ETH`}
            value={`${tier.validated_routes} routes`}
          />
        ))}
      </div>
      <p className="mono mt-2 text-[10px] text-zinc-500">
        Profit tiers use corrected economic net after gas. Tier bands do not filter or remove opportunities.
      </p>

      {latest && (
        <div className="mt-4 border border-zinc-800 bg-zinc-900/40 p-3" data-testid="layer2-latest-result">
          <div className="label-eyebrow">Latest Layer 2 result · block {latest.block ?? "—"}</div>
          <div className="mono mt-1 text-sm text-zinc-200">
            {latest.route || "Route"} · {latest.status || "unknown"}
            {latest.net_profit_eth != null ? ` · ${latest.net_profit_eth.toFixed(6)} ETH raw scanner net` : ""}
          </div>
          {latest.fork_reason && (
            <div className="mono mt-1 text-[10px] text-amber-300">Fork result: {latest.fork_reason}</div>
          )}
          <div className={`mono mt-1 text-xs ${latest.s1_approved ? "text-[#00E599]" : "text-amber-300"}`}>
            {latest.s1_approved ? "S1 APPROVED" : `Not approved: ${(latest.failures || []).join(", ") || "no passing evidence"}`}
          </div>
          <div className="mono mt-1 text-[10px] text-zinc-500">
            {latest.flash_repayment_verified ? "Flash repayment evidenced" : "Flash repayment not evidenced"}
            {latest.tx_hash ? ` · ${latest.tx_hash}` : ""}
          </div>
        </div>
      )}

      <p className="mt-4 text-[11px] text-zinc-500">
        Reporting bands never filter candidates. S1 estimates, reverted or unavailable forks, and live mainnet transactions do not count as approvals.
      </p>
    </section>
  );
}
