// BrowserWallet.tsx
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  clearWalletConnection,
  rememberWalletConnection,
} from "../lib/evmWallet";
import {
  connectEvmWallet,
  normalizeWalletAccounts,
  normalizeWalletChainId,
  preferInjectedWalletRoot,
  requestBrowserWallet,
  selectInjectedWallet,
  walletConnectionErrorMessage,
  type Eip1193Provider,
} from "../lib/injected-wallet";

type InjectedWalletProvider = Eip1193Provider & {
  providers?: InjectedWalletProvider[];
  isMetaMask?: boolean;
  isCoinbaseWallet?: boolean;
  isRabby?: boolean;
  isBraveWallet?: boolean;
  isTrust?: boolean;
  isPhantom?: boolean;
};

type WalletOption = {
  id: string;
  name: string;
};

type WalletContextValue = {
  address: string;
  chainId: string;
  balance: string;
  provider: Eip1193Provider | undefined;
  connecting: boolean;
  error: string;
  providers: WalletOption[];
  selectedProviderId: string;
  selectProvider: (providerId: string) => void;
  requestWallet: (method: string, params?: unknown[]) => Promise<unknown>;
  connectExternalProvider: (
    provider: Eip1193Provider,
    name: string,
  ) => Promise<void>;
  connect: () => Promise<{ address: string; chainId: string }>;
  refresh: () => Promise<void>;
  disconnect: () => void;
};

declare global {
  interface Window {
    ethereum?: InjectedWalletProvider;
    phantom?: { ethereum?: InjectedWalletProvider };
  }
}

const WalletContext = createContext<WalletContextValue | null>(null);

function getWalletName(
  provider: InjectedWalletProvider,
  index: number,
  preferredName?: string,
) {
  if (preferredName) return preferredName;
  if (provider.isPhantom) return "Phantom";
  if (provider.isMetaMask) return "MetaMask";
  if (provider.isCoinbaseWallet) return "Coinbase Wallet";
  if (provider.isRabby) return "Rabby";
  if (provider.isBraveWallet) return "Brave Wallet";
  if (provider.isTrust) return "Trust Wallet";
  return index === 0 ? "Browser wallet" : `Browser wallet ${index + 1}`;
}

function formatNativeBalance(rawBalance: unknown) {
  if (typeof rawBalance !== "string" || !/^0x[0-9a-f]+$/i.test(rawBalance)) {
    throw new Error("The wallet returned an invalid balance.");
  }

  const wei = BigInt(rawBalance);
  const unit = 1_000_000_000_000_000_000n;
  const whole = wei / unit;
  const fraction = (wei % unit).toString().padStart(18, "0").slice(0, 4);

  return `${whole}.${fraction}`;
}

function formatChainLabel(chainId: string) {
  const chain = Number.parseInt(chainId, 16);
  return `Chain ${Number.isFinite(chain) ? chain : chainId || "unavailable"}`;
}

