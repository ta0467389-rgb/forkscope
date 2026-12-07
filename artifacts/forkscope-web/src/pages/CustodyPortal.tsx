import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CircleAlert, CircleHelp, LockKeyhole, WalletCards } from "lucide-react";
import { decodeFunctionResult, encodeFunctionData, toHex, type Hex } from "viem";
import { ConnectWalletButton, useBrowserWallet } from "../components/BrowserWallet";
import { PrivyWalletButton } from "../components/WalletProviderButtons";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { sendWalletTransaction } from "../lib/evmWallet";
import { isEthereumMainnetChainId, type Eip1193Provider } from "../lib/injected-wallet";
import { clearCustodyToken, custodyApi, getCustodyToken, setCustodyToken } from "../lib/custodyApi";

type RiskCaps = {
  max_trade_eth: number;
  daily_loss_limit_eth: number;
  max_gas_gwei: number;
  minimum_wallet_eth: number;
  max_trades_per_day: number;
};

type CustomerView = {
  customer_address: string;
  wallet_address: string | null;
  executor_address: string | null;
  risk: RiskCaps;
  server_signer_ready: boolean;
  consented: boolean;
  enabled: boolean;
  last_error?: string | null;
};

type Readiness = {
  ready: boolean;
  checks: Record<string, { ok: boolean; detail: unknown }>;
  enabled: boolean;
  executor_profile?: string | null;
  simulation_candidate_id?: string;
};

const defaultRisk: RiskCaps = {
  max_trade_eth: 1500,
  daily_loss_limit_eth: 0.05,
  max_gas_gwei: 5000,
  minimum_wallet_eth: 0.02,
  max_trades_per_day: 20000,
};
const DEFAULT_EXECUTOR_ADDRESS = "0x9bc5bb08c2787080a091b44f0239d9bdE0133F4a";
const EXPECTED_SERVER_SIGNER_ADDRESS = "0x8d35AeA7053abb4FFb7A76e8b47F479C86eeBb1A";
const AUTO_EXECUTOR_ADMIN_ABI = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "tradingEnabled", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "setTradingEnabled", stateMutability: "nonpayable", inputs: [{ name: "enabled", type: "bool" }], outputs: [] },
] as const;

const shortAddress = (address?: string | null) => address ? `${address.slice(0, 8)}…${address.slice(-6)}` : "Not configured";
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const rpcHexData = (value: unknown): Hex => {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64,}$/i.test(value)) {
    throw new Error("The executor returned malformed on-chain data.");
  }
  return value as Hex;
};
const readAutoExecutorState = async (provider: Eip1193Provider, address: string) => {
  const read = async (functionName: "owner" | "tradingEnabled" | "paused") => {
    const data = encodeFunctionData({ abi: AUTO_EXECUTOR_ADMIN_ABI, functionName });
    const result = await provider.request({
      method: "eth_call",
      params: [{ to: address, data }, "latest"],
    });
    return rpcHexData(result);
  };
  const [ownerData, enabledData, pausedData] = await Promise.all([
    read("owner"),
    read("tradingEnabled"),
    read("paused"),
  ]);
  return {
    owner: String(decodeFunctionResult({ abi: AUTO_EXECUTOR_ADMIN_ABI, functionName: "owner", data: ownerData })),
    tradingEnabled: Boolean(decodeFunctionResult({ abi: AUTO_EXECUTOR_ADMIN_ABI, functionName: "tradingEnabled", data: enabledData })),
    paused: Boolean(decodeFunctionResult({ abi: AUTO_EXECUTOR_ADMIN_ABI, functionName: "paused", data: pausedData })),
  };
};
const readinessLabel = (key: string) => ({
  provider: "Privy provider",
  server_signer: "Privy wallet server signing",
  managed_wallet: "Server-signed Privy wallet",
  explicit_consent: "Trading consent",
  risk_caps: "Risk limits",
  chain: "Server network",
  contract_owner: "Executor ownership",
  funding: "Wallet gas reserve",
  connected_wallet: "Privy wallet saved",
  simulation: "Exact route simulation",
  deployment_policy: "Deployment policy",
}[key] ?? key.replaceAll("_", " "));
const readinessActionLabel = (
  key: string,
  serverWalletAvailable: boolean,
  privyWalletConnected: boolean,
  executorProfile?: string | null,
) => {
  if (key === "browser_privy") return "Verify Privy now";
  if (key === "browser_network") return "Check network";
  if (key === "customer_owner") return "Connect owner";
  if (key === "saved_configuration") return "Save configuration";
  if (key === "connected_wallet") return privyWalletConnected ? "Save wallet" : "Verify Privy now";
  if (key === "managed_wallet" || key === "server_signer") {
    return serverWalletAvailable ? "Retry setup" : "Connect server wallet";
  }
  if (key === "risk_caps") return "Save risk limits";
  if (key === "explicit_consent") return "Sign consent";
  if (key === "contract_owner") {
    if (executorProfile === "flasharb_auto") return "Review auto executor setup";
    return serverWalletAvailable ? "Open transfer steps" : "Connect server wallet";
  }
  if (key === "funding") return "Refresh balance";
  if (key === "simulation") return "Run simulation";
  return "Recheck";
};
const detailText = (detail: unknown) => {
  if (typeof detail === "string") return detail;
  if (detail == null) return "No detail provided";
  try { return JSON.stringify(detail); } catch { return String(detail); }
};
type ReadinessItem = { key: string; label: string; ok: boolean; detail: string };

const sectionStyle = "border border-zinc-800/90 bg-[#101719] p-5 sm:p-6";
const eyebrowStyle = "mono text-[10px] uppercase tracking-[0.19em] text-teal-300/75";

function StepHeading({ number, title, note }: { number: string; title: string; note?: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="mono mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center border border-teal-900/80 bg-teal-950/40 text-[11px] text-teal-300">{number}</span>
      <div>
        <h2 className="text-[15px] font-medium tracking-tight text-zinc-100">{title}</h2>
        {note && <p className="mt-1 text-xs leading-5 text-zinc-500">{note}</p>}
      </div>
    </div>
  );
}

