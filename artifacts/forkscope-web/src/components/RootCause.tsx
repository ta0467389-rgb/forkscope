import { CLASS_COLOR } from "../lib/format";
import type { RootCauseResponse } from "../types";

const CLASS_NOTE: Record<string, string> = {
  bug: "fix in code",
  real: "stays rejected",
  guard: "guardrail",
  infra: "rpc / relay",
  config: "setup needed",
  capacity: "sim budget",
  unclassified: "needs diagnosis",
};

const displayCount = (value: unknown) => {
  if (value === null || value === undefined || value === "") return "—";
  const count = typeof value === "number" ? value : Number(value);
  return Number.isFinite(count) ? count.toLocaleString() : "—";
};

export const RootCause = ({ r }: { r: RootCauseResponse | null }) => (
  <div data-testid="rootcause-panel">
    <div className="flex flex-wrap gap-2 mb-4">
      {Object.entries(r?.by_class || {}).map(([k, v]) => (
        <div key={k} className={`border px-3 py-2 ${CLASS_COLOR[k] || ""}`} data-testid={`rootcause-class-${k}`}>
          <div className="label-eyebrow">{k} · {CLASS_NOTE[k] || "review required"}</div>
          <div className="mono text-lg">{displayCount(v)}</div>
        </div>
      ))}
    </div>
    <table className="w-full text-xs">
      <thead className="border-b border-zinc-800">
        <tr>
          {["stage", "reason", "class", "count", "what it means", "latest sample"].map((h) => (
            <th key={h} className="label-eyebrow font-normal text-left px-2 py-2 border-r border-zinc-800">{h}</th>
          ))}
        </tr>
      </thead>
      <tbody className="mono">
        {(r?.rows || []).map((row, index) => (
          <tr key={`${row.stage}-${row.reason}-${index}`} className="border-b border-zinc-900 hover:bg-zinc-800/40" data-testid={`rootcause-row-${row.reason}`}>
            <td className="px-2 py-1.5 border-r border-zinc-900 text-zinc-400">{row.stage}</td>
            <td className="px-2 py-1.5 border-r border-zinc-900">{row.reason}</td>
            <td className="px-2 py-1.5 border-r border-zinc-900"><span className={`border px-1.5 ${CLASS_COLOR[row.class] || "text-zinc-400 border-zinc-700"}`}>{row.class || "unknown"}</span></td>
            <td className="px-2 py-1.5 border-r border-zinc-900 text-right">{displayCount(row.count)}</td>
            <td className="px-2 py-1.5 border-r border-zinc-900 font-sans text-zinc-400">{row.description}</td>
            <td className="px-2 py-1.5 text-zinc-500 whitespace-nowrap">{row.sample ? `${row.sample.route || "—"} @${row.sample.block ?? "—"}${row.sample.detail ? ` · ${row.sample.detail}` : ""}` : "expired"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);
