import { AnimatePresence, motion } from "framer-motion";
import { X, Send } from "lucide-react";
import { RouteChain } from "./OppCard";
import { fmt, int } from "./format";
import { ExecutePanel } from "./ExecutePanel";

const Row = ({ label, value, tone = "", testId }) => (
  <div className="tg-row">
    <span className="text-[13px] tg-muted">{label}</span>
    <span className={`tg-mono text-[14px] ${tone}`} data-testid={testId}>{value}</span>
  </div>
);

export const OppSheet = ({ item, bot, onClose }) => {
  const openInBot = () => {
    const url = `https://t.me/${bot}`;
    if (window.Telegram?.WebApp?.openTelegramLink) window.Telegram.WebApp.openTelegramLink(url);
    else window.open(url, "_blank");
  };
  return (
    <AnimatePresence>
      {item && (
        <>
          <motion.div className="tg-sheet-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} />
          <motion.div
            className="tg-sheet"
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", damping: 28, stiffness: 260 }}
            data-testid="tg-opp-sheet"
          >
            <div className="flex items-center justify-between">
              <span className="tg-label">Opportunity dossier · {item.id}</span>
              <button onClick={onClose} className="tg-btn ghost !p-2" data-testid="tg-opp-sheet-close"><X size={16} /></button>
            </div>
            <div className="mt-3"><RouteChain route={item.route} /></div>
            <div className="text-[12px] tg-muted mt-1">{item.dexes.join(" → ")} · {item.legs} legs</div>
            <div className="tg-glass p-4 mt-4 text-center">
              <div className="tg-label">Real net profit after gas & fees</div>
              <div className={`tg-mono text-[34px] font-bold mt-1 ${item.net_eth >= 0 ? "tg-green" : "tg-red"}`} data-testid="tg-sheet-net">{fmt(item.net_eth, 6, true)}</div>
              <div className="tg-label mt-1">ETH</div>
            </div>
            <div className="tg-glass px-4 py-2 mt-3">
              <Row label="Scanner net (inverted price)" value={`${fmt(item.scanner_net_eth, 4, true)} ETH`} tone="tg-muted" testId="tg-sheet-scanner-net" />
              <Row label="Flash lender" value={item.lender} />
              <Row label="Start token" value={item.start_token} />
              <Row label="Loan amount" value={`${fmt(item.loan_eth, 4)} ETH`} testId="tg-sheet-loan" />
              <Row label="Gross profit" value={`${fmt(item.gross_eth, 6, true)} ETH`} tone="tg-blue" />
              <Row label="Flash-loan fee" value={`-${fmt(item.flash_fee_eth, 6)} ETH`} tone="tg-amber" />
              <Row label="Gas cost (fork)" value={`-${fmt(item.gas_eth, 6)} ETH`} tone="tg-amber" />
              <Row label="Est. gas units" value={int(item.gas_units)} />
              <Row label="Fork block" value={`#${int(item.fork_block)}`} />
              <Row label="Fork status" value={item.fork_passed ? `✅ ${item.fork_status}` : "—"} tone="tg-green" testId="tg-sheet-fork-status" />
            </div>
            <p className="text-[11.5px] tg-muted mt-3 leading-relaxed">
              {item.historical ? "Historical proof from the archive — re-validate on a latest-block fork in the bot before any execution. " : ""}
              ETH values are corrected to the true token price; the scanner still ranks routes by its inverted pricing.{" "}
              Fork results are simulations on a local mainnet fork, not guaranteed earnings.
            </p>
            <ExecutePanel item={item} />
            {bot && (
              <button className="tg-btn ghost w-full mt-4" onClick={openInBot} data-testid="tg-open-bot-btn">
                <Send size={15} /> Re-validate or execute in chat
              </button>
            )}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
};
