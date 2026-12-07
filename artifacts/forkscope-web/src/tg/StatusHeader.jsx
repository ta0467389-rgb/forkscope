import { motion } from "framer-motion";
import { useState } from "react";
import { Blocks, Fuel, Radio, Server, Play } from "lucide-react";
import { fmt, int } from "./format";
import { BACKEND_URL } from "../lib/api";

const Tile = ({ icon: Icon, label, value, accent, testId }) => (
  <div className="tg-glass p-3" data-testid={testId}>
    <div className="flex items-center gap-2 tg-label">
      <Icon size={13} className={accent} /> {label}
    </div>
    <div className="tg-mono text-[17px] mt-1.5 font-medium">{value}</div>
  </div>
);

export const StatusHeader = ({ data, onRefresh }) => {
  const net = data?.network || {};
  const live = net.scanner_running && !net.paused;
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    window.Telegram?.WebApp?.HapticFeedback?.impactOccurred?.("medium");
    await fetch(`${BACKEND_URL}/api/tg/scanner/start`, { method: "POST" }).catch(() => null);
    await onRefresh?.();
    setBusy(false);
  };
  return (
    <motion.header initial={{ opacity: 0, y: -10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5 }}>
      <div className="flex items-center justify-between">
        <div>
          <div className="tg-label">Ethereum · Flash arbitrage</div>
          <h1 className="tg-display text-[26px] leading-tight font-bold mt-1" data-testid="tg-title">
            <span className="tg-gradient-text">FLASHARB</span> TERMINAL
          </h1>
        </div>
        <div className={`tg-chip ${live ? "ok" : "hist"}`} data-testid="tg-scanner-status">
          <span className={`tg-pulse ${live ? "" : "off"}`} /> {live ? "SCANNING" : "IDLE"}
        </div>
      </div>
      <button className="tg-btn w-full mt-4" onClick={start} disabled={busy} data-testid="tg-start-scanner-btn">
        <Play size={15} /> {busy ? "Starting…" : live ? "Scanner running · sweep again" : "START SCANNER"}
      </button>
      <div className="tg-scan mt-4" />
      <div className="grid grid-cols-2 gap-2.5 mt-4">
        <Tile icon={Blocks} label="Block" value={`#${int(net.head)}`} accent="tg-blue" testId="tg-tile-block" />
        <Tile icon={Fuel} label="Gas" value={`${fmt(net.gas_gwei, 3)} gwei`} accent="tg-green" testId="tg-tile-gas" />
        <Tile icon={Radio} label="WebSocket" value={net.websocket ? "Streaming" : "Polling"} accent="tg-blue" testId="tg-tile-ws" />
        <Tile icon={Server} label="Pools live" value={`${int(net.active_pools)} / ${int(net.pools)}`} accent="tg-green" testId="tg-tile-pools" />
      </div>
    </motion.header>
  );
};
