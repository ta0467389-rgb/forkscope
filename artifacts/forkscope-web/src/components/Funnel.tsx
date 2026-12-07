import { ChevronRight } from "lucide-react";
import type { FunnelResponse } from "../types";

const LABEL: Record<string, string> = {
  scanned: "Scanned",
  stage1_pass: "Original scanner · sized",
  fork_pass: "Mainnet fork · passed",
  live_ready: "Live execution ready",
  submitted: "Submitted",
  landed: "Landed",
};
const REJ_KEY: Record<string, string> = { scanned: "stage1", stage1_pass: "fork", fork_pass: "execution", live_ready: "execution" };

export const Funnel = ({ f }: { f: FunnelResponse | null }) => {
  const stages = f?.stages || [];
  const max = Math.max(1, ...stages.map((s) => s.count));
  const guard = f?.rejections_by_stage?.guard || 0;
  return (
    <section className="border border-zinc-800 bg-zinc-950/90 p-4" data-testid="funnel-panel">
      <div className="flex items-baseline justify-between mb-4">
        <h2 className="font-display text-base md:text-lg tracking-tight">Rejection funnel</h2>
        <span className="label-eyebrow">last {f?.hours ?? 24}h · guard-blocked {guard}</span>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-6 gap-0 border border-zinc-800">
        {stages.map((s, i) => {
          const rej = REJ_KEY[s.stage] ? f?.rejections_by_stage?.[REJ_KEY[s.stage]] || 0 : null;
          return (
            <div key={s.stage} className="relative p-3 border-r border-b md:border-b-0 border-zinc-800 rise" style={{ animationDelay: `${i * 60}ms` }} data-testid={`funnel-stage-${s.stage}`}>
              <div className="label-eyebrow mb-2">{LABEL[s.stage]}</div>
              <div className={`mono text-2xl ${s.stage === "landed" && s.count > 0 ? "text-green-500" : "text-zinc-50"}`}>{s.count.toLocaleString()}</div>
              <div className="mt-3 h-1 bg-zinc-800">
                <div className="h-1 bg-[#00E599] transition-[width] duration-700" style={{ width: `${Math.max(2, (s.count / max) * 100)}%` }} />
              </div>
              {rej !== null && rej > 0 && (
                <div className="mono text-[11px] text-zinc-500 mt-2" data-testid={`funnel-rejected-${s.stage}`}>
                  −{rej.toLocaleString()} rejected next
                </div>
              )}
              {i < stages.length - 1 && <ChevronRight className="hidden md:block absolute -right-2.5 top-1/2 -translate-y-1/2 h-5 w-5 text-zinc-700 bg-zinc-950 z-10" />}
            </div>
          );
        })}
      </div>
    </section>
  );
};
