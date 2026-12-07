import {
  isEthereumMainnetChainId,
  walletConnectionErrorMessage,
  type Eip1193Provider,
} from "./injected-wallet";

export type { Eip1193Provider } from "./injected-wallet";

type ConnectedWallet = {
  provider: Eip1193Provider;
  account: string;
};

export const MAINNET_CHAIN_ID = "0x1";
export const isEvmAddress = (value: string) => /^0x[0-9a-fA-F]{40}$/.test(value);

let activeProvider: Eip1193Provider | undefined;
let activeProviderName = "Browser wallet";
let activeAccount = "";
const walletConnectionListeners = new Set<(connection: ConnectedWallet) => void>();

const publishConnection = (provider: Eip1193Provider, account: string) => {
  for (const listener of walletConnectionListeners) {
    try {
      listener({ provider, account });
    } catch {
      // A UI subscriber must not interrupt wallet state updates.
    }
  }
};

export const rememberWalletConnection = (
  provider: Eip1193Provider,
  account: string,
  name = "Browser wallet",
) => {
  activeProvider = provider;
  activeProviderName = name;
  activeAccount = account;
  publishConnection(provider, account);
};

export const clearWalletConnection = (provider?: Eip1193Provider) => {
  const currentProvider = provider || activeProvider;
  if (!currentProvider || activeProvider !== currentProvider) return;
  const disconnectedProvider = activeProvider;
  activeProvider = undefined;
  activeProviderName = "Browser wallet";
  activeAccount = "";
  publishConnection(disconnectedProvider, "");
};

export const subscribeToWalletConnection = (listener: (connection: ConnectedWallet) => void) => {
  walletConnectionListeners.add(listener);
  return () => {
    walletConnectionListeners.delete(listener);
  };
};

export const connectedWalletProvider = () => activeProvider;
export const connectedWalletAccount = () => activeAccount;
export const walletProvider = () => activeProvider;
export const walletProviderName = () => activeProviderName;

export const walletErrorMessage = walletConnectionErrorMessage;

export const switchToMainnet = async (provider: Eip1193Provider) => {
  let chainId = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
  if (!isEthereumMainnetChainId(chainId)) {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: MAINNET_CHAIN_ID }],
    });
    chainId = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
  }
  if (!isEthereumMainnetChainId(chainId)) {
    throw new Error("Switch the connected wallet to Ethereum Mainnet to continue.");
  }
};

export const sendWalletTransaction = (
  provider: Eip1193Provider,
  transaction: Record<string, unknown>,
) => provider.request({ method: "eth_sendTransaction", params: [transaction] });
