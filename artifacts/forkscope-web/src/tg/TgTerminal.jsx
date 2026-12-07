import { useCallback, useEffect, useState } from "react";
import { Zap, Activity, Droplets, Route, Archive } from "lucide-react";
import "./tg.css";
import { StatusHeader } from "./StatusHeader";
import { OppCard } from "./OppCard";
import { OppSheet } from "./OppSheet";
import { ForkPanel } from "./ForkPanel";
import { LiquidityPanel, DexPanel } from "./Panels";
import { int } from "./format";
import { WalletProvider } from "./wallet";
import { ConnectWallet } from "./ConnectWallet";
import { BACKEND_URL } from "../lib/api";

const API = `${BACKEND_URL}/api/tg/dashboard`;
const TABS = [
  { key: "feed", label: "Live", icon: Zap },
  { key: "fork", label: "Fork", icon: Activity },
  { key: "liq", label: "Liquidity", icon: Droplets },
  { key: "dex", label: "Routes", icon: Route },
  { key: "archive", label: "Archive", icon: Archive },
];

const Feed = ({ block, onOpen, empty, testId }) => (
  <section className="space-y-3" data-testid={`${testId}-panel`}>
    <div className="flex justify-between px-1">
      <span className="tg-label">{empty.title}</span>
      <span className="tg-label tg-mono">{int(block?.total)} total</span>
    </div>
    {(block?.items || []).length === 0 && (
      <div className="tg-glass p-5 text-center" data-testid={`${testId}-empty`}>
        <div className="tg-scan mb-4" />
        <div className="tg-display font-semibold">{empty.heading}</div>
        <p className="text-[13px] tg-muted mt-2">{empty.body}</p>
      </div>
    )}
    {(block?.items || []).map((item, i) => <OppCard key={item.id} item={item} index={i} onOpen={onOpen} />)}
  </section>
);

export default function TgTerminal() {
  const [data, setData] = useState(null);
  const [tab, setTab] = useState("feed");
  const [open, setOpen] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(API);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json());
      setError(null);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      tg.setHeaderColor?.("#05070d");
      tg.setBackgroundColor?.("#05070d");
    }
    load();
    const params = new URLSearchParams(window.location.search);
    const opp = params.get("opp");
    if (opp) fetch(`${BACKEND_URL}/api/tg/candidate/${opp}`).then((r) => (r.ok ? r.json() : null)).then((c) => c && setOpen(c)).catch(() => null);
    if (params.get("exec")) fetch(API).then((r) => r.json()).then((d) => d.live?.items?.[0] && setOpen(d.live.items[0])).catch(() => null);
    const id = setInterval(load, 10000);
    return () => clearInterval(id);
  }, [load]);

  const [autoOpened, setAutoOpened] = useState(false);
  useEffect(() => {
    if (autoOpened || !data) return;
    if (new URLSearchParams(window.location.search).get("exec") && data.live?.items?.length) setOpen(data.live.items[0]);
    setAutoOpened(true);
  }, [data, autoOpened]);

  const select = (key) => {
    window.Telegram?.WebApp?.HapticFeedback?.selectionChanged?.();
    setTab(key);
  };

  return (
    <WalletProvider projectId={data?.walletconnect_project_id}>
    <div className="tg-root" data-testid="tg-terminal">
      <div className="tg-wrap space-y-5">
        <StatusHeader data={data} onRefresh={load} />
        {!open && <ConnectWallet />}
        {error && <div className="tg-glass p-3 text-sm tg-red" data-testid="tg-error">Feed reconnecting… ({error})</div>}
        {!data && !error && <div className="tg-glass p-6 text-center tg-muted" data-testid="tg-loading"><div className="tg-scan mb-3" />Syncing with mainnet…</div>}
        {data && tab === "feed" && (
          <Feed testId="tg-feed" block={data.live} onOpen={setOpen} empty={{ title: "Live fork-validated feed", heading: "Hunting the next landed route", body: "Only routes that execute profitably on a latest-block mainnet fork appear here." }} />
        )}
        {data && tab === "fork" && <ForkPanel fork={data.fork} />}
        {data && tab === "liq" && <LiquidityPanel liquidity={data.liquidity} />}
        {data && tab === "dex" && <DexPanel dexes={data.dexes} tokens={data.tokens} config={data.config} />}
        {data && tab === "archive" && (
          <Feed testId="tg-archive" block={data.archive} onOpen={setOpen} empty={{ title: "Historical proof archive", heading: "No archived proofs yet", body: "" }} />
        )}
        {data && <p className="text-[11px] tg-amber text-center px-6 leading-relaxed" data-testid="tg-pricing-warning">✅ ETH values corrected to the true token price. Routes are still found and listed by the original scanner.</p>}
        {data && <p className="text-[11px] tg-muted text-center px-6 leading-relaxed">{data.fork?.disclaimer}</p>}
      </div>
      <nav className="tg-tabbar tg-glass" data-testid="tg-tabbar">
        {TABS.map(({ key, label, icon: Icon }) => (
          <button key={key} className={`tg-tab ${tab === key ? "active" : ""}`} onClick={() => select(key)} data-testid={`tg-tab-${key}`}>
            <Icon size={17} /> {label}
          </button>
        ))}
      </nav>
      <OppSheet item={open} bot={data?.bot_username} onClose={() => setOpen(null)} />
    </div>
    </WalletProvider>
  );
}
