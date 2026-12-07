import { motion } from "framer-motion";
import { fmt, int, ago } from "./format";
import { RouteChain } from "./OppCard";

export const ForkPanel = ({ fork }) => {
  const fresh = Number.isFinite(Number(fork?.fresh_validated)) ? Number(fork.fresh_validated) : null;
  const archive = Number.isFinite(Number(fork?.historical_validated)) ? Number(fork.historical_validated) : null;
  const reportedLanded = Number.isFinite(Number(fork?.validated)) ? Number(fork.validated) : null;
  const hasBreakdown = fresh !== null && archive !== null;
  const landed = hasBreakdown ? fresh + archive : reportedLanded;
  const countMismatch = hasBreakdown && reportedLanded !== null && reportedLanded !== landed;
  const rolling = Number(fork?.rolling_validated || 0);
  const target = Number(fork?.rolling_target || 10);
  const latest = fork?.latest_evidence;
  const stats = [
    ["Scanned", fork?.total], ["Landed cand. · all", landed], ["Fresh", fork?.fresh_validated],
    ["Archive", fork?.historical_validated], ["Rejected", fork?.failed], ["Checks 10m", fork?.rolling_checks],
  ];
  return (
    <motion.section initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="tg-glass p-4" data-testid="tg-fork-panel">
      <div className="flex items-center justify-between">
        <span className="tg-label">Fork validation</span>
        <span className={`tg-chip ${fork?.fork_available ? "ok" : "hist"}`} data-testid="tg-fork-engine">
          <span className={`tg-pulse ${fork?.fork_available ? "" : "off"}`} /> {fork?.fork_available ? "Anvil armed" : "Unavailable"}
        </span>
      </div>
      <div className="grid grid-cols-3 gap-3 mt-4">
        {stats.map(([label, value]) => (
          <div key={label}>
            <div className="tg-label !text-[9.5px]">{label}</div>
            <div className="tg-mono text-[16px] mt-1">{int(value)}</div>
          </div>
        ))}
      </div>
      {countMismatch && (
        <div className="mt-3 border border-amber-700/60 bg-amber-950/20 p-2 text-[11px] leading-5 text-amber-200" role="status" data-testid="tg-fork-integrity-warning">
          Validation totals disagree: reported landed {int(reportedLanded)} vs fresh + archive {int(landed)}. Route tiers may be partial; opportunities remain visible.
        </div>
      )}
      <div className="mt-4">
        <div className="flex justify-between text-[12px] tg-muted"><span>Rolling 10 min</span><span className="tg-mono">{rolling}/{target}</span></div>
        <div className="tg-bar mt-1.5"><span style={{ width: `${Math.min(100, (rolling / target) * 100)}%` }} /></div>
      </div>
      <div className="flex gap-2 mt-4 flex-wrap">
        {(fork?.profit_tiers || []).map((tier) => (
          <span key={tier.threshold_eth} title="corrected economic net after gas" className="tg-chip" data-testid={`tg-tier-${tier.threshold_eth}`}>
            ≥{tier.threshold_eth} ETH · <b className="tg-green">{tier.validated_routes}</b>
          </span>
        ))}
      </div>
      {latest && (
        <div className="mt-4 pt-4 border-t border-dashed border-[rgba(120,170,255,0.15)]">
          <div className="tg-label mb-1.5">Latest evidence (corrected economic net after gas) · {ago(latest.created_at)}</div>
          <RouteChain route={latest.route} />
          <div className="tg-mono tg-green text-[15px] mt-1">{fmt(latest.net_profit_eth, 4, true)} ETH economic net after gas · #{int(latest.block)}</div>
        </div>
      )}
    </motion.section>
  );
};