export default function CustodyPortal() {
  const wallet = useBrowserWallet();
  const [customer, setCustomer] = useState<CustomerView | null>(null);
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [executorAddress, setExecutorAddress] = useState(DEFAULT_EXECUTOR_ADDRESS);
  const [risk, setRisk] = useState<RiskCaps>(defaultRisk);
  const riskDirty = useRef(false);
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [deploymentEnabled, setDeploymentEnabled] = useState<boolean | null>(null);
  const [customerLoading, setCustomerLoading] = useState(Boolean(getCustodyToken()));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageKind, setMessageKind] = useState<"success" | "warning">("success");
  const [error, setError] = useState("");
  const [ownershipError, setOwnershipError] = useState("");
  const [signInAcknowledged, setSignInAcknowledged] = useState(false);
  const [autoExecutorEnableAcknowledged, setAutoExecutorEnableAcknowledged] = useState(false);
  const [serverAutoExecutorEnableAcknowledged, setServerAutoExecutorEnableAcknowledged] = useState(false);
  const [autoExecutorActionStage, setAutoExecutorActionStage] = useState("");
  const [serverAutoExecutorError, setServerAutoExecutorError] = useState("");
  const [serverAutoExecutorMessage, setServerAutoExecutorMessage] = useState("");
  const [sessionActive, setSessionActive] = useState(Boolean(getCustodyToken()));
  const autoSaveAttempt = useRef("");
  const autoServerSignerAttempt = useRef("");
  const isAutoExecutor = readiness?.executor_profile === "flasharb_auto";

  const connectedProvider = wallet.providers.find(
    (provider) => provider.id === wallet.selectedProviderId,
  );
  const isPrivyWalletConnected = Boolean(
    wallet.address && connectedProvider?.name === "Privy",
  );
  const managedWalletAddress = isPrivyWalletConnected ? wallet.address : "";
  const connectedOnMainnet = Boolean(wallet.address && isEthereumMainnetChainId(wallet.chainId));
  const serverWalletAvailable = Boolean(
    customer?.wallet_address && readiness?.checks.managed_wallet?.ok,
  );
  const savedPrivyWalletAvailable = Boolean(
    customer?.wallet_address && readiness?.checks.connected_wallet?.ok,
  );
  const setupWalletAddress = serverWalletAvailable
    ? customer?.wallet_address ?? ""
    : isPrivyWalletConnected
      ? managedWalletAddress
      : customer?.wallet_address ?? "";
  const setupWalletAvailable = Boolean(
    serverWalletAvailable ||
    (isPrivyWalletConnected && connectedOnMainnet) ||
    savedPrivyWalletAvailable,
  );
  const canSaveConnectedWallet = Boolean(
    isPrivyWalletConnected &&
    connectedOnMainnet &&
    (!serverWalletAvailable ||
      wallet.address?.toLowerCase() === customer?.wallet_address?.toLowerCase()),
  );
  const currentPrivyWalletSaved = Boolean(
    isPrivyWalletConnected &&
    wallet.address?.toLowerCase() === customer?.wallet_address?.toLowerCase() &&
    readiness?.checks.connected_wallet?.ok,
  );
  const isOwnerWallet = Boolean(wallet.address && customer?.customer_address &&
    wallet.address.toLowerCase() === customer.customer_address.toLowerCase());
  const riskMatchesCustomer = Boolean(customer && Object.keys(defaultRisk).every((field) => {
    const key = field as keyof RiskCaps;
    return Number(customer.risk?.[key]) === Number(risk[key]);
  }));
  const setupMatchesCustomer = Boolean(
    setupWalletAvailable &&
    customer?.wallet_address &&
    customer.wallet_address.toLowerCase() === setupWalletAddress.trim().toLowerCase() &&
    customer.executor_address &&
    customer.executor_address.toLowerCase() === executorAddress.trim().toLowerCase() &&
    customer.server_signer_ready &&
    riskMatchesCustomer,
  );
  const browserReadinessItems: ReadinessItem[] = [
    {
      key: "browser_privy",
      label: "Privy account connected",
      ok: isPrivyWalletConnected,
      detail: isPrivyWalletConnected ? `Connected ${wallet.address}` : "Connect and select the intended Privy wallet in this browser",
    },
    {
      key: "browser_network",
      label: "Connected wallet network",
      ok: connectedOnMainnet,
      detail: connectedOnMainnet
        ? "Ethereum Mainnet (chain ID 1)"
        : wallet.chainId ? `Current chain ${wallet.chainId}; switch this wallet to Ethereum Mainnet` : "Connect a wallet on Ethereum Mainnet",
    },
    {
      key: "customer_owner",
      label: "Customer owner wallet connected",
      ok: isOwnerWallet && connectedOnMainnet,
      detail: isOwnerWallet && connectedOnMainnet
        ? `Signed-in owner ${wallet.address}`
        : `Required owner ${shortAddress(customer?.customer_address)}; currently connected ${shortAddress(wallet.address)}`,
    },
    {
      key: "saved_configuration",
      label: "Executor and risk settings saved",
      ok: Boolean(
        customer?.wallet_address &&
        customer.executor_address &&
        customer.executor_address.toLowerCase() === executorAddress.trim().toLowerCase() &&
        riskMatchesCustomer,
      ),
      detail: customer?.wallet_address && customer.executor_address
        ? `Saved max ${customer.risk?.max_trade_eth ?? "not set"} ETH · daily loss ${customer.risk?.daily_loss_limit_eth ?? "not set"} ETH · gas ${customer.risk?.max_gas_gwei ?? "not set"} gwei · reserve ${customer.risk?.minimum_wallet_eth ?? "not set"} ETH · ${customer.risk?.max_trades_per_day ?? "not set"} trades/day`
        : "Save the selected wallet, executor address, and risk values",
    },
  ];
  const serverReadinessItems: ReadinessItem[] = readiness
    ? Object.entries(readiness.checks).filter(([key]) => key !== "simulation").map(([key, check]) => ({
      key,
      label: key === "contract_owner" && readiness.executor_profile === "flasharb_auto"
        ? "Auto executor enabled"
        : readinessLabel(key),
      ok: check.ok,
      detail: key === "provider"
        ? check.ok ? "Privy server integration is configured" : "Privy server integration is unavailable"
        : detailText(check.detail),
    }))
    : [];
  const passedReadinessItems = serverReadinessItems.filter((item) => item.ok);
  const pendingReadinessItems = serverReadinessItems.filter((item) => !item.ok);
  const refresh = useCallback(async () => {
    setCustomerLoading(true);
    try {
      const result = await custodyApi.get<{
        customer: CustomerView;
        readiness: Readiness;
        execution_enabled_by_deployment: boolean;
      }>("/me");
      setCustomer(result.customer);
      setReadiness(result.readiness);
      setDeploymentEnabled(result.execution_enabled_by_deployment);
      setExecutorAddress(result.customer.executor_address || DEFAULT_EXECUTOR_ADDRESS);
      if (result.customer.risk && Object.keys(result.customer.risk).length && !riskDirty.current) {
        setRisk({ ...defaultRisk, ...result.customer.risk });
      }
      return result;
    } finally {
      setCustomerLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!getCustodyToken()) return;
    void refresh().catch(() => {
      clearCustodyToken();
      setSessionActive(false);
      setCustomer(null);
      setReadiness(null);
      riskDirty.current = false;
      setRisk(defaultRisk);
      setExecutorAddress(DEFAULT_EXECUTOR_ADDRESS);
      setError("Your customer session could not be restored. Sign in again to continue.");
    });
  }, [refresh]);

  useEffect(() => {
    if (!sessionActive || !customer?.customer_address) return;
    if (
      isPrivyWalletConnected &&
      connectedOnMainnet &&
      canSaveConnectedWallet &&
      !currentPrivyWalletSaved
    ) return;
    void refresh().catch(() => {
      setError("Could not refresh server checks for the current wallet or network.");
    });
  }, [
    wallet.address,
    wallet.chainId,
    sessionActive,
    customer?.customer_address,
    isPrivyWalletConnected,
    connectedOnMainnet,
    canSaveConnectedWallet,
    currentPrivyWalletSaved,
    refresh,
  ]);

  useEffect(() => {
    setAutoExecutorEnableAcknowledged(false);
    setServerAutoExecutorEnableAcknowledged(false);
  }, [customer?.executor_address, wallet.address, wallet.chainId]);

  const withBusy = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    setMessageKind("success");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed.");
    } finally {
      setAutoExecutorActionStage("");
      setBusy(false);
    }
  };

  const signWithConnectedWallet = async (text: string) => {
    if (!wallet.address || !isEthereumMainnetChainId(wallet.chainId)) {
      throw new Error("Connect the customer wallet on Ethereum Mainnet first.");
    }
    const signature = await wallet.requestWallet("personal_sign", [toHex(text), wallet.address]);
    if (typeof signature !== "string") throw new Error("The wallet did not return a signature.");
    return signature;
  };

  const signConsentMessageFor = async (customerAddress: string) => {
    if (!wallet.address || wallet.address.toLowerCase() !== customerAddress.toLowerCase()) {
      throw new Error("Trading consent must be signed by the customer owner wallet.");
    }
    const challenge = await custodyApi.post<{ nonce: string; message: string }>("/consent/challenge");
    const signature = await signWithConnectedWallet(challenge.message);
    await custodyApi.post("/consent", { nonce: challenge.nonce, signature });
  };

  const signIn = () => withBusy(async () => {
    if (!signInAcknowledged) {
      throw new Error("Review and acknowledge the unattended-trading authorization before signing in.");
    }
    if (!wallet.address || !isEthereumMainnetChainId(wallet.chainId)) {
      await wallet.connect();
      if (!wallet.address) {
        setMessage("Wallet connected. Click Sign in again to authorize this customer session.");
        return;
      }
    }
    const address = wallet.address;
    const challenge = await custodyApi.post<{ nonce: string; message: string }>("/auth/challenge", { address });
    const signature = await signWithConnectedWallet(challenge.message);
    const result = await custodyApi.post<{ token: string }>("/auth/verify", {
      address,
      nonce: challenge.nonce,
      signature,
    });
    setCustodyToken(result.token);
    let walletSaveWarning = "";
    let privyWalletSavedAutomatically = false;
    if (isPrivyWalletConnected && connectedOnMainnet) {
      try {
        const walletSave = await custodyApi.post<{ warning?: string | null }>("/wallet/save", { address });
        walletSaveWarning = walletSave.warning || "";
        privyWalletSavedAutomatically = true;
      } catch (cause) {
        walletSaveWarning = cause instanceof Error ? cause.message : "The connected Privy wallet could not be saved automatically.";
      }
    }
    const current = await refresh();
    setSessionActive(true);
    if (
      signInAcknowledged &&
      !current.readiness.checks.explicit_consent?.ok &&
      current.readiness.checks.risk_caps?.ok &&
      current.customer.wallet_address &&
      current.customer.executor_address
    ) {
      await signConsentMessageFor(current.customer.customer_address);
      await refresh();
      setMessageKind(walletSaveWarning ? "warning" : "success");
      setMessage(walletSaveWarning
        ? `${walletSaveWarning} The separate trading-consent signature was recorded for the saved configuration.`
        : privyWalletSavedAutomatically
          ? "Signed in, saved the connected Privy wallet, and recorded your separate trading-consent signature."
          : "Signed in and recorded the separate trading-consent signature for the saved configuration.");
    } else if (current.readiness.checks.explicit_consent?.ok) {
      setMessageKind(walletSaveWarning ? "warning" : "success");
      setMessage(walletSaveWarning || (privyWalletSavedAutomatically
        ? "Signed in, saved the connected Privy wallet, and confirmed existing trading consent is current."
        : "Signed in. Existing trading consent is current; connect Privy to save its wallet automatically."));
    } else {
      setMessageKind(walletSaveWarning ? "warning" : "success");
      setMessage(walletSaveWarning || (privyWalletSavedAutomatically
        ? "Signed in and saved the connected Privy wallet. Save the executor and risk limits before signing trading consent."
        : "Signed in. Connect a Privy wallet to save it automatically, then save the executor and risk limits."));
    }
  });

  const configureExistingWallet = () => withBusy(async () => {
    if (!customer) {
      throw new Error("Sign in to the customer session before applying wallet settings.");
    }
    if (!setupWalletAddress) {
      throw new Error("Save the connected Privy wallet or connect the dedicated server-controlled wallet first.");
    }
    if (!serverWalletAvailable && !isPrivyWalletConnected && !savedPrivyWalletAvailable) {
      throw new Error("Connect the Privy wallet above before saving its executor and risk limits.");
    }
    if (!serverWalletAvailable && !connectedOnMainnet) {
      throw new Error("Switch the connected Privy wallet to Ethereum Mainnet before applying settings.");
    }
    if (!executorAddress.trim()) throw new Error("Enter the executor contract address.");
    try {
      const result = await custodyApi.post<{
        customer: CustomerView;
        config_changed: boolean;
        policy_updated: boolean;
        server_signer_ready: boolean;
        warning?: string | null;
      }>("/setup", {
        executor_address: executorAddress.trim(),
        managed_wallet_address: setupWalletAddress,
        risk,
      });
      riskDirty.current = false;
      setCustomer(result.customer);
      setRisk({ ...risk });
      await refresh();
      setMessageKind(result.warning ? "warning" : "success");
      setMessage(result.warning || (result.config_changed
        ? "Executor and risk settings were saved. Sign consent again with the customer owner wallet; the server signer status is shown separately."
        : "Executor, risk limits, and the current Privy wallet are confirmed."));
    } catch (cause) {
      await refresh().catch(() => {});
      throw cause;
    }
  });

  const saveConnectedPrivyWallet = () => withBusy(async () => {
    if (!customer) throw new Error("Sign in before saving a Privy wallet.");
    if (!isPrivyWalletConnected) throw new Error("Connect the intended Privy wallet above first.");
    if (!connectedOnMainnet) throw new Error("Switch the connected Privy wallet to Ethereum Mainnet first.");
    const result = await custodyApi.post<{
      customer: CustomerView;
      config_changed: boolean;
      server_wallet_confirmed: boolean;
      warning?: string | null;
    }>("/wallet/save", { address: managedWalletAddress });
    setCustomer(result.customer);
    await refresh();
    setMessageKind(result.warning ? "warning" : "success");
    setMessage(result.warning || "Privy verified and saved the connected wallet address.");
  });

  useEffect(() => {
    if (
      !sessionActive ||
      !customer ||
      !isPrivyWalletConnected ||
      !connectedOnMainnet ||
      !canSaveConnectedWallet ||
      currentPrivyWalletSaved
    ) return;
    if (customer.server_signer_ready && customer.wallet_address?.toLowerCase() !== wallet.address?.toLowerCase()) {
      return;
    }
    const attemptKey = `${customer.customer_address.toLowerCase()}:${wallet.address?.toLowerCase()}`;
    if (autoSaveAttempt.current === attemptKey) return;
    autoSaveAttempt.current = attemptKey;
    void saveConnectedPrivyWallet();
  }, [
    sessionActive,
    customer?.customer_address,
    customer?.wallet_address,
    customer?.server_signer_ready,
    isPrivyWalletConnected,
    connectedOnMainnet,
    canSaveConnectedWallet,
    currentPrivyWalletSaved,
    wallet.address,
  ]);

  useEffect(() => {
    if (
      !sessionActive ||
      !customer?.customer_address ||
      !customer.wallet_address ||
      !customer.executor_address ||
      customer.wallet_address.toLowerCase() !== EXPECTED_SERVER_SIGNER_ADDRESS.toLowerCase() ||
      customer.server_signer_ready
    ) return;
    const attemptKey = `${customer.customer_address.toLowerCase()}:${customer.wallet_address.toLowerCase()}:${customer.executor_address.toLowerCase()}`;
    if (autoServerSignerAttempt.current === attemptKey) return;
    autoServerSignerAttempt.current = attemptKey;
    void custodyApi.post<{
      customer: CustomerView;
      readiness?: Readiness;
      server_signer_ready: boolean;
      warning?: string | null;
    }>("/server-wallet", {
      executor_address: customer.executor_address,
      risk: customer.risk,
    }).then((result) => {
      setCustomer(result.customer);
      if (result.readiness) setReadiness(result.readiness);
      setMessageKind(result.warning || !result.server_signer_ready ? "warning" : "success");
      setMessage(result.warning || `Verified the existing Privy server signer ${EXPECTED_SERVER_SIGNER_ADDRESS}.`);
      return refresh();
    }).catch((cause) => {
      setError(cause instanceof Error ? cause.message : "The existing Privy server signer could not be confirmed automatically.");
    });
  }, [customer, refresh, sessionActive]);

  const connectServerControlledWallet = () => withBusy(async () => {
    if (!customer) throw new Error("Sign in before connecting a server-controlled wallet.");
    if (!executorAddress.trim()) throw new Error("Enter the executor contract address first.");
    const result = await custodyApi.post<{
      customer: CustomerView;
      config_changed: boolean;
      server_signer_ready: boolean;
      readiness?: Readiness;
      warning?: string | null;
    }>("/server-wallet", {
      executor_address: executorAddress.trim(),
      risk,
    });
    riskDirty.current = false;
    setCustomer(result.customer);
    setRisk({ ...risk });
    if (result.readiness) setReadiness(result.readiness);
    await refresh();
    setMessageKind(result.warning || !result.server_signer_ready ? "warning" : "success");
    setMessage(
      result.warning ||
      (result.server_signer_ready
        ? `Dedicated server-controlled wallet verified: ${shortAddress(result.customer.wallet_address)}. The current executor and risk limits were saved automatically.`
        : "Privy did not confirm server control for this wallet. Check the readiness details and retry."),
    );
  });

  const signConsent = () => withBusy(async () => {
    if (!customer) throw new Error("Sign in before signing trading consent.");
    if (!customer.wallet_address || !customer.executor_address) {
      throw new Error("Save the Privy wallet and executor before signing trading consent.");
    }
    if (!isOwnerWallet) {
      throw new Error(`Connect the customer owner wallet ${shortAddress(customer.customer_address)} before signing consent.`);
    }
    if (!connectedOnMainnet) {
      throw new Error("Switch the customer owner wallet to Ethereum Mainnet before signing consent.");
    }
    const current = await refresh();
    if (!current.readiness.checks.risk_caps?.ok) {
      throw new Error(`Risk limits are not passing: ${detailText(current.readiness.checks.risk_caps?.detail)}.`);
    }
    const savedRiskMatches = Object.keys(risk).every((field) => {
      const key = field as keyof RiskCaps;
      return Number(current.customer.risk?.[key]) === Number(risk[key]);
    });
    if (!savedRiskMatches) {
      throw new Error("Save the displayed risk limits and executor before signing consent.");
    }
    await signConsentMessageFor(current.customer.customer_address);
    await refresh();
    setMessage("Signed the separate consent message for the displayed wallet, executor, and risk limits.");
  });

  const runReadinessAction = (key: string) => {
    if (key === "explicit_consent") return signConsent();
    if (key === "connected_wallet") {
      return isPrivyWalletConnected
        ? saveConnectedPrivyWallet()
        : document.querySelector('[data-testid="section-wallet-setup"]')
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (key === "browser_privy" || key === "browser_network" || key === "customer_owner") {
      return document.querySelector('[data-testid="status-wallet-session"]')
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (key === "saved_configuration") {
      return setupWalletAvailable ? configureExistingWallet() : connectServerControlledWallet();
    }
    if (key === "managed_wallet" || key === "server_signer") {
      return serverWalletAvailable ? configureExistingWallet() : connectServerControlledWallet();
    }
    if (key === "risk_caps") {
      return setupWalletAvailable ? configureExistingWallet() : connectServerControlledWallet();
    }
    if (key === "contract_owner") {
      if (isAutoExecutor) {
        document.querySelector('[data-testid="section-server-signer-setup"]')
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
        setMessage("The auto executor is permissionless for trades. Its owner must allowlist each route token and enable the contract; the server-managed Privy wallet does not need to own it.");
        return;
      }
      if (serverWalletAvailable && customer?.executor_address) {
        document.querySelector('[data-testid="section-owner-consent"]')
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      return connectServerControlledWallet();
    }
    return withBusy(async () => {
      await refresh();
      setMessage(`${readinessLabel(key)} rechecked against the server.`);
    });
  };

  const readinessActionDisabled = (key: string) => {
    if (busy) return true;
    if (key === "explicit_consent") return false;
    if (key === "contract_owner" && !isAutoExecutor && serverWalletAvailable && customer?.executor_address) {
      return !isOwnerWallet || !connectedOnMainnet;
    }
    if (["managed_wallet", "server_signer", "risk_caps", "contract_owner", "saved_configuration"].includes(key)) {
      return !executorAddress.trim();
    }
    return false;
  };

  const acceptOwnership = () => withBusy(async () => {
    setOwnershipError("");
    try {
      const result = await custodyApi.post<{ status: string; tx_hash: string }>("/ownership/accept");
      setMessage(`Privy submitted ownership acceptance. Transaction ${result.tx_hash}. Refresh readiness after it confirms.`);
      await refresh();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : "Privy ownership acceptance failed.";
      setOwnershipError(detail);
      window.setTimeout(() => {
        document.querySelector('[data-testid="status-ownership-error"]')
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 0);
      throw cause;
    }
  });

  const withdrawEth = () => withBusy(async () => {
    if (!withdrawAmount || !Number.isFinite(Number(withdrawAmount)) || Number(withdrawAmount) <= 0) {
      throw new Error("Enter a positive ETH amount.");
    }
    const result = await custodyApi.post<{ tx_hash: string; amount_eth: number; recipient: string }>(
      "/withdraw-eth",
      { amount_eth: Number(withdrawAmount) },
    );
    setMessage(`Simulated withdrawal submitted: ${result.amount_eth} ETH to ${result.recipient}. Transaction ${result.tx_hash}`);
    setWithdrawAmount("");
  });

  const enable = () => withBusy(async () => {
    await custodyApi.post("/enable");
    setMessage("Unattended execution enabled for this customer.");
    await refresh();
  });

  const enableAutoExecutorOnChain = () => withBusy(async () => {
    setAutoExecutorActionStage("Checking owner wallet and contract state…");
    if (!isAutoExecutor) throw new Error("The saved executor is not the auto-executor contract.");
    if (!autoExecutorEnableAcknowledged) {
      throw new Error("Review and acknowledge the permissionless-execution notice first.");
    }
    const executor = customer?.executor_address?.trim() || "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(executor)) {
      throw new Error("Save a valid auto-executor contract address before enabling it.");
    }
    const provider = wallet.provider;
    if (!provider || !wallet.address) {
      throw new Error("Connect the auto-executor owner wallet before enabling the contract.");
    }

    const verifyWallet = async () => {
      const chainId = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
      const accounts = await provider.request({ method: "eth_accounts" });
      const account = Array.isArray(accounts) ? String(accounts[0] || "") : "";
      if (!isEthereumMainnetChainId(chainId)) {
        throw new Error("Switch the connected owner wallet to Ethereum Mainnet.");
      }
      if (!/^0x[0-9a-fA-F]{40}$/.test(account) || account.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new Error("The connected wallet account changed. Reconnect the intended contract owner and retry.");
      }
      return account;
    };
    const account = await verifyWallet();
    setAutoExecutorActionStage("Verifying executor ownership and current settings…");
    const code = await provider.request({ method: "eth_getCode", params: [executor, "latest"] });
    if (typeof code !== "string" || !/^0x[0-9a-f]*$/i.test(code) || /^0x0*$/i.test(code)) {
      throw new Error("No contract code was found at the saved executor address on Ethereum Mainnet.");
    }
    const state = await readAutoExecutorState(provider, executor);
    if (state.owner.toLowerCase() !== account.toLowerCase()) {
      throw new Error(`Connected wallet is not the auto-executor owner (${shortAddress(state.owner)}).`);
    }
    if (state.paused) {
      throw new Error("The auto executor is paused. Unpause it separately before enabling trading.");
    }
    if (state.tradingEnabled) {
      setMessage("The auto executor is already enabled on Ethereum Mainnet. Refreshing its checklist status.");
      try {
        await refresh();
      } catch {
        setMessageKind("warning");
        setMessage("The auto executor is already enabled; refresh the checklist to update its status.");
      }
      return;
    }

    const transaction = {
      from: account,
      to: executor,
      data: encodeFunctionData({
        abi: AUTO_EXECUTOR_ADMIN_ABI,
        functionName: "setTradingEnabled",
        args: [true],
      }),
      value: "0x0",
    };
    setAutoExecutorActionStage("Checking the enable transaction…");
    await provider.request({ method: "eth_call", params: [transaction, "latest"] });
    const gasEstimate = await provider.request({ method: "eth_estimateGas", params: [transaction] });
    if (typeof gasEstimate !== "string" || !/^0x[0-9a-f]+$/i.test(gasEstimate) || BigInt(gasEstimate) <= 0n) {
      throw new Error("The wallet could not estimate gas for enabling the auto executor.");
    }
    const latestAccount = await verifyWallet();
    const latestState = await readAutoExecutorState(provider, executor);
    if (latestState.owner.toLowerCase() !== latestAccount.toLowerCase()) {
      throw new Error("Executor ownership changed during preflight. Refresh the checklist and retry.");
    }
    if (latestState.paused) {
      throw new Error("The auto executor became paused during preflight. Unpause it separately.");
    }
    if (latestState.tradingEnabled) {
      setMessage("The auto executor was enabled during preflight. Refreshing its checklist status.");
      await refresh();
      return;
    }

    setAutoExecutorActionStage("Waiting for approval in the owner wallet…");
    setMessage("Review and approve setTradingEnabled(true) in your owner wallet. This on-chain action costs gas.");
    const hash = await sendWalletTransaction(provider, transaction);
    if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw new Error("The owner wallet did not return a valid transaction hash.");
    }
    setAutoExecutorEnableAcknowledged(false);
    setAutoExecutorActionStage("Waiting for Ethereum Mainnet confirmation…");
    setMessage(`Enable transaction submitted. Waiting for Ethereum Mainnet confirmation: ${hash}`);

    let receipt: { status?: string } | null = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        const result = await provider.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        });
        if (result && typeof result === "object") {
          receipt = result as { status?: string };
          break;
        }
      } catch {
        setMessageKind("warning");
        setMessage(`Transaction submitted, but this wallet could not check confirmation. Refresh the checklist after it confirms: ${hash}`);
        setAutoExecutorActionStage("");
        return;
      }
      await wait(2_000);
    }
    if (!receipt) {
      setMessageKind("warning");
      setMessage(`Transaction is still pending: ${hash}. Refresh the checklist after it confirms.`);
      setAutoExecutorActionStage("");
      return;
    }
    if (receipt.status?.toLowerCase() !== "0x1") {
      throw new Error(`The enable transaction reverted; gas may have been charged. Check its receipt: ${hash}`);
    }
    const confirmedState = await readAutoExecutorState(provider, executor);
    if (!confirmedState.tradingEnabled || confirmedState.paused) {
      throw new Error("The transaction landed, but the auto-executor checklist still does not pass. Refresh and review the contract state.");
    }
    setAutoExecutorEnableAcknowledged(false);
    setMessage(`Auto executor enabled on Ethereum Mainnet. Refreshing the checklist. Transaction ${hash}`);
    try {
      await refresh();
    } catch {
      setMessageKind("warning");
      setMessage(`Auto executor is enabled on-chain, but checklist refresh failed. Refresh manually. Transaction ${hash}`);
    }
    setAutoExecutorActionStage("");
  });

  const enableAutoExecutorWithServerSigner = () => withBusy(async () => {
    setServerAutoExecutorError("");
    setServerAutoExecutorMessage("");
    if (!serverAutoExecutorEnableAcknowledged) {
      throw new Error("Acknowledge the server-side mainnet transaction before continuing.");
    }
    try {
      const result = await custodyApi.post<{
        status: "submitted" | "already_enabled";
        owner_address: string;
        tx_hash: string | null;
      }>("/auto-executor/enable", { acknowledged: true });
      setServerAutoExecutorEnableAcknowledged(false);
      if (result.status === "already_enabled") {
        setServerAutoExecutorMessage("The server signer confirmed the auto executor is already enabled.");
        await refresh();
        return;
      }
      setServerAutoExecutorMessage(`Server signer submitted the mainnet transaction: ${result.tx_hash}`);
      try {
        await refresh();
      } catch {
        setServerAutoExecutorMessage(`Transaction submitted; refresh the checklist after it confirms: ${result.tx_hash}`);
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : "The server signer could not enable the auto executor.";
      setServerAutoExecutorError(detail);
      throw cause;
    }
  });

  const configureAndEnableAutoExecutorWithServerSigner = () => withBusy(async () => {
    setServerAutoExecutorError("");
    setServerAutoExecutorMessage("");
    if (!serverAutoExecutorEnableAcknowledged) {
      throw new Error("Acknowledge the WETH cap updates and permissionless Mainnet enable first.");
    }
    if (!riskMatchesCustomer) {
      throw new Error("Save the displayed risk limits before applying them to the WETH contract caps.");
    }
    try {
      const result = await custodyApi.post<{
        status: "submitted" | "already_enabled" | "pending_configuration";
        owner_address: string;
        weth: string;
        caps: {
          max_trade_eth: number;
          max_gas_gwei: number;
          max_trades_per_day: number;
          min_profit_eth: number;
          weth_allowlisted: boolean;
        };
        configuration_transactions: Array<{ label: string; tx_hash: string }>;
        enable_tx_hash: string | null;
        transaction_hashes?: string[];
        pending_label?: string;
      }>("/auto-executor/configure-enable", { acknowledged: true });
      setServerAutoExecutorEnableAcknowledged(false);
      if (result.status === "already_enabled") {
        setServerAutoExecutorMessage("The executor is already enabled with these saved WETH caps.");
        await refresh();
        return;
      }
      const txSummary = result.transaction_hashes?.join(", ") || result.enable_tx_hash || "submitted";
      if (result.status === "pending_configuration") {
        setServerAutoExecutorMessage(
          `${result.pending_label || "WETH cap update"} is pending confirmation. Trading has not been enabled. After it confirms, click Configure saved WETH caps & enable again. Transaction: ${txSummary}`,
        );
        return;
      }
      setServerAutoExecutorMessage(
        `Submitted ${result.transaction_hashes?.length ?? 0} owner transactions in nonce order: WETH max ${result.caps.max_trade_eth} ETH, gas ceiling ${result.caps.max_gas_gwei} gwei, ${result.caps.max_trades_per_day} trades/day, existing ${result.caps.min_profit_eth} WETH profit floor preserved. Hashes: ${txSummary}. Wait for Mainnet confirmation.`,
      );
      try {
        await refresh();
      } catch {
        setServerAutoExecutorMessage(`Transactions submitted; refresh the checklist after Mainnet confirms them. Hashes: ${txSummary}`);
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : "The server signer could not configure and enable the auto executor.";
      setServerAutoExecutorError(detail);
      throw cause;
    }
  });

  const disable = () => withBusy(async () => {
    await custodyApi.post("/disable");
    setMessage("Automation stopped. An already-submitted transaction may still settle.");
    await refresh();
  });

  const revoke = () => withBusy(async () => {
    await custodyApi.post("/consent/revoke");
    setMessage("Consent revoked and automation disabled. Any already-submitted transaction may still settle.");
    await refresh();
  });

  const logout = () => withBusy(async () => {
    try {
      await custodyApi.post("/auth/logout");
    } finally {
      clearCustodyToken();
      setSessionActive(false);
      setCustomer(null);
      setReadiness(null);
      setSignInAcknowledged(false);
      setAutoExecutorEnableAcknowledged(false);
      riskDirty.current = false;
      setRisk(defaultRisk);
      setExecutorAddress(DEFAULT_EXECUTOR_ADDRESS);
      setMessage("Customer session ended.");
    }
  });

  return (
    <main className="min-h-[100dvh] bg-[#0b1012] px-4 py-6 text-zinc-100 sm:px-7 sm:py-9" data-testid="custody-portal">
      <div className="mx-auto max-w-5xl">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b border-zinc-800/90 pb-6">
          <div>
            <div className={eyebrowStyle}>Flasharb <span className="px-1 text-zinc-700">/</span> Customer systems <span className="px-1 text-zinc-700">/</span> Custody</div>
            <h1 className="mt-3 text-3xl font-semibold tracking-[-0.04em] text-zinc-50 sm:text-[38px]">Managed execution</h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">
              Configure the current connected Privy wallet here. Browser connection and server signing are checked separately before automation can be enabled.
            </p>
          </div>
          <div className="mono flex items-center gap-2 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-[10px] uppercase tracking-wider text-zinc-400">
            <span className={`h-1.5 w-1.5 rounded-full ${deploymentEnabled === null ? "bg-zinc-600" : deploymentEnabled ? "bg-teal-300" : "bg-amber-300"}`} />
            {deploymentEnabled === null ? "Sign in to check policy" : deploymentEnabled ? "Submission policy available" : "Deployment policy off"}
          </div>
        </header>

        <section className="mb-5 grid gap-px border border-amber-900/50 bg-amber-900/40 sm:grid-cols-[auto_1fr]">
          <div className="flex items-center justify-center bg-[#171613] px-4 py-4 text-amber-300 sm:px-5">
            <LockKeyhole size={18} strokeWidth={1.6} />
          </div>
          <div className="bg-[#171613] px-4 py-4 sm:px-5">
            <div className="mono text-[10px] uppercase tracking-[0.16em] text-amber-300">Custody notice</div>
            <p className="mt-1 text-xs leading-5 text-amber-100/75">
              After explicit consent and enablement, the Privy server signer may submit trades without a per-trade wallet prompt.
              Losses, reverted transactions, and gas costs are possible. Use a dedicated setup wallet and review every limit.
            </p>
          </div>
        </section>

        <section className={`${sectionStyle} mb-5`} data-testid="status-wallet-session">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center border border-zinc-700 bg-zinc-900 text-teal-300">
                <WalletCards size={18} strokeWidth={1.6} />
              </div>
              <div className="min-w-0">
                <div className={eyebrowStyle}>Customer owner</div>
                <div className="mono mt-1 truncate text-xs text-zinc-300" data-testid="text-connected-owner">
                  {wallet.address || "Wallet not connected"}{wallet.chainId ? ` · chain ${Number(wallet.chainId)}` : ""}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ConnectWalletButton />
              <PrivyWalletButton />
              <span className={`mono text-[10px] uppercase tracking-wider ${sessionActive ? "text-teal-300" : "text-zinc-500"}`} data-testid="status-customer-session">
                {sessionActive ? "Session authorized" : "Session not authorized"}
              </span>
              {!sessionActive ? (
                <Button data-testid="button-custody-sign-in" disabled={busy || !signInAcknowledged} onClick={() => void signIn()}>
                  {busy ? "Authorizing…" : "Connect and sign in"}
                </Button>
              ) : (
                <Button data-testid="button-custody-sign-out" variant="outline" disabled={busy} onClick={() => void logout()}>
                  {busy ? "Ending session…" : "Sign out"}
                </Button>
              )}
            </div>
          </div>
          {!sessionActive && (
            <label className="mt-4 flex cursor-pointer items-start gap-3 border border-amber-900/50 bg-amber-950/10 p-3 text-xs leading-5 text-amber-100/80" data-testid="label-signin-acknowledgment">
              <input
                data-testid="checkbox-signin-acknowledgment"
                type="checkbox"
                checked={signInAcknowledged}
                disabled={busy}
                onChange={(event) => setSignInAcknowledged(event.target.checked)}
                className="mt-1 h-4 w-4 shrink-0 accent-amber-400"
              />
              <span>
                I want to authorize unattended Ethereum trades from the configured Privy server wallet, with the saved executor and risk limits, after every server check passes. Trades can lose funds, revert, and spend gas. Sign-in is not the consent signature; when setup is saved, I will separately sign the consent message naming the wallet, executor, and limits.
              </span>
            </label>
          )}
          {sessionActive && !customer?.consented && (
            <p className="mt-4 border-t border-zinc-800 pt-3 text-xs leading-5 text-amber-300/80" data-testid="status-signin-acknowledgment-followup">
              Sign-in alone is not trading consent. Once the wallet, executor, and risk limits are saved, a separate consent signature is required.
            </p>
          )}
          <p className="mt-3 text-xs leading-5 text-zinc-500">
            The connected Privy wallet saves automatically after customer sign-in. Server signing is shown only after Privy verifies that the configured server authorization key controls that wallet.
          </p>
          {wallet.error && <p className="mt-3 text-xs text-rose-300" data-testid="status-wallet-error">{wallet.error}</p>}
          {sessionActive && customer && (
            <div className="mt-4 grid gap-3 border-t border-zinc-800 pt-4 sm:grid-cols-2">
              <div>
                <div className="mono text-[9px] uppercase tracking-widest text-zinc-600">Customer record</div>
                <div className="mono mt-1 text-xs text-zinc-300" data-testid="text-customer-address">{shortAddress(customer.customer_address)}</div>
              </div>
              <div>
                <div className="mono text-[9px] uppercase tracking-widest text-zinc-600">Wallet network</div>
                <div className="mono mt-1 text-xs text-zinc-300" data-testid="status-owner-network">{connectedOnMainnet ? "Ethereum Mainnet" : "Mainnet connection required"}</div>
              </div>
            </div>
          )}
        </section>

        {!sessionActive && (
          <section className={`${sectionStyle} grid gap-4 sm:grid-cols-[1fr_auto] sm:items-center`} data-testid="status-custody-locked">
            <div>
              <div className={eyebrowStyle}>Customer-only access</div>
              <p className="mt-2 text-sm text-zinc-300">Connect the owner wallet and sign its one-time challenge to load this customer’s custody configuration.</p>
            </div>
            <div className="mono border border-zinc-800 px-3 py-2 text-[10px] uppercase tracking-wider text-zinc-500">No actions available</div>
          </section>
        )}

        {sessionActive && !customer && customerLoading && (
          <section className={`${sectionStyle} space-y-4`} aria-label="Loading customer custody configuration" data-testid="status-custody-loading">
            <div className="h-3 w-40 animate-pulse bg-zinc-800" />
            <div className="h-7 w-64 max-w-full animate-pulse bg-zinc-800/70" />
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="h-16 animate-pulse border border-zinc-800 bg-zinc-900/60" />
              <div className="h-16 animate-pulse border border-zinc-800 bg-zinc-900/60" />
            </div>
          </section>
        )}

        {customer && (
          <>
            <section className={`${sectionStyle} mb-5 space-y-5`} data-testid="section-wallet-setup">
              <StepHeading number="01" title="Privy wallets & executor" note="Verify the connected wallet in Privy, set its risk limits and executor, then set up a separate server signer for unattended trades." />
              <div className="max-w-2xl border border-zinc-800 bg-[#0d1315] p-3">
                <div className="mono text-[9px] uppercase tracking-widest text-zinc-500">Current connected Privy wallet</div>
                <div className="mono mt-2 break-all text-xs text-zinc-200" data-testid="text-current-privy-wallet">
                  {isPrivyWalletConnected ? wallet.address : "Connect Privy above to select the wallet"}
                </div>
                {!isPrivyWalletConnected && (
                  <p className="mt-2 text-[10px] leading-4 text-amber-300/80" data-testid="status-current-privy-required">
                    You can connect and save this wallet, or create a dedicated server-controlled wallet below.
                  </p>
                )}
              </div>
              {customer.wallet_address && (
                <div className={`mono text-[10px] ${customer.server_signer_ready ? "text-teal-300/80" : "text-amber-300/90"}`} data-testid="text-wallet-setup-state">
                  {serverWalletAvailable ? "Dedicated server-controlled Privy wallet confirmed" : "Saved Privy wallet; server signing is not confirmed"}: {customer.wallet_address}
                </div>
              )}
              <div>
                <div className="mb-3 flex items-center justify-between">
                  <div className={eyebrowStyle}>Risk limits</div>
                  <div className="flex items-center gap-3">
                    <span className="mono max-w-xl text-right text-[9px] uppercase tracking-wider text-zinc-600">Each route is also capped by live lender liquidity</span>
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="section-risk-limits">
                  {([
                    ["max_trade_eth", "Maximum trade", "ETH equivalent", 0.01, 1500, 0.01],
                    ["daily_loss_limit_eth", "Daily loss limit", "ETH", 0.01, 10, 0.01],
                    ["max_gas_gwei", "Gas price ceiling", "gwei", 1, 5000, 1],
                    ["minimum_wallet_eth", "Minimum gas reserve", "ETH", 0.001, 1, 0.001],
                    ["max_trades_per_day", "Maximum trades", "per day", 1, 20000, 1],
                  ] as const).map(([key, label, unit, min, max, step]) => (
                    <label key={key} className="border border-zinc-800 bg-[#0d1315] p-3 text-xs text-zinc-400">
                      <span className="flex items-baseline justify-between gap-2">{label}<span className="mono text-[9px] uppercase text-zinc-600">{unit} · {min}–{max}</span></span>
                      <Input
                        data-testid={`input-risk-${key}`}
                        type="number"
                        min={min}
                        max={max}
                        step={step}
                        value={risk[key]}
                        disabled={busy}
                        onChange={(event) => {
                          riskDirty.current = true;
                          const entered = event.target.value === "" ? 0 : Number(event.target.value);
                          setRisk((current) => ({
                            ...current,
                            [key]: key === "max_trades_per_day" ? Math.trunc(entered) : entered,
                          }));
                        }}
                        className="mono mt-2 h-9 rounded-none border-zinc-800 bg-transparent px-2 text-sm text-zinc-100 focus-visible:ring-teal-500/50"
                      />
                    </label>
                  ))}
                </div>
                <p className="mt-2 text-[10px] leading-4 text-zinc-500">The WETH auto-executor deployment defaults are 1,500 WETH per trade, 5,000 gwei, 20,000 trades/day, and a 10 WETH on-chain profit floor. The server additionally enforces at least 10 ETH net after buffered gas and the saved daily-loss limit; editing this form does not change deployed contract caps. At 500,000 gas units, 5,000 gwei permits a 2.5 ETH transaction fee; actual gas varies. Saving these values clears earlier consent. Trade size is still capped by live lender liquidity.</p>
              </div>
              <div className="max-w-2xl border-y border-zinc-800/80 py-4">
                <label className="block text-xs text-zinc-400">
                  Executor contract address
                  <Input
                    data-testid="input-executor-address"
                    value={executorAddress}
                    disabled={busy}
                    onChange={(event) => setExecutorAddress(event.target.value)}
                    placeholder="0x…"
                    className="mono mt-2 h-10 rounded-none border-zinc-700 bg-[#0b1012] text-xs focus-visible:ring-teal-500/50"
                  />
                </label>
                {!customer.executor_address && (
                  <p className="mt-2 break-all text-[10px] leading-4 text-amber-300/80" data-testid="status-default-executor-not-saved">
                    Prefilled for this customer, not yet saved. Confirm ownership and click Save wallet, executor &amp; risk limits to persist it.
                  </p>
                )}
                <div className="mt-4 border border-violet-900/50 bg-violet-950/10 p-4" data-testid="section-server-signer-setup">
                  <div className="mono text-[10px] uppercase tracking-widest text-violet-200/80">Server signer setup</div>
                  <p className="mt-2 text-xs leading-5 text-zinc-400">
                    Flasharb uses the server authorization key stored in Replit Secrets. Never paste a private key here or into the browser. Privy must confirm that this key owns the dedicated wallet before server signing can pass.
                  </p>
                  <p className="mt-2 text-[10px] leading-4 text-amber-200/80" data-testid="status-server-wallet-owner-prerequisite">
                    {isAutoExecutor
                      ? "Auto-executor trades are permissionless, so the managed Privy signer does not need to own the contract. The contract deployer must explicitly allowlist route tokens and enable trading; contract settings remain owner-only."
                      : "To create the server wallet, the customer session must be signed in by the executor’s current owner. If setup reports another owner address, sign out, connect that exact owner wallet, sign in again, then retry. A different connected Privy wallet cannot authorize the executor-owner change."}
                  </p>
                  <div className={`mt-2 text-[10px] ${readiness?.checks.provider?.ok ? "text-teal-300/80" : "text-amber-300/90"}`} data-testid="status-privy-server-credentials">
                    {readiness?.checks.provider?.detail
                      ? detailText(readiness.checks.provider.detail)
                      : "Sign in and refresh the checklist to verify server-side Privy configuration."}
                  </div>
                  {customer.server_signer_ready && (
                    <p className="mt-2 text-[10px] leading-4 text-teal-300/80" data-testid="status-server-signer-verified">
                      Verified server signer: {shortAddress(customer.wallet_address)}. Executor and risk limits are saved.
                    </p>
                  )}
                  <Button
                    data-testid="button-retry-server-signer"
                    className="mt-3"
                    variant="outline"
                    disabled={busy || !executorAddress.trim()}
                    onClick={() => void connectServerControlledWallet()}
                    title="Re-checks the existing customer-scoped Privy server wallet, authorization key, policy, executor, and risk limits."
                  >
                    {busy ? "Confirming server signer…" : "Retry server signer confirmation"}
                  </Button>
                </div>
                {!setupWalletAvailable ? (
                  <p className="mt-2 text-[10px] leading-4 text-amber-300/80" data-testid="status-confirm-executor-owner-required">
                    Save the connected Privy wallet or connect the dedicated server-controlled wallet before saving executor settings.
                  </p>
                ) : (
                  <p className="mt-2 text-[10px] leading-4 text-zinc-500">
                    This saves the selected wallet, executor, and all risk limits. Route size uses the lower of the configured maximum and live lender capacity; a user-owned wallet cannot pass the server-signer check.
                  </p>
                )}
              </div>
              <p className="max-w-3xl text-[10px] leading-4 text-amber-200/70" data-testid="status-policy-update-warning">
                The server-controlled wallet is customer-specific and receives a mainnet-only policy for this executor. If the wallet, executor, or limits change, prior consent is cleared and unattended execution is stopped.
              </p>
              {customer.wallet_address && (
                <div className="grid gap-3 border border-teal-950 bg-teal-950/20 p-3 sm:grid-cols-2">
                  <div>
                    <div className="mono text-[9px] uppercase tracking-widest text-teal-300/65">{customer.server_signer_ready ? "Server-managed wallet" : "Configured Privy wallet"}</div>
                    <div className="mono mt-1 break-all text-xs text-teal-100" data-testid="text-managed-wallet-address">{customer.wallet_address}</div>
                  </div>
                  <div>
                    <div className="mono text-[9px] uppercase tracking-widest text-teal-300/65">Executor</div>
                    <div className="mono mt-1 break-all text-xs text-teal-100" data-testid="text-executor-address">{customer.executor_address || "Not configured"}</div>
                  </div>
                </div>
              )}
              {customer.last_error && (
                <div className="flex gap-2 border border-amber-900/60 bg-amber-950/15 p-3 text-xs text-amber-200" data-testid="status-customer-last-error">
                  <CircleAlert size={14} className="mt-0.5 shrink-0" />{customer.last_error}
                </div>
              )}
            </section>

            {customer.wallet_address && (
              <section className={`${sectionStyle} mb-5 space-y-5`} data-testid="section-owner-consent">
                <StepHeading number="02" title="Consent & owner acceptance" note="Consent is a separate signature from the customer owner wallet. The server signer does not replace that authorization." />
                <div className="grid gap-3 md:grid-cols-2">
                  <div className={`border p-4 ${customer.consented ? "border-teal-900/80 bg-teal-950/15" : "border-zinc-800 bg-[#0d1315]"}`}>
                    <div className="flex items-center gap-2">
                      {customer.consented ? <Check size={15} className="text-teal-300" /> : <CircleHelp size={15} className="text-zinc-500" />}
                      <span className="mono text-[10px] uppercase tracking-wider text-zinc-300" data-testid="status-custody-consent">{customer.consented ? "Consent signed" : "Consent required"}</span>
                    </div>
                    <p className="mt-2 text-xs leading-5 text-zinc-500">Consent covers the saved Privy wallet, executor, and risk limits. Any configuration change clears the prior signature.</p>
                    <Button
                      data-testid="button-sign-consent"
                      className="mt-4"
                      disabled={busy}
                      onClick={() => void signConsent()}
                      title="Requests a separate wallet signature; it does not enable trading by itself."
                    >
                      {busy ? "Waiting for signature…" : customer.consented ? "Re-sign consent" : "Sign unattended-execution consent"}
                    </Button>
                    {!isOwnerWallet && <p className="mt-2 text-[10px] text-amber-300/80" data-testid="status-consent-owner-required">
                      Connect the customer owner wallet {shortAddress(customer.customer_address)} to sign; the configured Privy execution wallet can be a different address.
                    </p>}
                    {isOwnerWallet && !connectedOnMainnet && <p className="mt-2 text-[10px] text-amber-300/80" data-testid="status-consent-network-required">
                      Switch the customer owner wallet to Ethereum Mainnet before signing consent.
                    </p>}
                  </div>
                  <div className="border border-zinc-800 bg-[#0d1315] p-4">
                    <div className="flex items-center gap-2">
                      <CircleHelp size={15} className="text-zinc-400" />
                      <span className="mono text-[10px] uppercase tracking-wider text-zinc-300" data-testid="status-owner-transfer">
                        {customer.consented ? "Owner transfer step" : "Waiting for consent"}
                      </span>
                    </div>
                    <p className="mt-2 text-xs leading-5 text-zinc-500">The ownership transfer is already pending for the verified server-managed Privy wallet. Keep consent current, then submit the pending acceptance through Privy.</p>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button data-testid="button-accept-owner-transfer" variant="outline" disabled={busy || !customer.server_signer_ready || !customer.consented || !customer.executor_address} onClick={() => void acceptOwnership()}>
                        {busy ? "Submitting…" : "Accept ownership with Privy"}
                      </Button>
                    </div>
                    {ownershipError && (
                      <div className="mt-3 border border-rose-900/70 bg-rose-950/20 p-3 text-xs leading-5 text-rose-200" role="alert" aria-live="assertive" data-testid="status-ownership-error">
                        <div className="flex items-start gap-2"><CircleAlert size={14} className="mt-0.5 shrink-0 text-rose-300" /><span>{ownershipError}</span></div>
                        <p className="mt-2 text-[10px] text-rose-200/70">This action is server-submitted through Privy, so it does not open a wallet popup. The exact server/provider response is shown above.</p>
                      </div>
                    )}
                  </div>
                </div>
              </section>
            )}

            <section className={`${sectionStyle} mb-5 space-y-5`} data-testid="section-readiness">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <StepHeading number="03" title="Live setup checklist" note="Browser connection, saved settings, and server-side execution checks are shown separately." />
              </div>

              <div>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className={eyebrowStyle}>Current browser connection</div>
                  <span className="mono text-[10px] text-zinc-500">
                    {browserReadinessItems.filter((item) => item.ok).length} of {browserReadinessItems.length} connected
                  </span>
                </div>
                <div className="grid gap-2 md:grid-cols-3">
                  {browserReadinessItems.map((item) => (
                    <div key={item.key} className={`border p-3 ${item.ok ? "border-teal-900/70 bg-teal-950/15" : "border-amber-900/70 bg-amber-950/10"}`} data-testid={`row-readiness-${item.key}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-zinc-200">{item.label}</span>
                        <span className={`mono text-[9px] uppercase tracking-widest ${item.ok ? "text-teal-300" : "text-amber-300"}`}>{item.ok ? "Connected" : "Not connected"}</span>
                      </div>
                      <p className="mt-2 break-words text-[10px] leading-4 text-zinc-500">{item.detail}</p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border border-zinc-800 bg-[#0d1315] p-4" data-testid="status-saved-configuration">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className={eyebrowStyle}>Saved configuration</div>
                  <span className={`mono text-[9px] uppercase tracking-widest ${customer.executor_address && riskMatchesCustomer ? "text-teal-300" : "text-amber-300"}`}>
                    {customer.executor_address && riskMatchesCustomer ? "Matches saved values" : "Unsaved changes"}
                  </span>
                </div>
                <div className="mt-3 grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
                  <div><span className="text-zinc-500">Executor:</span> <span className="mono break-all text-zinc-200" data-testid="text-saved-executor">{customer.executor_address || "Not saved"}</span></div>
                  <div><span className="text-zinc-500">Wallet:</span> <span className="mono break-all text-zinc-200" data-testid="text-saved-wallet">{customer.wallet_address || "Not saved"}</span></div>
                  <div className="sm:col-span-2 text-zinc-400" data-testid="text-saved-risk-limits">
                    Max trade {customer.risk?.max_trade_eth ?? "Not set"} ETH · daily loss {customer.risk?.daily_loss_limit_eth ?? "Not set"} ETH · gas ceiling {customer.risk?.max_gas_gwei ?? "Not set"} gwei · reserve {customer.risk?.minimum_wallet_eth ?? "Not set"} ETH · {customer.risk?.max_trades_per_day ?? "Not set"} trades/day
                  </div>
                  {!riskMatchesCustomer && <div className="sm:col-span-2 text-[10px] text-amber-300/90">The displayed limits differ from the saved configuration. Save the wallet, executor, and risk settings to apply them.</div>}
                </div>
              </div>

              <div>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className={eyebrowStyle}>Server execution checks</div>
                  <div className="flex items-center gap-3">
                    {readiness ? (
                      <span className="mono text-[10px] text-zinc-400" data-testid="status-readiness-count">
                        {passedReadinessItems.length} passed · {pendingReadinessItems.length} need attention
                      </span>
                    ) : (
                      <span className="mono text-[10px] text-zinc-500">Waiting for server checks</span>
                    )}
                    <Button
                      data-testid="button-refresh-readiness"
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void withBusy(async () => {
                        await refresh();
                        setMessage("Server execution checks refreshed.");
                      })}
                    >
                      Refresh checklist
                    </Button>
                  </div>
                </div>
                {!readiness ? (
                  <div className="border border-zinc-800 p-4 text-xs text-zinc-500" data-testid="status-readiness-unavailable">
                    Server check results are not loaded yet. Use Refresh checklist to try again.
                  </div>
                ) : (
                  <div className="grid gap-4 lg:grid-cols-2">
                    <div className="space-y-2" data-testid="list-readiness-passed">
                      <h3 className="mono text-[9px] uppercase tracking-widest text-teal-300/80">Passing now · {passedReadinessItems.length}</h3>
                      {passedReadinessItems.length ? passedReadinessItems.map((item) => (
                        <div key={item.key} className="border border-teal-950 bg-teal-950/10 p-3" data-testid={`row-readiness-${item.key}`}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs text-zinc-200">{item.label}</span>
                            <span className="mono text-[9px] uppercase tracking-widest text-teal-300">Pass</span>
                          </div>
                          <p className="mt-2 break-words text-[10px] leading-4 text-zinc-500">{item.detail}</p>
                        </div>
                      )) : <p className="text-xs text-zinc-500">No server checks have passed yet.</p>}
                    </div>
                    <div className="space-y-2" data-testid="list-readiness-pending">
                      <h3 className="mono text-[9px] uppercase tracking-widest text-amber-300/80">Needs attention · {pendingReadinessItems.length}</h3>
                      {pendingReadinessItems.length ? pendingReadinessItems.map((item) => (
                        <div key={item.key} className="border border-amber-950 bg-amber-950/10 p-3" data-testid={`row-readiness-${item.key}`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs text-zinc-200">{item.label}</span>
                            <span className="mono text-[9px] uppercase tracking-widest text-amber-300">Hold</span>
                          </div>
                          <p className="mt-2 break-words text-[10px] leading-4 text-zinc-500">{item.detail}</p>
                          {isAutoExecutor && item.key === "contract_owner" && (
                            <div className="mt-3 border border-amber-900/50 bg-amber-950/10 p-3" data-testid="auto-executor-enable-control">
                              <label className="flex cursor-pointer items-start gap-2 text-[10px] leading-4 text-amber-100/80">
                                <input
                                  data-testid="checkbox-enable-auto-executor-acknowledgment"
                                  type="checkbox"
                                  checked={autoExecutorEnableAcknowledged}
                                  disabled={busy}
                                  onChange={(event) => setAutoExecutorEnableAcknowledged(event.target.checked)}
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-amber-400"
                                />
                                <span>
                                  I understand this owner-signed transaction enables permissionless contract calls: any account can submit an allowlisted route and the caller receives its profit. This is separate from starting server automation and costs mainnet gas.
                                </span>
                              </label>
                              <Button
                                type="button"
                                data-testid="button-enable-auto-executor-onchain"
                                disabled={busy || !autoExecutorEnableAcknowledged}
                                onClick={() => void enableAutoExecutorOnChain()}
                                className="mt-3"
                                title="Submits setTradingEnabled(true) from the connected auto-executor owner wallet."
                              >
                                {busy ? autoExecutorActionStage || "Preparing transaction…" : "Enable auto executor"}
                              </Button>
                              {error && (
                                <p className="mt-2 break-words text-xs leading-5 text-rose-300" role="alert" data-testid="status-enable-auto-executor-error">
                                  {error}
                                </p>
                              )}
                              {message && (
                                <p className={`mt-2 break-words text-xs leading-5 ${messageKind === "warning" ? "text-amber-200" : "text-teal-200"}`} role="status" aria-live="polite" data-testid="status-enable-auto-executor-message">
                                  {message}
                                </p>
                              )}
                              <p className="mt-2 text-[10px] leading-4 text-zinc-500">
                                {!autoExecutorEnableAcknowledged
                                  ? "Acknowledge the permissionless-execution notice to continue."
                                  : !wallet.provider || !wallet.address
                                  ? "Click to see the required wallet connection steps, or connect the auto-executor owner wallet first."
                                  : !connectedOnMainnet
                                    ? "Click to see the required network steps, or switch the connected owner wallet to Ethereum Mainnet."
                                    : "The app verifies the contract owner and simulates the call before opening your wallet. The wallet signs and broadcasts; the app never relays this transaction. Deployment policy still gates the separate server-automation control."}
                              </p>
                              {customer.server_signer_ready && customer.wallet_address && customer.executor_address && (
                                <div className="mt-4 border-t border-zinc-800 pt-4" data-testid="auto-executor-server-enable-control">
                                  <div className="mono text-[9px] uppercase tracking-widest text-violet-200/80">Verified server-side owner signer</div>
                                  <p className="mt-2 text-[10px] leading-4 text-zinc-400">
                                    Uses the verified Privy signer, not the connected browser wallet. The signer must be the contract owner and have enough ETH for the estimated Mainnet fees.
                                  </p>
                                  <label className="mt-3 flex cursor-pointer items-start gap-2 text-[10px] leading-4 text-amber-100/80">
                                    <input
                                      data-testid="checkbox-enable-auto-executor-server-acknowledgment"
                                      type="checkbox"
                                      checked={serverAutoExecutorEnableAcknowledged}
                                      disabled={busy}
                                      onChange={(event) => setServerAutoExecutorEnableAcknowledged(event.target.checked)}
                                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-amber-400"
                                    />
                                    <span>
                                      I authorize the verified server signer to submit owner transactions on Ethereum Mainnet. Configuring caps changes WETH limits and enables permissionless execution; gas is paid by the server signer.
                                    </span>
                                  </label>
                                  <div className="mt-3 flex flex-wrap gap-2">
                                    <Button
                                      type="button"
                                      data-testid="button-enable-auto-executor-server"
                                      disabled={busy || !serverAutoExecutorEnableAcknowledged}
                                      onClick={() => void enableAutoExecutorWithServerSigner()}
                                      variant="outline"
                                      title="Submits setTradingEnabled(true) from the verified server-side contract owner."
                                    >
                                      Enable with server-side signer
                                    </Button>
                                    <Button
                                      type="button"
                                      data-testid="button-configure-enable-auto-executor-server"
                                      disabled={busy || !serverAutoExecutorEnableAcknowledged || !riskMatchesCustomer}
                                      onClick={() => void configureAndEnableAutoExecutorWithServerSigner()}
                                      title="Applies saved WETH trade, gas, and daily-trade caps, then enables only after cap transactions confirm."
                                    >
                                      {busy ? "Submitting…" : "Configure saved WETH caps & enable"}
                                    </Button>
                                  </div>
                                  {!riskMatchesCustomer && (
                                    <p className="mt-2 text-[10px] leading-4 text-amber-300/90" data-testid="status-server-enable-save-risk-first">
                                      Save the displayed WETH limits before using Configure saved WETH caps & enable.
                                    </p>
                                  )}
                                  {serverAutoExecutorError && (
                                    <p className="mt-2 break-words text-xs leading-5 text-rose-300" role="alert" data-testid="status-enable-auto-executor-server-error">
                                      {serverAutoExecutorError}
                                    </p>
                                  )}
                                  {serverAutoExecutorMessage && (
                                    <p className="mt-2 break-words text-xs leading-5 text-teal-200" role="status" aria-live="polite" data-testid="status-enable-auto-executor-server-message">
                                      {serverAutoExecutorMessage}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )) : <p className="text-xs text-teal-300/80">Every server check currently passes.</p>}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {customer.server_signer_ready && customer.wallet_address && customer.executor_address && isAutoExecutor && (
              <section className={`${sectionStyle} mb-5`} data-testid="section-auto-payout">
                <StepHeading
                  number="04"
                  title="Automatic trade payout"
                  note="Successful auto trades pay profit directly to the wallet that submitted the contract call."
                />
                <div className="mt-4 border border-teal-950 bg-teal-950/20 p-4">
                  <div className="mono text-[9px] uppercase tracking-widest text-teal-300/65">Payout wallet</div>
                  <div className="mono mt-1 break-all text-xs text-teal-100" data-testid="text-auto-payout-wallet">
                    {customer.wallet_address}
                  </div>
                  <p className="mt-2 text-[10px] leading-4 text-zinc-400">
                    The contract pays in the route’s starting token (WETH for WETH routes) to this server-managed Privy wallet because it signs and submits the trade. This does not change the manual executor’s payout behavior.
                  </p>
                </div>
              </section>
            )}
            {customer.server_signer_ready && customer.wallet_address && customer.executor_address && readiness && !isAutoExecutor && (
              <section className={`${sectionStyle} mb-5`} data-testid="section-simulated-withdrawal">
                <StepHeading number="04" title="ETH withdrawal" note="This is a separate, explicit on-chain transaction to your signed-in owner address. The exact withdrawal is simulated first; the submitted transaction can spend gas." />
                <div className="mt-5 grid gap-4 border border-zinc-800 bg-[#0d1315] p-4 sm:grid-cols-[minmax(0,220px)_auto_1fr] sm:items-end">
                  <label className="block text-xs text-zinc-400">
                    Amount <span className="mono text-[9px] uppercase text-zinc-600">ETH</span>
                    <Input data-testid="input-withdraw-amount" type="number" min="0.000000000000000001" step="any" value={withdrawAmount} disabled={busy} onChange={(event) => setWithdrawAmount(event.target.value)} placeholder="0.00" className="mono mt-2 h-10 rounded-none border-zinc-700 bg-[#0b1012] text-sm focus-visible:ring-teal-500/50" />
                  </label>
                  <div className="min-w-0">
                    <div className="mono text-[9px] uppercase tracking-widest text-zinc-600">Fixed recipient · signed-in owner</div>
                    <div className="mono mt-1 break-all text-xs text-zinc-300" data-testid="text-withdraw-recipient">{customer.customer_address}</div>
                  </div>
                </div>
                {!isOwnerWallet && <p className="mt-2 text-[10px] text-amber-300/80" data-testid="status-withdraw-owner-required">The connected wallet must match the signed-in customer before requesting this simulation.</p>}
              </section>
            )}

            <section className={`${sectionStyle} mb-5`} data-testid="section-automation-control">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className={eyebrowStyle}>Execution control</div>
                  <h2 className="mt-1 text-[15px] font-medium text-zinc-100">Unattended automation</h2>
                  <p className="mt-1 max-w-xl text-xs leading-5 text-zinc-500">Start unattended mode when setup is ready, even if no opportunity is available. Every route is simulated again before the server can send it.</p>
                </div>
                <div className={`mono border px-3 py-2 text-[10px] uppercase tracking-wider ${customer.enabled ? "border-amber-800/70 bg-amber-950/20 text-amber-200" : "border-zinc-700 text-zinc-400"}`} data-testid="status-automation">
                  {customer.enabled ? "Automation enabled" : "Automation disabled"}
                </div>
              </div>
              <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-zinc-800 pt-4">
                <Button
                  data-testid="button-start-unattended-arbitrage"
                  disabled={busy || deploymentEnabled !== true || customer.enabled}
                  onClick={() => void enable()}
                  title={deploymentEnabled === false ? "Live custodial submission is disabled by deployment policy." : "Rechecks required setup and authorization gates before enabling."}
                >
                  {busy ? "Checking readiness…" : customer.enabled ? "Unattended arbitrage enabled" : "Start unattended arbitrage"}
                </Button>
                {customer.enabled && (
                  <Button data-testid="button-stop-unattended-arbitrage" variant="outline" disabled={busy} onClick={() => void disable()}>
                    Stop unattended arbitrage
                  </Button>
                )}
                {deploymentEnabled === false && <span className="text-xs text-amber-300/90" data-testid="status-deployment-policy">Live custodial submission is disabled by deployment policy and remains off by default.</span>}
                {deploymentEnabled && <span className="text-xs text-zinc-500" data-testid="status-enable-readiness-hold">{readiness?.ready ? "Required setup checks currently pass; Start performs a fresh check before enabling." : "Start rechecks the saved setup and reports any remaining blocker. Each opportunity still needs a fresh exact simulation before submission."}</span>}
              </div>
            </section>
          </>
        )}

        {(message || error) && (
          <div role={error ? "alert" : "status"} aria-live={error ? "assertive" : "polite"} className={`mb-5 flex gap-2 border p-4 text-sm ${error ? "border-rose-900/70 bg-rose-950/20 text-rose-200" : messageKind === "warning" ? "border-amber-900/70 bg-amber-950/20 text-amber-100" : "border-teal-900/70 bg-teal-950/15 text-teal-100"}`} data-testid={error ? "status-custody-error" : messageKind === "warning" ? "status-custody-warning" : "status-custody-message"}>
            {error || messageKind === "warning" ? <CircleAlert size={16} className={`mt-0.5 shrink-0 ${error ? "text-rose-300" : "text-amber-300"}`} /> : <Check size={16} className="mt-0.5 shrink-0 text-teal-300" />}
            <span>{error || message}</span>
          </div>
        )}

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-4">
          <span className="mono text-[9px] uppercase tracking-widest text-zinc-600">Flasharb · Customer custody console</span>
          <span className="mono text-[9px] uppercase tracking-widest text-zinc-700">Signatures and execution are separate actions</span>
        </footer>
      </div>
    </main>
  );
}
