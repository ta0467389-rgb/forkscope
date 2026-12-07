export const fmt = (value, digits = 4, sign = false) => {
  const n = Number(value);
  if (value === null || value === undefined || Number.isNaN(n)) return "—";
  const text = n === 0 || Math.abs(n) >= 10 ** -digits
    ? n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : n.toExponential(2);
  return sign && n > 0 ? `+${text}` : text;
};

export const int = (value) => (value === null || value === undefined ? "—" : Number(value).toLocaleString("en-US"));

export const ago = (ts) => {
  if (!ts) return "—";
  const s = Math.max(0, Date.now() / 1000 - Number(ts));
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

export const routeParts = (route) => String(route || "").split(">");

export const DEX_KIND = {
  v2: "Constant-product",
  v3: "Concentrated",
  balancer: "Weighted",
  curve: "StableSwap",
  v4: "Singleton hooks",
};
