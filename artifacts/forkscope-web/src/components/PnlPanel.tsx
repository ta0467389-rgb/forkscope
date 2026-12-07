import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fmtEth } from "../lib/format";
import type { TradesResponse } from "../types";

export const PnlPanel = ({ t }: { t: TradesResponse | null }) => {
  const landed = [...(t?.trades || [])].filter((x) => x.pnl_eth !== null).reverse();
  let acc = 0;
  const series = landed.map((x, i) => ({ i: i + 1, pnl: (acc += x.pnl_eth || 0) }));
  const total = t?.total_pnl_eth || 0;
  return (
    <section className="border border-zinc-800 bg-zinc-950/90 p-4 flex flex-col" data-testid="pnl-panel">
      <div className="label-eyebrow">realized P&amp;L</div>
      <div data-testid="pnl-total" className={`mono text-3xl mt-1 ${total > 0 ? "text-green-500" : total < 0 ? "text-red-500" : "text-zinc-100"}`}>
        {total >= 0 ? "+" : ""}{fmtEth(total)} <span className="text-sm text-zinc-500">ETH</span>
      </div>
      <div className="mono text-[11px] text-zinc-500 mt-1" data-testid="pnl-trade-count">
        {t?.landed ?? 0} landed / {t?.trades.length ?? 0} submitted
      </div>
      <div className="flex-1 min-h-[110px] mt-3">
        {series.length ? (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={series}>
              <defs>
                <linearGradient id="pnlFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#22C55E" stopOpacity={0.35} />
                  <stop offset="100%" stopColor="#22C55E" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#27272a" vertical={false} />
              <XAxis dataKey="i" stroke="#52525b" fontSize={10} />
              <YAxis stroke="#52525b" fontSize={10} width={52} tickFormatter={(v) => Number(v).toFixed(3)} />
              <Tooltip contentStyle={{ background: "#18181b", border: "1px solid #27272a", fontFamily: "JetBrains Mono", fontSize: 11 }} />
              <Area type="stepAfter" dataKey="pnl" stroke="#22C55E" fill="url(#pnlFill)" strokeWidth={2} />
            </AreaChart>
          </ResponsiveContainer>
        ) : (
          <div className="h-full flex items-center text-xs text-zinc-600 mono">no landed trades yet</div>
        )}
      </div>
    </section>
  );
};
