import { motion } from "framer-motion";
import { fmt, int, DEX_KIND } from "./format";

export const LiquidityPanel = ({ liquidity }) => {
  const rows = liquidity?.rows || [];
  const max = Math.max(1, ...rows.map((r) => Math.log10(1 + r.balancer + r.aave)));
  return (
    <section className="space-y-2.5" data-testid="tg-liquidity-panel">
      <div className="tg-label px-1">Flash-loan capacity · block #{int(liquidity?.block)}</div>
      {rows.length === 0 && <div className="tg-glass p-4 tg-muted text-sm">Liquidity snapshot unavailable — RPC busy.</div>}
      {rows.map((row, i) => (
        <motion.div key={row.symbol} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.05 }} className="tg-glass p-4" data-testid={`tg-liq-${row.symbol}`}>
          <div className="flex justify-between items-baseline">
            <span className="tg-display font-semibold text-[16px]">{row.symbol}</span>
            <span className="tg-mono text-[13px] tg-muted">{fmt(row.balancer + row.aave, 2)}</span>
          </div>
          <div className="tg-bar mt-2"><span style={{ width: `${(Math.log10(1 + row.balancer + row.aave) / max) * 100}%` }} /></div>
          <div className="grid grid-cols-2 gap-2 mt-3 text-[12px]">
            <div><span className="tg-muted">Balancer V2 · 0 bps</span><div className="tg-mono tg-green">{fmt(row.balancer, 2)}</div></div>
            <div><span className="tg-muted">Aave V3 · 5 bps</span><div className="tg-mono tg-blue">{fmt(row.aave, 2)}</div></div>
          </div>
        </motion.div>
      ))}
    </section>
  );
};

export const DexPanel = ({ dexes, tokens, config }) => {
  const groups = (dexes || []).reduce((acc, d) => ({ ...acc, [d.kind]: [...(acc[d.kind] || []), d.name] }), {});
  return (
    <section className="space-y-2.5" data-testid="tg-dex-panel">
      <div className="tg-label px-1">{(dexes || []).length} venues · {int(tokens)} tokens · {(config?.leg_counts || []).join("/")} legs</div>
      {Object.entries(groups).map(([kind, names], i) => (
        <motion.div key={kind} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }} className="tg-glass p-4">
          <div className="flex justify-between">
            <span className="tg-display font-semibold">{DEX_KIND[kind] || kind}</span>
            <span className="tg-chip">{kind.toUpperCase()}</span>
          </div>
          <div className="flex flex-wrap gap-1.5 mt-3">
            {names.map((n) => <span key={n} className="tg-chip">{n}</span>)}
          </div>
        </motion.div>
      ))}
      <div className="tg-glass p-4 text-[13px] space-y-1.5">
        <div className="tg-label mb-1">Guardrails</div>
        <div className="flex justify-between"><span className="tg-muted">Trade window</span><span className="tg-mono">{fmt(config?.min_trade_eth, 0)}–{fmt(config?.max_trade_weth, 0)} ETH</span></div>
        <div className="flex justify-between"><span className="tg-muted">Min net profit</span><span className="tg-mono">{fmt(config?.min_profit_eth, 2)} ETH</span></div>
        <div className="flex justify-between"><span className="tg-muted">Gas cap</span><span className="tg-mono">{fmt(config?.max_gas_gwei, 0)} gwei</span></div>
        <div className="flex justify-between"><span className="tg-muted">Mode</span><span className="tg-mono tg-green">{String(config?.mode || "").toUpperCase()}</span></div>
      </div>
    </section>
  );
};