export function BrowserWalletProvider({ children }: { children: ReactNode }) {
  const providersRef = useRef(new Map<string, InjectedWalletProvider>());
  const providerNamesRef = useRef(new Map<string, string>());
  const selectedIdRef = useRef("");
  const connectInFlightRef = useRef(false);
  const manuallyDisconnectedRef = useRef(false);
  const userSelectedProviderRef = useRef(false);
  const walletOperationQueueRef = useRef<Promise<void>>(Promise.resolve());

  const [address, setAddress] = useState("");
  const [chainId, setChainId] = useState("");
  const [balance, setBalance] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [providers, setProviders] = useState<WalletOption[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState("");

  const registerProvider = useCallback(
    (id: string, name: string, provider: InjectedWalletProvider) => {
      const existing = [...providersRef.current.entries()].find(
        ([, value]) => value === provider,
      );
      const finalId = existing?.[0] ?? id;

      if (providersRef.current.has(finalId)) {
        if (name === "Phantom") {
          providerNamesRef.current.set(finalId, "Phantom");
          setProviders((current) =>
            current
              .map((option) =>
                option.id === finalId ? { ...option, name: "Phantom" } : option,
              )
              .sort((a, b) => a.name.localeCompare(b.name)),
          );
          if (!userSelectedProviderRef.current) {
            selectedIdRef.current = finalId;
            setSelectedProviderId(finalId);
          }
        }
        return finalId;
      }

      providersRef.current.set(finalId, provider);
      providerNamesRef.current.set(finalId, name);
      setProviders((current) =>
        [...current, { id: finalId, name }].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      );

      if (
        !userSelectedProviderRef.current &&
        (name === "Phantom" || !selectedIdRef.current)
      ) {
        selectedIdRef.current = finalId;
        setSelectedProviderId(finalId);
      }
      return finalId;
    },
    [],
  );

  const getActiveProvider = useCallback(() => {
    const selected = providersRef.current.get(selectedIdRef.current);
    if (selected?.request) return selected;

    const root = preferInjectedWalletRoot(
      window.phantom?.ethereum,
      window.ethereum,
    );
    try {
      return selectInjectedWallet(
        root,
        providerNamesRef.current.get(selectedIdRef.current) === "Phantom" ||
          Boolean(window.phantom?.ethereum),
      ) as InjectedWalletProvider;
    } catch {
      return undefined;
    }
  }, []);

  const runWalletOperation = useCallback(async <T,>(operation: () => Promise<T>) => {
    const previous = walletOperationQueueRef.current;
    let release = () => {};
    walletOperationQueueRef.current = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }, []);

  const refreshProvider = useCallback(
    async (provider: InjectedWalletProvider, authorizedAccount?: string) => {
      await runWalletOperation(async () => {
        const preferPhantom =
          provider === window.phantom?.ethereum ||
          providerNamesRef.current.get(selectedIdRef.current) === "Phantom";
        const rawAccounts = authorizedAccount
          ? [authorizedAccount]
          : await requestBrowserWallet(
              provider,
              "eth_accounts",
              undefined,
              preferPhantom,
            );
        const rawChainId = await requestBrowserWallet(
          provider,
          "eth_chainId",
          undefined,
          preferPhantom,
        );

        const account = normalizeWalletAccounts(rawAccounts)[0] ?? "";
        const activeChainId = normalizeWalletChainId(rawChainId) ?? "";

        setChainId(activeChainId);
        setAddress(account);

        if (!account) {
          setBalance("");
          clearWalletConnection(provider);
          return;
        }

        const walletName =
          providerNamesRef.current.get(selectedIdRef.current) ||
          (provider === window.phantom?.ethereum
            ? "Phantom"
            : getWalletName(provider, 0));
        rememberWalletConnection(provider, account, walletName);
        try {
          const rawBalance = await requestBrowserWallet(
            provider,
            "eth_getBalance",
            [account, "latest"],
            preferPhantom,
          );
          setBalance(formatNativeBalance(rawBalance));
          setError("");
        } catch (cause) {
          setBalance("");
          setError(`Connected to the wallet, but its ETH balance could not be read: ${walletConnectionErrorMessage(cause)}`);
        }
      });
    },
    [runWalletOperation],
  );

  const requestWallet = useCallback(
    async (method: string, params?: unknown[]) => {
      const provider = getActiveProvider();
      if (!provider) {
        throw new Error(
          "No browser wallet detected. Install or enable a wallet extension, then reload this page.",
        );
      }
      const preferPhantom =
        provider === window.phantom?.ethereum ||
        providerNamesRef.current.get(selectedIdRef.current) === "Phantom";
      return runWalletOperation(() =>
        requestBrowserWallet(provider, method, params, preferPhantom),
      );
    },
    [getActiveProvider, runWalletOperation],
  );

  const connect = useCallback(async () => {
    if (connectInFlightRef.current) {
      throw new Error("A wallet connection is already in progress. Wait for it to finish.");
    }
    connectInFlightRef.current = true;
    manuallyDisconnectedRef.current = false;
    setError("");
    const provider = getActiveProvider();

    if (!provider) {
      const message =
        "No browser wallet detected. Open this page in a full browser with a wallet extension enabled.";
      setError(message);
      connectInFlightRef.current = false;
      throw new Error(message);
    }

    setConnecting(true);
    try {
      const root = preferInjectedWalletRoot(
        window.phantom?.ethereum,
        window.ethereum,
      );
      const selectedProvider = providersRef.current.get(selectedIdRef.current);
      const preferPhantom =
        providerNamesRef.current.get(selectedIdRef.current) === "Phantom" ||
        (!selectedProvider && Boolean(window.phantom?.ethereum));
      const connected = await connectEvmWallet(
        selectedProvider ?? root,
        preferPhantom,
      );
      const connectedProvider = connected.provider as InjectedWalletProvider;
      const walletName =
        providerNamesRef.current.get(selectedIdRef.current) ||
        (connectedProvider === window.phantom?.ethereum
          ? "Phantom"
          : getWalletName(connectedProvider, 0));
      rememberWalletConnection(
        connectedProvider,
        connected.account,
        walletName,
      );
      setAddress(connected.account);
      setChainId(connected.chainId);
      setBalance(formatNativeBalance(`0x${BigInt(connected.balanceWei).toString(16)}`));
      return { address: connected.account, chainId: connected.chainId };
    } catch (cause) {
      const message = walletConnectionErrorMessage(cause);
      setError(message);
      throw new Error(message);
    } finally {
      connectInFlightRef.current = false;
      setConnecting(false);
    }
  }, [getActiveProvider]);

  const connectExternalProvider = useCallback(
    async (provider: Eip1193Provider, name: string) => {
      if (connectInFlightRef.current) return;
      connectInFlightRef.current = true;
      manuallyDisconnectedRef.current = false;
      setError("");
      setConnecting(true);
      try {
        const id = registerProvider(
          `embedded:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          name,
          provider as InjectedWalletProvider,
        );
        clearWalletConnection(providersRef.current.get(selectedIdRef.current));
        userSelectedProviderRef.current = true;
        selectedIdRef.current = id;
        setSelectedProviderId(id);
        setAddress("");
        setChainId("");
        setBalance("");

        const connected = await connectEvmWallet(provider);
        rememberWalletConnection(provider, connected.account, name);
        setAddress(connected.account);
        setChainId(connected.chainId);
        setBalance(
          formatNativeBalance(`0x${BigInt(connected.balanceWei).toString(16)}`),
        );
      } catch (cause) {
        const message = walletConnectionErrorMessage(cause);
        setError(message);
        throw new Error(message);
      } finally {
        connectInFlightRef.current = false;
        setConnecting(false);
      }
    },
    [registerProvider],
  );

  const refresh = useCallback(async () => {
    setError("");
    const provider = getActiveProvider();
    if (!provider) {
      setAddress("");
      setChainId("");
      setBalance("");
      return;
    }
    try {
      await refreshProvider(provider);
    } catch (cause) {
      const message = walletConnectionErrorMessage(cause);
      setError(message);
      throw new Error(message);
    }
  }, [getActiveProvider, refreshProvider]);

  const selectProvider = useCallback((providerId: string) => {
    if (!providersRef.current.has(providerId)) return;
    if (providerId === selectedIdRef.current) return;
    userSelectedProviderRef.current = true;
    clearWalletConnection(
      providersRef.current.get(selectedIdRef.current),
    );
    selectedIdRef.current = providerId;
    setSelectedProviderId(providerId);
    manuallyDisconnectedRef.current = false;
    setAddress("");
    setChainId("");
    setBalance("");
    setError("");
  }, []);

  // This clears this app's displayed connection state. Wallet permissions
  // remain managed by the wallet extension.
  const disconnect = useCallback(() => {
    manuallyDisconnectedRef.current = true;
    clearWalletConnection(getActiveProvider());
    setAddress("");
    setChainId("");
    setBalance("");
    setError("");
  }, []);

  useEffect(() => {
    let attachedProvider: InjectedWalletProvider | undefined;

    const registerInjectedProviders = () => {
      const roots = [
        { provider: window.phantom?.ethereum, preferredName: "Phantom" },
        { provider: window.ethereum },
      ].filter(
        (
          root,
        ): root is {
          provider: InjectedWalletProvider;
          preferredName: string | undefined;
        } => Boolean(root.provider),
      );
      roots.forEach(({ provider: injected, preferredName }, rootIndex) => {
        const candidates = (
          Array.isArray(injected.providers) && injected.providers.length > 0
            ? [...injected.providers]
            : [injected]
        ).sort(
          (left, right) =>
            Number(Boolean(right.isPhantom)) - Number(Boolean(left.isPhantom)),
        );

        candidates.forEach((provider, index) => {
          if (!provider?.request) return;
          const isDedicatedPhantomProvider =
            preferredName === "Phantom" &&
            (provider === injected ||
              provider.isPhantom ||
              candidates.length === 1);
          const name = getWalletName(
            provider,
            index,
            isDedicatedPhantomProvider ? "Phantom" : undefined,
          );
          const id = `injected:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}:${rootIndex}:${index}`;
          registerProvider(id, name, provider);
        });
      });
    };

    const onAnnounceProvider = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          info?: { uuid?: string; name?: string; rdns?: string };
          provider?: InjectedWalletProvider;
        }>
      ).detail;

      if (!detail?.provider?.request) return;

      const id =
        detail.info?.uuid ||
        detail.info?.rdns ||
        `wallet-${providersRef.current.size + 1}`;
      const name = detail.info?.name?.trim() || "Injected wallet";

      registerProvider(id, name, detail.provider);
    };

    const onAccountsChanged = () => {
      if (attachedProvider && !manuallyDisconnectedRef.current) {
        void refreshProvider(attachedProvider).catch((cause) =>
          setError(walletConnectionErrorMessage(cause)),
        );
      }
    };

    const onChainChanged = () => {
      if (attachedProvider && !manuallyDisconnectedRef.current) {
        void refreshProvider(attachedProvider).catch((cause) =>
          setError(walletConnectionErrorMessage(cause)),
        );
      }
    };

    const onDisconnect = () => {
      if (attachedProvider) clearWalletConnection(attachedProvider);
      setAddress("");
      setChainId("");
      setBalance("");
      setError("Wallet disconnected. Reconnect before continuing.");
    };

    const attachSelectedProvider = () => {
      const nextProvider = getActiveProvider();
      if (!nextProvider || nextProvider === attachedProvider) return;

      attachedProvider?.removeListener?.("accountsChanged", onAccountsChanged);
      attachedProvider?.removeListener?.("chainChanged", onChainChanged);
      attachedProvider?.removeListener?.("disconnect", onDisconnect);

      attachedProvider = nextProvider;
      attachedProvider.on?.("accountsChanged", onAccountsChanged);
      attachedProvider.on?.("chainChanged", onChainChanged);
      attachedProvider.on?.("disconnect", onDisconnect);
    };

    const onEthereumInitialized = () => {
      registerInjectedProviders();
      attachSelectedProvider();
    };

    window.addEventListener(
      "eip6963:announceProvider",
      onAnnounceProvider as EventListener,
    );
    window.addEventListener("ethereum#initialized", onEthereumInitialized);

    registerInjectedProviders();
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    attachSelectedProvider();

    const retryTimer = window.setTimeout(() => {
      registerInjectedProviders();
      attachSelectedProvider();
    }, 1000);

    return () => {
      window.clearTimeout(retryTimer);
      window.removeEventListener(
        "eip6963:announceProvider",
        onAnnounceProvider as EventListener,
      );
      window.removeEventListener(
        "ethereum#initialized",
        onEthereumInitialized,
      );

      attachedProvider?.removeListener?.(
        "accountsChanged",
        onAccountsChanged,
      );
      attachedProvider?.removeListener?.("chainChanged", onChainChanged);
      attachedProvider?.removeListener?.("disconnect", onDisconnect);
    };
  }, [
    getActiveProvider,
    registerProvider,
    refreshProvider,
    selectedProviderId,
  ]);

  const activeProvider = getActiveProvider();
  const value = useMemo(
    () => ({
      address,
      chainId,
      balance,
      provider: activeProvider,
      connecting,
      error,
      providers,
      selectedProviderId,
      selectProvider,
      requestWallet,
      connectExternalProvider,
      connect,
      refresh,
      disconnect,
    }),
    [
      address,
      chainId,
      balance,
      activeProvider,
      connecting,
      error,
      providers,
      selectedProviderId,
      selectProvider,
      requestWallet,
      connectExternalProvider,
      connect,
      refresh,
      disconnect,
    ],
  );

  return (
    <WalletContext.Provider value={value}>
      {children}
    </WalletContext.Provider>
  );
}

export function useBrowserWallet() {
  const wallet = useContext(WalletContext);
  if (!wallet) {
    throw new Error("useBrowserWallet must be used inside BrowserWalletProvider");
  }
  return wallet;
}

export function ConnectWalletButton() {
  const wallet = useBrowserWallet();
  const selectedProvider = wallet.providers.find(
    (provider) => provider.id === wallet.selectedProviderId,
  );
  const connectLabel = selectedProvider
    ? `Connect ${selectedProvider.name}`
    : "Connect browser wallet";

  return (
    <div className="flex flex-wrap items-center gap-2">
      {wallet.providers.length > 1 && (
        <select
          aria-label="Choose wallet"
          disabled={wallet.connecting}
          value={wallet.selectedProviderId}
          onChange={(event) => wallet.selectProvider(event.target.value)}
        >
          {wallet.providers.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.name}
            </option>
          ))}
        </select>
      )}

      <button
        type="button"
        data-testid="global-connect-wallet-button"
        disabled={wallet.connecting}
        aria-busy={wallet.connecting}
        title={wallet.address || "Connect the selected browser wallet"}
        onClick={() =>
          void wallet.connect().catch(() => {})
        }
      >
        {wallet.connecting
          ? "Connecting…"
          : wallet.address
            ? `${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)} · ${formatChainLabel(wallet.chainId)}`
            : connectLabel}
      </button>

      {wallet.address && (
        <div className="max-w-64 text-[10px] leading-tight text-zinc-300" data-testid="connected-wallet-details">
          <span className="block" data-testid="connected-wallet-provider">
            {selectedProvider?.name ?? "Browser wallet"}
          </span>
          <span className="block break-all font-mono" data-testid="connected-wallet-address" title={wallet.address}>
            {wallet.address}
          </span>
          <span className="block" data-testid="connected-wallet-balance">
            {wallet.balance || "Balance unavailable"} ETH
          </span>
        </div>
      )}

      {wallet.address && (
        <button
          type="button"
          onClick={wallet.disconnect}
          data-testid="global-disconnect-wallet-button"
          aria-label="Disconnect wallet from this app"
        >
          Disconnect
        </button>
      )}

      {wallet.error && <p role="alert" data-testid="wallet-connection-error">{wallet.error}</p>}
    </div>
  );
}
