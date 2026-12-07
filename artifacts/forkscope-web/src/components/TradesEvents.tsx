import { fmtEth, short } from "../lib/format";
import type { EventItem, TradesResponse } from "../types";

export const TradesTable = ({ t }: { t: TradesResponse | null }) => (
  <table className="w-full text-xs" data-testid="trades-table">
    <thead className="border-b border-zinc-800">
      <tr>
        {["time", "route", "size", "expected", "realized", "gas", "pnl", "status", "tx"].map((h) => (
          <th key={h} className="label-eyebrow font-normal text-left px-2 py-2 border-r border-zinc-800">{h}</th>
        ))}
      </tr>
    </thead>
    <tbody className="mono">
      {(t?.trades || []).map((x) => (
        <tr key={x.id} className="border-b border-zinc-900" data-testid={`trade-row-${x.id}`}>
          <td className="px-2 py-1.5 text-zinc-500">{new Date(x.created_at).toLocaleString()}</td>
          <td className="px-2 py-1.5">{x.route}</td>
          <td className="px-2 py-1.5">{fmtEth(x.amount_in_eth, 4)}</td>
          <td className="px-2 py-1.5">{fmtEth(x.expected_profit_eth)}</td>
          <td className="px-2 py-1.5">{fmtEth(x.realized_profit_eth)}</td>
          <td className="px-2 py-1.5 text-zinc-400">{fmtEth(x.gas_cost_eth)}</td>
          <td className={`px-2 py-1.5 ${(x.pnl_eth || 0) >= 0 ? "text-green-500" : "text-red-500"}`}>{fmtEth(x.pnl_eth)}</td>
          <td className="px-2 py-1.5">{x.status}</td>
          <td className="px-2 py-1.5 text-zinc-400">{short(x.tx_hash, 10)}</td>
        </tr>
      ))}
      {!t?.trades.length && (
        <tr><td colSpan={9} className="px-2 py-8 text-zinc-600" data-testid="trades-empty">No trades. Live mode is off by default.</td></tr>
      )}
    </tbody>
  </table>
);

const LEVEL: Record<string, string> = { info: "text-zinc-400", warn: "text-yellow-400", error: "text-orange-400", halt: "text-red-400" };

export const EventsLog = ({ ev }: { ev: EventItem[] | null }) => (
  <div className="mono text-xs max-h-[360px] overflow-auto" data-testid="events-log">
    {(ev || []).map((e) => (
      <div key={e.id} className="flex gap-3 py-1.5 border-b border-zinc-900">
        <span className="text-zinc-600 shrink-0">{new Date(e.created_at).toLocaleTimeString()}</span>
        <span className={`uppercase w-20 shrink-0 ${LEVEL[e.level] || ""}`}>{e.kind}</span>
        <span className="text-zinc-300 break-all">{e.message}</span>
      </div>
    ))}
  </div>
);
