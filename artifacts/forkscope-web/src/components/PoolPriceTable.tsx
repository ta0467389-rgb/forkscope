import type { PoolPriceEntry, StatusResponse } from "../types";

const fmtNumber = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "—";
  return new Intl.NumberFormat("en-US", { maximumSignificantDigits: 8 }).format(value);
};

const fmtUsd = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumSignificantDigits: 8,
  }).format(value);
};

const fmtTime = (value: number | null | undefined) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

const PRICE_SNAPSHOT_MAX_AGE_SECONDS = 120;

export function PoolPriceTable({ status }: { status: StatusResponse | null }) {
  const engine = status?.engine;
  const rows: PoolPriceEntry[] = Array.isArray(engine?.pool_price_table)
    ? engine.pool_price_table.filter((row) => row && typeof row.symbol === "string" && typeof row.address === "string"
      && typeof row.price_usd === "number" && Number.isFinite(row.price_usd) && row.price_usd > 0
      && typeof row.price_eth === "number" && Number.isFinite(row.price_eth) && row.price_eth > 0)
    : [];
  const ethUsd = engine?.eth_price_usd;
  const updatedAt = fmtTime(engine?.price_updated_at);
  const updatedBlock = engine?.price_updated_block;
  const isStale = typeof engine?.price_updated_at === "number"
    && Number.isFinite(engine.price_updated_at)
    && Date.now() / 1000 - engine.price_updated_at > PRICE_SNAPSHOT_MAX_AGE_SECONDS;

  return (
    <section className="border border-zinc-800 bg-zinc-950/90" data-testid="pool-price-table-panel" aria-label="Pool-derived market prices">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-zinc-800 px-4 py-3">
        <div>
          <div className="label-eyebrow">On-chain pool reference</div>
          <h2 className="mt-1 font-display text-base tracking-tight">Market prices</h2>
          <p className="mt-1 text-xs text-zinc-500">Direct WETH pools first; stablecoin-pool fallback. Tokens without a reliable pool reference are left unpriced.</p>
        </div>
        <div className="text-right">
          <div className="label-eyebrow">ETH/USD · deepest ready WETH/stable pool</div>
          <div className="mono text-lg text-zinc-100" data-testid="pool-table-eth-usd">
            {typeof ethUsd === "number" && Number.isFinite(ethUsd) && ethUsd > 0 ? fmtUsd(ethUsd) : "Unavailable"}
          </div>
          <div
            className={`mono text-[10px] ${isStale ? "text-amber-300" : "text-zinc-500"}`}
            role="status"
            data-testid="pool-price-snapshot-status"
          >
            {updatedAt
              ? `${isStale ? "Stale snapshot" : "Latest scan"} ${updatedBlock ? `· block ${updatedBlock}` : ""} · ${updatedAt}`
              : "No pool-price snapshot supplied by the connected API"}
          </div>
        </div>
      </div>
      <div className="max-h-80 overflow-auto">
        {rows.length ? (
          <table className="w-full text-xs" data-testid="pool-price-table">
            <thead className="sticky top-0 bg-zinc-950 text-zinc-500">
              <tr>
                <th className="px-3 py-2 text-left font-normal">Token</th>
                <th className="px-3 py-2 text-right font-normal">USD / token</th>
                <th className="px-3 py-2 text-right font-normal">ETH / token</th>
                <th className="px-3 py-2 text-right font-normal">Address</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.address.toLowerCase()} className="border-t border-zinc-900 hover:bg-zinc-900/60" data-testid={`pool-price-row-${row.symbol}`}>
                  <td className="mono px-3 py-2 text-zinc-200">{row.symbol}</td>
                  <td className="mono px-3 py-2 text-right text-zinc-300">{fmtUsd(row.price_usd)}</td>
                  <td className="mono px-3 py-2 text-right text-zinc-300">{fmtNumber(row.price_eth)}</td>
                  <td className="mono px-3 py-2 text-right text-zinc-600" title={row.address}>{`${row.address.slice(0, 6)}…${row.address.slice(-4)}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="px-4 py-4 text-xs text-amber-300/80" data-testid="pool-price-table-unavailable" role="status">
            No reliably priced pool tokens are available. Unpriced rows are hidden; no external or inferred price is substituted.
          </p>
        )}
      </div>
    </section>
  );
}
