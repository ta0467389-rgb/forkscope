import { useState } from "react";
import { toast } from "sonner";
import { Plus, X } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { api, errMsg } from "../lib/api";
import type { BlacklistEntry } from "../types";

export const Blacklist = ({ list, reload }: { list: BlacklistEntry[]; reload: () => void }) => {
  const [n, setN] = useState<BlacklistEntry>({ symbol: "", address: "", reason: "" });

  const save = async (next: BlacklistEntry[]) => {
    try {
      await api.put("/blacklist", next);
      toast.success("Blacklist updated");
      reload();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const add = () => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(n.address)) {
      toast.error("Invalid token address");
      return;
    }
    save([...list, n]);
    setN({ symbol: "", address: "", reason: "" });
  };

  return (
    <div data-testid="blacklist-panel">
      <div className="grid grid-cols-1 md:grid-cols-[120px_1fr_1fr_auto] gap-2 mb-4">
        <Input data-testid="blacklist-symbol-input" placeholder="SYMBOL" value={n.symbol} onChange={(e: any) => setN({ ...n, symbol: e.target.value })} className="mono rounded-none" />
        <Input data-testid="blacklist-address-input" placeholder="0x token address" value={n.address} onChange={(e: any) => setN({ ...n, address: e.target.value })} className="mono rounded-none" />
        <Input data-testid="blacklist-reason-input" placeholder="reason (fee-on-transfer, rebasing…)" value={n.reason} onChange={(e: any) => setN({ ...n, reason: e.target.value })} className="rounded-none" />
        <Button data-testid="blacklist-add-button" onClick={add} className="rounded-none bg-zinc-100 text-zinc-950 hover:bg-white"><Plus className="h-4 w-4" /></Button>
      </div>
      <div className="mono text-xs">
        {list.map((b) => (
          <div key={b.address} className="flex items-center gap-4 py-2 border-b border-zinc-900" data-testid={`blacklist-row-${b.symbol}`}>
            <span className="w-20 text-zinc-100">{b.symbol}</span>
            <span className="text-zinc-500 flex-1 break-all">{b.address}</span>
            <span className="text-yellow-400/80 font-sans">{b.reason}</span>
            <button data-testid={`blacklist-remove-${b.symbol}`} onClick={() => save(list.filter((x) => x.address !== b.address))} className="text-zinc-600 hover:text-red-400 transition-colors">
              <X className="h-4 w-4" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};
