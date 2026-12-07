import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { api, errMsg } from "../lib/api";
import type { EngineStatus } from "../types";

const SYMBOLS = ["WETH", "DAI", "WBTC", "LINK", "UNI", "AAVE", "AMPL", "CRV", "LDO", "PEPE", "SHIB", "MKR", "wstETH"];

export const Allowlist = ({ e, reload }: { e: EngineStatus | undefined; reload: () => void }) => {
  const allowed = new Set(e?.allowed_tokens || []);
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const submissionInProgress = useRef(false);
  if (e?.adapter !== "atomic_flash") return null;

  const toggle = (s: string) => {
    const n = new Set(pick);
    n.has(s) ? n.delete(s) : n.add(s);
    setPick(n);
  };
  const send = async () => {
    if (submissionInProgress.current) return;
    submissionInProgress.current = true;
    setConfirmOpen(false);
    setBusy(true);
    try {
      const r = await api.post("/executor/allow-tokens", { symbols: Array.from(pick) });
      toast.success(`Sent ${r.data.tx_hashes.length} private setTokenAllowed tx`);
      setPick(new Set());
      reload();
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      submissionInProgress.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-zinc-800 pt-3" data-testid="allowlist-panel">
      <div className="label-eyebrow mb-2">executor token allowlist {e?.executor_paused ? "· PAUSED" : ""}</div>
      <div className="flex flex-wrap gap-1.5">
        {SYMBOLS.map((s) => (
          <button
            key={s}
            data-testid={`allowlist-token-${s}`}
            disabled={allowed.has(s)}
            onClick={() => toggle(s)}
            className={`mono text-[11px] px-2 py-1 border transition-colors ${
              allowed.has(s) ? "border-green-500/60 text-green-500" : pick.has(s) ? "border-[#00E599] bg-[#00E599]/10 text-white" : "border-zinc-700 text-zinc-400 hover:text-white"
            }`}
          >
            {s}
          </button>
        ))}
      </div>
      <div className="text-[11px] text-zinc-500 mt-2">Green = allowed on-chain. Routes need WETH + the token allowed. Submission signs private Flashbots transactions; review the selection before confirming.</div>
      <Button data-testid="allowlist-send-button" disabled={!pick.size || busy || !e?.owner_check.ok} onClick={() => setConfirmOpen(true)} variant="outline" className="w-full rounded-none mt-2 border-zinc-700 text-xs">
        {e?.owner_check.ok ? `Allow ${pick.size || ""} selected` : "Needs owner key"}
      </Button>
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="rounded-none bg-zinc-950 border-yellow-500/50" data-testid="allowlist-confirm-dialog">
          <DialogHeader>
            <DialogTitle className="font-display">Confirm on-chain token allowlist</DialogTitle>
            <DialogDescription>
              This submits owner-signed <code>setTokenAllowed</code> transaction(s) through Flashbots Protect. Allowing a token lets the executor use it in eligible routes; it may incur gas and does not guarantee a route is safe or profitable.
            </DialogDescription>
          </DialogHeader>
          <div data-testid="allowlist-confirm-symbols" className="mono border border-zinc-800 p-3 text-sm">
            {Array.from(pick).join(", ")}
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmOpen(false)} data-testid="allowlist-confirm-cancel">Cancel</Button>
            <Button data-testid="allowlist-confirm-submit" disabled={busy || !e?.owner_check.ok} onClick={() => void send()} className="rounded-none bg-yellow-400 text-zinc-950 hover:bg-yellow-300">
              Submit allowlist transaction(s)
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
