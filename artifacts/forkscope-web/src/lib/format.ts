export const fmtEth = (v: number | null | undefined, d = 6): string =>
  v === null || v === undefined || Number.isNaN(v) ? "—" : v.toFixed(d);

export const fmtGwei = (v: number | null | undefined): string =>
  v === null || v === undefined ? "—" : v < 1 ? v.toFixed(3) : v.toFixed(2);

export const short = (a?: string | null, n = 6): string => (a ? `${a.slice(0, n)}…${a.slice(-4)}` : "—");

export const timeAgo = (value: string | number): string => {
  const timestamp = typeof value === "number" && value < 1e12 ? value * 1000 : new Date(value).getTime();
  const s = Math.max(0, (Date.now() - timestamp) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
};

export const CLASS_COLOR: Record<string, string> = {
  real: "text-zinc-400 border-zinc-700",
  bug: "text-red-400 border-red-500/50",
  guard: "text-yellow-400 border-yellow-500/40",
  infra: "text-orange-400 border-orange-500/40",
  config: "text-sky-400 border-sky-500/40",
  capacity: "text-violet-300 border-violet-500/40",
  unclassified: "text-zinc-300 border-zinc-600",
};

export const STATUS_COLOR: Record<string, string> = {
  rejected: "text-zinc-500",
  executable: "text-[#00E599]",
  bundle_sim_ok: "text-[#00E599]",
  submitted: "text-yellow-400",
  landed: "text-green-500",
  not_included: "text-red-400",
};
