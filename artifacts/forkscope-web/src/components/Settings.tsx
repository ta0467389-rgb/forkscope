import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { api, errMsg } from "../lib/api";
import { short } from "../lib/format";
import { validateGuardrailForm } from "../lib/guardrailValidation";
import type { StatusResponse } from "../types";
import { ExecutorTokenAllowlist } from "./ExecutorTokenAllowlist";
import { DeployAtomicFlashExecutorButton } from "./DeployAtomicFlashExecutorButton";

const FIELDS: { key: string; label: string; hint: string; step?: string; min?: number; max?: number }[] = [
  { key: "min_trade_eth", label: "Min trade size (ETH eq.)", hint: "Routes below 5 ETH equivalent stay out of live preflight", step: "any", min: 5 },
  { key: "max_trade_weth", label: "Max trade size (ETH eq.)", hint: "Hard ceiling 10,000 ETH; available flash liquidity may be lower", step: "any", max: 10000 },
  { key: "max_gas_gwei", label: "Max gas price (gwei)", hint: "buffered next-block price cap", step: "any" },
  { key: "daily_loss_limit_eth", label: "Daily loss limit (ETH)", hint: "Guardrail for any future execution policy", step: "any" },
  { key: "min_profit_eth", label: "Min net profit (ETH)", hint: "At least 1 ETH after gas; 5 ETH and 10 ETH tiers are reported separately", step: "any", min: 1 },
  { key: "priority_tip_gwei", label: "Priority tip (gwei)", hint: "paid to the builder", step: "any" },
  { key: "base_fee_buffer_blocks", label: "Base-fee buffer (blocks)", hint: "+12.5% worst case per block", step: "1" },
  { key: "quote_tolerance_bps", label: "Fork quote tolerance (bps)", hint: "mainnet fork vs original scanner", step: "any" },
  { key: "max_lag_blocks", label: "Max RPC lag (blocks)", hint: "pause when heads disagree more", step: "1" },
  { key: "max_sims_per_block", label: "Fork checks per block", hint: "mainnet fork validation budget", step: "1" },
  { key: "min_pool_weth", label: "Min pool WETH", hint: "pool discovery filter", step: "any" },
];

