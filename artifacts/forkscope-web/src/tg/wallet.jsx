import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

const WalletContext = createContext(null);

export const isMobile = () => {
  const platform = window.Telegram?.WebApp?.platform;
  if (platform === "ios" || platform === "android" || platform === "android_x") return true;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
};

export const MOBILE_WALLETS = [
  { name: "MetaMask", link: (u) => `https://metamask.app.link/wc?uri=${encodeURIComponent(u)}` },
  { name: "Trust", link: (u) => `https://link.trustwallet.com/wc?uri=${encodeURIComponent(u)}` },
  { name: "Rainbow", link: (u) => `https://rnbwapp.com/wc?uri=${encodeURIComponent(u)}` },
  { name: "Coinbase", link: (u) => `https://go.cb-w.com/wc?uri=${encodeURIComponent(u)}` },
];

export const openLink = (url) => (window.Telegram?.WebApp?.openLink ? window.Telegram.WebApp.openLink(url) : window.open(url, "_blank"));

export const WalletProvider = ({ projectId, children }) => {
  const [account, setAccount] = useState(null);
  const [uri, setUri] = useState(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState(null);
  const providerRef = useRef(null);

  const getProvider = useCallback(async () => {
    if (providerRef.current) return providerRef.current;
    const { EthereumProvider } = await import("@walletconnect/ethereum-provider");
    const provider = await EthereumProvider.init({
      projectId,
      chains: [1],
      showQrModal: !isMobile(),
      optionalMethods: ["eth_sendTransaction", "eth_accounts", "eth_chainId"],
      metadata: { name: "FlashArb Terminal", description: "Fork-validated flash arbitrage", url: window.location.origin, icons: [] },
    });
    provider.on("display_uri", setUri);
    provider.on("accountsChanged", (accounts) => setAccount(accounts?.[0] || null));
    provider.on("disconnect", () => setAccount(null));
    providerRef.current = provider;
    return provider;
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    getProvider()
      .then((p) => p.session && p.accounts?.[0] && setAccount(p.accounts[0]))
      .catch(() => null);
  }, [projectId, getProvider]);

  const connect = useCallback(async () => {
    setConnecting(true);
    setError(null);
    try {
      const provider = await getProvider();
      await provider.connect();
      const [addr] = await provider.request({ method: "eth_accounts" });
      setAccount(addr);
    } catch (err) {
      setError(err?.message || "Wallet connection failed");
    } finally {
      setUri(null);
      setConnecting(false);
    }
  }, [getProvider]);

  const disconnect = useCallback(async () => {
    await providerRef.current?.disconnect().catch(() => null);
    setAccount(null);
  }, []);

  const request = useCallback((args) => providerRef.current.request(args), []);

  return (
    <WalletContext.Provider value={{ projectId, account, uri, connecting, error, connect, disconnect, request }}>
      {children}
    </WalletContext.Provider>
  );
};

export const useWallet = () => useContext(WalletContext);
