import { motion } from "framer-motion";
import { ArrowRight, ShieldCheck, Archive } from "lucide-react";
import { ago, fmt, int, routeParts } from "./format";

export const RouteChain = ({ route }) => (
  <div className="flex flex-wrap items-center gap-1.5 tg-display text-[15px] font-semibold">
    {routeParts(route).map((part, i, arr) => (
      <span key={`${part}-${i}`} className="flex items-center gap-1.5">
        {part}
        {i < arr.length - 1 && <ArrowRight size={13} className="tg-green" />}
      </span>
    ))}
  </div>
);

export const OppCard = ({ item, index, onOpen }) => (
  <motion.div
    initial={{ opacity: 0, y: 14 }}
    animate={{ opacity: 1, y: 0 }}
    transition={{ delay: index * 0.06, duration: 0.4 }}
    className="tg-glass tg-card p-4"
    onClick={() => onOpen(item)}
    data-testid={`tg-opp-card-${item.id}`}
  >
    <div className="flex items-start justify-between gap-3">
      <RouteChain route={item.route} />
      <span className={`tg-chip ${item.historical ? "hist" : "ok"}`}>
        {item.historical ? <Archive size={11} /> : <ShieldCheck size={11} />}
        {item.historical ? "Archive" : "Fork-validated"}
      </span>
    </div>
    <div className="text-[12px] tg-muted mt-1.5">{item.dexes.join(" → ")}</div>
    <div className="flex items-end justify-between mt-3">
      <div>
        <div className="tg-label">Real net · scanner {fmt(item.scanner_net_eth, 2, true)}</div>
        <div className={`tg-mono text-[22px] font-bold ${item.net_eth >= 0 ? "tg-green" : "tg-red"}`} data-testid={`tg-opp-net-${item.id}`}>
          {fmt(item.net_eth, 6, true)} <span className="text-[13px]">ETH</span>
        </div>
      </div>
      <div className="text-right text-[12px] tg-muted tg-mono">
        <div>{fmt(item.loan_eth, 4)} ETH loan</div>
        <div>#{int(item.fork_block)} · {ago(item.validated_at)}</div>
      </div>
    </div>
  </motion.div>
);
