import { toast } from "sonner";
import { api, errMsg } from "../lib/api";
import type { Mode } from "../types";

const MODES = ["observe", "simulate", "live"] as const;
const ACTIVE: Record<(typeof MODES)[number], string> = {
  observe: "bg-zinc-100 text-zinc-950",
  simulate: "bg-yellow-400 text-zinc-950",
  live: "bg-red-600 text-white",
};

export const ModeToggle = ({ mode, onDone }: { mode: Mode; onDone: () => void }) => {
  const set = async (m: Mode) => {
    try {
      const confirm = m === "live" ? window.prompt("Type LIVE to enable operator-gated mainnet execution. Every trade still requires a fresh fork pass and wallet approval.") : undefined;
      if (m === "live" && confirm !== "LIVE") return;
      await api.post("/mode", { mode: m, confirm });
      toast.success(`Mode: ${m}`);
      onDone();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <>
      <div className="flex border border-zinc-800" data-testid="mode-toggle">
        {MODES.map((m) => (
          <button
            key={m}
            data-testid={`mode-${m}-button`}
            onClick={() => set(m)}
            disabled={mode === m}
            className={`mono text-[11px] uppercase tracking-widest px-3 h-10 transition-colors ${
              mode === m ? ACTIVE[m] : "text-zinc-400 hover:bg-zinc-800 hover:text-white"
            }`}
          >
            {m}
          </button>
        ))}
      </div>
      <span className="mono text-[10px] uppercase tracking-wider text-zinc-500 px-2" data-testid="live-mode-policy">
        Live · fresh proof + wallet
      </span>
    </>
  );
}
