export type Eip1193Provider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  providers?: Eip1193Provider[];
  isMetaMask?: boolean;
  isPhantom?: boolean;
};

/** Prefer the standard EIP-1193 injection; use wallet-specific fallbacks when absent. */
export function preferInjectedWalletRoot(
  standard?: Eip1193Provider,
  fallback?: Eip1193Provider,
): Eip1193Provider | undefined {
  if (standard && typeof standard.request === "function") return standard;
  if (fallback && typeof fallback.request === "function") return fallback;
  return standard ?? fallback;
}

/** Prefer Phantom when available; otherwise use MetaMask or the first usable provider. */
export function selectInjectedWallet(
  root?: Eip1193Provider,
  preferPhantom = false,
): Eip1193Provider {
  if (!root || typeof root.request !== "function") {
    throw new Error(
      "No compatible browser wallet was detected. Install or unlock an EIP-1193 wallet extension, then reload this site.",
    );
  }
  if (preferPhantom) return root;
  const providers = Array.isArray(root.providers)
    ? root.providers.filter((provider) => provider && typeof provider.request === "function")
    : [];
  return (
    providers.find((provider) => provider.isPhantom) ??
    providers.find((provider) => provider.isMetaMask) ??
    providers[0] ??
    root
  );
}

export function normalizeWalletAccount(value: unknown): string | undefined {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) ? value : undefined;
}

export function normalizeWalletAccounts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeWalletAccount).filter((account): account is string => Boolean(account));
}

export function normalizeWalletChainId(value: unknown): string | undefined {
  return typeof value === "string" && /^0x[0-9a-fA-F]+$/i.test(value) ? value : undefined;
}

export function isEthereumMainnetChainId(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    return BigInt(value) === 1n;
  } catch {
    return false;
  }
}

export function walletConnectionErrorMessage(cause: unknown): string {
  const error = cause && typeof cause === "object" ? (cause as Record<string, unknown>) : {};
  const code = error.code;
  const message = typeof error.message === "string" ? error.message : "";
  if (code === 4001 || /user rejected|user denied|request rejected/i.test(message)) {
    return "Wallet connection was declined. Click Connect browser wallet again and approve account access in your wallet if you want to connect.";
  }
  if (code === -32002 || /request.{0,20}pending|already pending/i.test(message)) {
    return "A wallet request is already pending. Open your wallet extension and approve or dismiss that request, then try again.";
  }
  if (code === 4100 || /unauthorized/i.test(message)) {
    return "The wallet has not authorized this site. Reconnect and approve account access in the wallet.";
  }
  if (code === 4900 || code === 4901) {
    return "The wallet is disconnected from the network. Unlock or reconnect the wallet, then try again.";
  }
  return message.trim() || "The wallet connection failed before an account could be read. Check that the wallet is unlocked and try again.";
}

export async function requestBrowserWallet(
  root: Eip1193Provider | undefined,
  method: string,
  params?: unknown[],
  preferPhantom = false,
) {
  const provider = selectInjectedWallet(root, preferPhantom);
  return provider.request({ method, ...(params ? { params } : {}) });
}

export async function connectEvmWallet(root?: Eip1193Provider, preferPhantom = false) {
  const provider = selectInjectedWallet(root, preferPhantom);
  const accounts = normalizeWalletAccounts(
    await provider.request({ method: "eth_requestAccounts" }),
  );
  const account = accounts[0];
  if (!account) {
    throw new Error("The wallet returned no account. Unlock it and approve account access for this site.");
  }
  const chainId = normalizeWalletChainId(
    await provider.request({ method: "eth_chainId" }),
  );
  if (!chainId) {
    throw new Error("The wallet returned an invalid chain ID. Reconnect your wallet and try again.");
  }
  const rawBalance = await provider.request({
    method: "eth_getBalance",
    params: [account, "latest"],
  });
  if (typeof rawBalance !== "string" || !/^0x[0-9a-f]+$/i.test(rawBalance)) {
    throw new Error("The wallet returned an invalid public balance. Check its network connection and try again.");
  }
  return { provider, account, chainId, balanceWei: BigInt(rawBalance).toString() };
}
