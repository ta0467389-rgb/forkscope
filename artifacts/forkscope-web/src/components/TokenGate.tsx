import { useState } from "react";
import { KeyRound } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { api, setToken } from "../lib/api";

const unlockErrorMessage = (error: unknown) => {
  const apiError = error as {
    response?: { status?: number; data?: { detail?: unknown } };
  };
  const status = apiError?.response?.status;
  const detail = apiError?.response?.data?.detail;

  if (status === 401) return "Operator token rejected. Check it and try again.";
  if (status === 403) return "The API denied operator access.";
  if (status === 404) return "The configured backend does not provide the operator status route.";
  if (status === 502 || status === 503 || status === 504) {
    return `Operator API is unavailable (HTTP ${status}). Try again when the backend is healthy.`;
  }
  if (typeof status === "number") {
    return typeof detail === "string" && detail
      ? `Unlock failed (HTTP ${status}): ${detail}`
      : `Unlock failed (HTTP ${status}).`;
  }
  if (error instanceof TypeError) {
    return "Could not reach the operator API. Check the backend URL and CORS configuration.";
  }
  return error instanceof Error && error.message
    ? error.message
    : "Could not reach the operator API. Check the backend URL and try again.";
};

export const TokenGate = ({ onOk }: { onOk: () => void }) => {
  const [value, setValue] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.get("/status", { headers: { "X-Operator-Token": value.trim() } });
      setToken(value.trim());
      onOk();
    } catch (e2) {
      setErr(unlockErrorMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center px-8 md:px-24">
      <form onSubmit={submit} className="rise w-full max-w-md border border-zinc-800 bg-zinc-950/90 backdrop-blur-xl p-8" data-testid="token-gate-form">
        <div className="label-eyebrow mb-6">GLDNPASS-4-SIM / operator console</div>
        <h1 className="font-display text-3xl font-bold tracking-tight mb-2">Restricted.</h1>
        <p className="text-sm text-zinc-400 mb-8">Local fork validation and operator-gated wallet execution. Enter the operator token.</p>
        <div className="flex items-center gap-2 border border-zinc-800 px-3 focus-within:border-[#00E599]">
          <KeyRound className="h-4 w-4 text-zinc-500" />
          <Input
            data-testid="token-gate-input"
            type="password"
            autoComplete="new-password"
            value={value}
            onChange={(e: any) => setValue(e.target.value)}
            placeholder="operator token"
            className="border-0 focus-visible:ring-0 mono bg-transparent"
          />
        </div>
        {err && <div role="alert" aria-live="polite" data-testid="token-gate-error" className="mt-3 text-xs text-red-400 mono">{err}</div>}
        <Button data-testid="token-gate-submit" disabled={busy || !value} className="mt-6 w-full rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa] font-semibold">
          {busy ? "Checking…" : "Unlock console"}
        </Button>
      </form>
    </div>
  );
};
