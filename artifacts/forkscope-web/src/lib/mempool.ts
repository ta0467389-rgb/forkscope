export const ETHEREUM_MEMPOOL_WS = "wss://ethereum-rpc.publicnode.com";

const SWAP_METHODS: Record<string, string> = {
  "0x38ed1739": "Uniswap V2 · swapExactTokensForTokens",
  "0x7ff36ab5": "Uniswap V2 · swapExactETHForTokens",
  "0x18cbafe5": "Uniswap V2 · swapExactTokensForETH",
  "0x8803dbee": "Uniswap V2 · swapTokensForExactTokens",
  "0x4a25d94a": "Uniswap V2 · swapTokensForExactETH",
  "0xfb3bdb41": "Uniswap V2 · swapETHForExactTokens",
  "0x5c11d795": "Uniswap V2 · fee-on-transfer swap",
  "0xb858183f": "Uniswap V3 · exactInput",
  "0x04e45aaf": "Uniswap V3 · exactInputSingle",
  "0x09b81346": "Uniswap V3 · exactOutput",
  "0x5023b4df": "Uniswap V3 · exactOutputSingle",
};

export type PendingTransaction = {
  hash: string;
  from: string;
  to: string;
  input: string;
  method: string;
  gasLimitRaw: string;
  valueWeiRaw: string;
  gasPriceWeiRaw?: string;
  maxFeePerGasWeiRaw?: string;
  maxPriorityFeePerGasWeiRaw?: string;
  firstSeenAt: number;
};

const asBigInt = (value: string | undefined): bigint | null => {
  if (!value) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
};

const formatUnits = (raw: string | undefined, decimals: bigint, places: number): string => {
  const value = asBigInt(raw);
  if (value === null || value < 0n) return "—";
  const whole = value / decimals;
  const fraction = (value % decimals).toString().padStart(decimals.toString().length - 1, "0");
  const visible = fraction.slice(0, places).replace(/0+$/, "");
  return visible ? `${whole.toString()}.${visible}` : whole.toString();
};

export const formatWeiAsEth = (rawWei: string | undefined): string =>
  formatUnits(rawWei, 1_000_000_000_000_000_000n, 8);

export const formatWeiAsGwei = (rawWei: string | undefined): string =>
  formatUnits(rawWei, 1_000_000_000n, 3);

export const formatRawInteger = (raw: string | undefined): string => {
  const value = asBigInt(raw);
  return value === null || value < 0n ? "—" : value.toString();
};

export const identifySwapMethod = (input: string | undefined): string | null => {
  if (!input || input.length < 10) return null;
  return SWAP_METHODS[input.slice(0, 10).toLowerCase()] ?? null;
};

export const pendingTransactionFromRpc = (
  value: Record<string, unknown>,
  firstSeenAt = Date.now(),
): PendingTransaction | null => {
  const hash = typeof value.hash === "string" ? value.hash : "";
  const from = typeof value.from === "string" ? value.from : "";
  const to = typeof value.to === "string" ? value.to : "";
  const input = typeof value.input === "string"
    ? value.input
    : typeof value.data === "string" ? value.data : "";
  const method = identifySwapMethod(input);
  if (!hash || !from || !to || !method) return null;

  const rawField = (field: string): string | undefined => {
    const fieldValue = value[field];
    return typeof fieldValue === "string" ? fieldValue : undefined;
  };

  return {
    hash,
    from,
    to,
    input,
    method,
    gasLimitRaw: rawField("gas") ?? "0x0",
    valueWeiRaw: rawField("value") ?? "0x0",
    gasPriceWeiRaw: rawField("gasPrice"),
    maxFeePerGasWeiRaw: rawField("maxFeePerGas"),
    maxPriorityFeePerGasWeiRaw: rawField("maxPriorityFeePerGas"),
    firstSeenAt,
  };
};

export const maxFeeCostWeiRaw = (transaction: PendingTransaction): string | undefined => {
  const gasLimit = asBigInt(transaction.gasLimitRaw);
  const feePerGas = asBigInt(transaction.maxFeePerGasWeiRaw ?? transaction.gasPriceWeiRaw);
  if (gasLimit === null || feePerGas === null || gasLimit <= 0n || feePerGas < 0n) return undefined;
  return (gasLimit * feePerGas).toString();
};
