import { useState } from "react";
import { Rocket, ShieldCheck, Loader2 } from "lucide-react";
import { useWallet } from "./wallet";
import { ConnectWallet } from "./ConnectWallet";
import { BACKEND_URL } from "../lib/api";

const API = BACKEND_URL;
const initData = () => window.Telegram?.WebApp?.initData || "";
const hex = (n) => `0x${BigInt(n).toString(16)}`;

async function api(path, body) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Tg-Init-Data": initData() },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
  return data;
}

export const ExecutePanel = ({ item }) => {
  const { projectId, account, request } = useWallet();
  const [step, setStep] = useState("idle");
  const [msg, setMsg] = useState(null);
  const [pre, setPre] = useState(null);

  const preflight = async () => {
    setStep("preflight");
    setMsg(null);
    try {
      const result = await api(`/api/tg/candidate/${item.id}/preflight`, { account });
      setPre(result);
      if (!result.ready) setMsg(result.reason || "Not ready");
    } catch (err) {
      setMsg(err.message);
    }
    setStep("idle");
  };

  const send = async (tx, record) => {
    setStep("signing");
    setMsg("Confirm the transaction in your wallet…");
    try {
      const gas = tx.gas_estimate ? hex(Math.ceil(Number(tx.gas_estimate) * 1.25)) : undefined;
      const hash = await request({
        method: "eth_sendTransaction",
        params: [{ from: account, to: tx.to, data: tx.data, value: tx.value || "0x0", ...(gas ? { gas } : {}) }],
      });
      setMsg(`Sent ✅ ${hash}`);
      setPre(null);
      if (record) {
        await api("/api/tg/trades/record", { candidate_id: item.id, account, tx_hash: hash }).catch((e) => setMsg(`Sent ✅ ${hash} · not recorded: ${e.message}`));
      }
    } catch (err) {
      setMsg(err.message || "Transaction rejected");
    }
    setStep("idle");
  };

  if (!projectId) return <div className="tg-glass p-3 text-[12px] tg-muted mt-4" data-testid="tg-exec-unavailable">Wallet execution needs a WalletConnect project ID.</div>;
  if (item.historical) return <div className="tg-glass p-3 text-[12px] tg-amber mt-4" data-testid="tg-exec-historical">Archive proofs can't be executed — re-validate in chat first.</div>;

  return (
    <div className="tg-glass p-4 mt-4 space-y-3" data-testid="tg-exec-panel">
      <span className="tg-label">Live mainnet execution · your wallet signs</span>
      <ConnectWallet />
      {account && !pre?.ready && (
        <button className="tg-btn ghost w-full" onClick={preflight} disabled={step !== "idle"} data-testid="tg-preflight-btn">
          {step === "preflight" ? <Loader2 size={15} className="animate-spin" /> : <ShieldCheck size={15} />} Run mainnet preflight
        </button>
      )}
      {pre && !pre.ready && pre.allowlist_transaction && (
        <button className="tg-btn ghost w-full" onClick={() => send(pre.allowlist_transaction, false)} disabled={step !== "idle"} data-testid="tg-allowlist-btn">Approve token on executor</button>
      )}
      {pre?.ready && (
        <>
          <div className="text-[12px] tg-mono space-y-1">
            <div className="flex justify-between"><span className="tg-muted">Est. gas fee</span><span>{Number(pre.estimated_gas_fee_eth).toFixed(6)} ETH</span></div>
            <div className="flex justify-between"><span className="tg-muted">Min profit</span><span>{Number(pre.minimum_profit_eth).toFixed(6)} ETH</span></div>
          </div>
          <button className="tg-btn w-full" onClick={() => send(pre.transaction, true)} disabled={step !== "idle"} data-testid="tg-execute-btn">
            <Rocket size={15} /> Execute on mainnet
          </button>
        </>
      )}
      {msg && <div className="text-[12px] tg-amber" data-testid="tg-exec-message">{msg}</div>}
      <p className="text-[11px] tg-muted">A reverted transaction still costs gas. Operators only; LIVE mode required.</p>
    </div>
  );
};