export const Settings = ({ s, reload }: { s: StatusResponse | null; reload: () => void }) => {
  const [form, setForm] = useState<Record<string, string>>({});
  const [startTokens, setStartTokens] = useState("");
  const [legs, setLegs] = useState<number[]>([2, 3, 4, 5, 6]);
  const [hubs, setHubs] = useState("");
  const [saving, setSaving] = useState(false);
  const c = s?.config;

  useEffect(() => {
    if (!c) return;
    const f: Record<string, string> = { executor_address: c.executor_address || "" };
    FIELDS.forEach(({ key }) => {
      const v = (c as any)[key];
      f[key] = v === null || v === undefined ? "" : String(v);
    });
    setForm(f);
    setStartTokens((c.start_tokens || ["WETH"]).join(","));
    setLegs(c.leg_counts && c.leg_counts.length ? c.leg_counts : [2, 3, 4, 5, 6]);
    setHubs((c.hub_tokens || []).join(","));
    // only when the server copy changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c && JSON.stringify(c)]);

  const save = async () => {
    if (!c) {
      toast.error("Configuration is not loaded yet. Retry the status request before saving.");
      return;
    }
    if (saving) return;
    const validationError = validateGuardrailForm(form, FIELDS);
    if (validationError) {
      toast.error(validationError);
      return;
    }
    const executorAddress = (form.executor_address || "").trim();
    const body: Record<string, any> = { executor_address: executorAddress || undefined };
    FIELDS.forEach(({ key }) => {
      if ((form[key] || "").trim() !== "") body[key] = Number(form[key]);
    });
    if ((form.max_trade_weth || "").trim() === "") body.clear_max_trade = true;
    const startList = startTokens.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    if (startList.length) body.start_tokens = startList;
    if (legs.length) body.leg_counts = legs;
    const hubList = hubs.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    if (hubList.length) body.hub_tokens = hubList;
    setSaving(true);
    try {
      await api.put("/config", body);
      toast.success("Guardrails saved");
      reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6" data-testid="settings-panel">
      <div className="lg:col-span-2 space-y-4">
        <div className="border border-zinc-800 p-4 space-y-3" data-testid="scanner-panel">
          <div className="label-eyebrow">original scanner + opportunity finder · start token + route depth</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <Label className="label-eyebrow">Start token(s)</Label>
              <Input
                data-testid="setting-start_tokens"
                value={startTokens}
                onChange={(e: any) => setStartTokens(e.target.value)}
                placeholder="WETH, USDC, WBTC…"
                className="mono rounded-none mt-1 text-xs"
              />
              <div className="text-[11px] text-zinc-500 mt-1">Route principal + flash-loan asset. Any registered ERC-20 works, not just WETH.</div>
            </div>
            <div>
              <Label className="label-eyebrow">Hub tokens (intermediate hops)</Label>
              <Input
                data-testid="setting-hub_tokens"
                value={hubs}
                onChange={(e: any) => setHubs(e.target.value)}
                className="mono rounded-none mt-1 text-xs"
              />
              <div className="text-[11px] text-zinc-500 mt-1">Wider hub set = more loops per block, more RPC work.</div>
            </div>
          </div>
          <div>
            <Label className="label-eyebrow">Route legs</Label>
            <div className="flex gap-1 mt-1" data-testid="setting-leg_counts">
              {[2, 3, 4, 5, 6].map((n) => (
                <button
                  key={n}
                  type="button"
                  data-testid={`legs-toggle-${n}`}
                  onClick={() => setLegs((cur) => (cur.includes(n) ? cur.filter((x) => x !== n) : [...cur, n].sort()))}
                  className={`mono text-[11px] px-3 py-1 border transition-colors ${legs.includes(n) ? "border-[#00E599] bg-[#00E599]/10 text-white" : "border-zinc-700 text-zinc-400 hover:text-white"}`}
                >
                  {n}-leg
                </button>
              ))}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1">Each depth is scanned and sized independently; 2-leg is the classic cross-DEX loop.</div>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {FIELDS.map((f) => (
          <div key={f.key}>
            <Label className="label-eyebrow">{f.label}</Label>
            <Input
              data-testid={`setting-${f.key}`}
              type="number"
              min={f.min ?? 0}
              max={f.max}
              step={f.step}
              value={form[f.key] ?? ""}
              onChange={(e: any) => setForm((current) => ({ ...current, [f.key]: e.target.value }))}
              className="mono rounded-none mt-1 focus-visible:ring-1 focus-visible:ring-[#00E599]"
            />
            <div className="text-[11px] text-zinc-500 mt-1">{f.hint}</div>
          </div>
        ))}
        </div>
      </div>
      <div className="border border-zinc-800 p-4 space-y-3">
          <div className="label-eyebrow">execution safeguards</div>
        <div>
          <Label className="label-eyebrow">Executor contract</Label>
          <Input
            data-testid="setting-executor_address"
            value={form.executor_address ?? ""}
            onChange={(e: any) => setForm((current) => ({ ...current, executor_address: e.target.value }))}
            placeholder="0x… deployed AtomicFlashExecutor"
            className="mono rounded-none mt-1 text-xs"
          />
          <div className="mt-1 text-[11px] text-zinc-500">
            Use an existing executor or deploy AtomicFlashExecutor with the connected owner wallet.
          </div>
        </div>
        <DeployAtomicFlashExecutorButton
          reload={reload}
          currentAddress={c?.executor_address || undefined}
        />
        <div className="mono text-xs space-y-1" data-testid="readiness-list">
          <div className="text-green-500">Mainnet-fork validation stays local</div>
          <div className="text-zinc-400">
            {s?.engine.live_mainnet_execution_enabled
              ? "Live execution is enabled by deployment policy; operator LIVE confirmation and fresh fork checks are still required."
              : "Live transaction submission is disabled by deployment policy."}
          </div>
          <div className="text-zinc-400">Privy server execution requires a ready wallet, current signed consent, and saved loss limits.</div>
          <div>executor contract: <span className="text-zinc-300">{form.executor_address ? short(form.executor_address) : "not configured"}</span></div>
          <div>executor profile: <span className="text-zinc-300">detected from on-chain protocol getters during preflight</span></div>
          <div>fork validator: <span className="text-zinc-300">{s?.engine.fork?.enabled ? "Anvil available" : "Anvil unavailable"}</span></div>
        </div>
        <Button data-testid="settings-save-button" disabled={saving || !c} onClick={save} className="w-full rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa] disabled:opacity-50">
          {saving ? "Saving…" : "Save guardrails"}
        </Button>
        <ExecutorTokenAllowlist executorAddress={c?.executor_address} />
      </div>
    </div>
  );
};
