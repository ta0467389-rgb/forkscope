import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, errMsg } from "../lib/api";
import type { AutoExecutionOutcome } from "../lib/autoExecution";
import {
  MAINNET_CHAIN_ID,
  connectedWalletAccount,
  connectedWalletProvider,
  sendWalletTransaction,
  subscribeToWalletConnection,
  switchToMainnet,
  walletErrorMessage,
  walletProviderName,
} from "../lib/evmWallet";
import { short } from "../lib/format";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { useBrowserWallet } from "./BrowserWallet";

type WalletTransaction = {
  from: string;
  to: string;
  data: string;
  value: string;
  chain_id: number;
  gas_estimate?: number;
};

type RouteTokenStatus = {
  address: string;
  symbol: string;
  has_code: boolean;
  allowed: boolean | null;
  status: "allowed" | "not_allowed" | "not_a_contract" | "unreadable";
  allow_transaction?: WalletTransaction | null;
};

type RouteTokenValidation = {
  chain_id: number;
  block: number;
  checked_at: number;
  executor: string;
  owner: string | null;
  owner_matches: boolean;
  paused: boolean;
  tokens: RouteTokenStatus[];
};

type Preflight = {
  ready: boolean;
  reason?: string;
  executor_address?: string;
  route?: string;
  fork_block?: number;
  current_block?: number;
  fork_age_blocks?: number;
  target_net_profit_eth?: number;
  expected_profit_eth?: number;
  estimated_gas_fee_eth?: number;
  estimated_net_profit_eth?: number;
  gas_price_gwei?: number;
  minimum_profit_raw?: string;
  minimum_profit_eth?: number;
  deadline?: number;
  executor_profile?: "atomic_two_leg" | "flasharb_multi";
  transaction?: WalletTransaction;
  missing_tokens?: string[];
  allowlist_transaction?: WalletTransaction;
  allowlist_transactions?: WalletTransaction[];
  route_legs?: {
    leg: number;
    dex: string;
    kind: "v2" | "v3";
    pool: string;
    token_in: string;
    token_in_symbol: string;
    token_out: string;
    token_out_symbol: string;
    fee?: number | null;
  }[];
  route_tokens?: { address: string; symbol: string; allowed: boolean }[];
  warning?: string;
};

type Receipt = { status?: string } | null;

const isEthereumAddress = (address: string) => /^0x[0-9a-fA-F]{40}$/.test(address);

const assertPreflightUsesExecutor = (data: Preflight, executorAddress: string) => {
  const configuredExecutor = executorAddress.trim();
  if (!isEthereumAddress(configuredExecutor)) {
    throw new Error("Set a valid executor contract address in Guardrails before preflight.");
  }
  const expectedExecutor = configuredExecutor.toLowerCase();
  const transactions = [
    data.transaction,
    data.allowlist_transaction,
    ...(data.allowlist_transactions || []),
  ].filter((transaction): transaction is WalletTransaction => Boolean(transaction));

  if (
    (data.executor_address && (
      !isEthereumAddress(data.executor_address)
      || data.executor_address.toLowerCase() !== expectedExecutor
    ))
    || transactions.some((transaction) => (
      !isEthereumAddress(transaction.to)
      || transaction.to.toLowerCase() !== expectedExecutor
    ))
  ) {
    throw new Error("Preflight target does not match the current Guardrails executor. Refresh Guardrails and retry.");
  }
  if (data.transaction && data.transaction.chain_id !== 1) {
    throw new Error("Preflight returned a trade transaction that is not for Ethereum Mainnet.");
  }
  return expectedExecutor;
};

type Props = {
  candidateId: string;
  route: string;
  routeTokenAddresses: string[];
  executorAddress?: string;
  previousExecution?: { status?: string; tx_hash?: string };
  eligible: boolean;
  historicalProofFallback?: boolean;
  routeTokensDialogRequested?: boolean;
  autoExecute?: boolean;
  onAutoExecutionResult?: (
    candidateId: string,
    outcome: AutoExecutionOutcome,
    detail?: string,
  ) => void;
  onExecuted: () => void;
};

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const WalletExecution = ({
  candidateId,
  route,
  routeTokenAddresses,
  executorAddress,
  previousExecution,
  eligible,
  historicalProofFallback = false,
  routeTokensDialogRequested = false,
  autoExecute = false,
  onAutoExecutionResult,
  onExecuted,
}: Props) => {
  const browserWallet = useBrowserWallet();
  const activeProvider = browserWallet.provider ?? connectedWalletProvider();
  const walletAddress = browserWallet.address || connectedWalletAccount();
  const [account, setAccount] = useState(walletAddress);
  const [providerRevision, setProviderRevision] = useState(0);
  const [chainId, setChainId] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [preflightAt, setPreflightAt] = useState(0);
  const [preflightExecutorAddress, setPreflightExecutorAddress] = useState("");
  const [routeTokenValidation, setRouteTokenValidation] = useState<RouteTokenValidation | null>(null);
  const [routeTokenChecking, setRouteTokenChecking] = useState(false);
  const [routeTokenStatus, setRouteTokenStatus] = useState("");
  const [routeTokensDialogOpen, setRouteTokensDialogOpen] = useState(false);
  const [pendingHash, setPendingHash] = useState("");
  const [pendingKind, setPendingKind] = useState<"allowlist" | "trade" | null>(null);
  const preflightRequestKey = useRef("");
  const routeTokenValidationRequestKey = useRef("");
  const autoSendAttempted = useRef(false);
  const autoOutcomeReported = useRef(false);
  const reportAutoOutcome = (outcome: AutoExecutionOutcome, detail?: string) => {
    if (!autoExecute || autoOutcomeReported.current) return;
    autoOutcomeReported.current = true;
    onAutoExecutionResult?.(candidateId, outcome, detail);
  };

  useEffect(() => {
    autoSendAttempted.current = false;
    autoOutcomeReported.current = false;
  }, [candidateId, autoExecute]);

  useEffect(() => subscribeToWalletConnection(({ provider, account: connectedAccount }) => {
    if (activeProvider !== provider) return;
    if (!connectedAccount) {
      setAccount("");
      setChainId("");
      setPreflight(null);
      setStatus("Wallet disconnected. Reconnect before running another preflight.");
      return;
    }
    setAccount(connectedAccount);
    setPreflight(null);
    setStatus(`Connected ${short(connectedAccount)} with ${walletProviderName()}. Checking wallet network…`);
    setProviderRevision((revision) => revision + 1);
  }), [activeProvider]);

  useEffect(() => {
    setAccount(walletAddress);
    setChainId(String(browserWallet.chainId || "").toLowerCase());
    setPreflight(null);
    setPreflightAt(0);
    setPreflightExecutorAddress("");
    setRouteTokenValidation(null);
    routeTokenValidationRequestKey.current = "";
    preflightRequestKey.current = "";
  }, [walletAddress, browserWallet.chainId, executorAddress]);

  useEffect(() => {
    setRouteTokensDialogOpen(false);
    setRouteTokenValidation(null);
    setRouteTokenStatus("");
    routeTokenValidationRequestKey.current = "";
  }, [candidateId]);

  useEffect(() => {
    if (routeTokensDialogRequested) setRouteTokensDialogOpen(true);
  }, [candidateId, routeTokensDialogRequested]);

  useEffect(() => {
    const provider = activeProvider;
    if (!provider) return;
    const updateAccounts = (value: unknown) => {
      const accounts = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
      setAccount(accounts[0] || "");
      setPreflight(null);
    };
    const updateChain = (value: unknown) => {
      setChainId(String(value || "").toLowerCase());
      setPreflight(null);
    };
    const clearWallet = () => {
      setAccount("");
      setChainId("");
      setPreflight(null);
      setStatus("Wallet disconnected. Reconnect before running another preflight.");
    };
    void provider.request({ method: "eth_accounts" }).then(updateAccounts).catch(() => setAccount(""));
    void provider.request({ method: "eth_chainId" }).then(updateChain).catch(() => setChainId(""));
    provider.on?.("accountsChanged", updateAccounts);
    provider.on?.("chainChanged", updateChain);
    provider.on?.("disconnect", clearWallet);
    return () => {
      provider.removeListener?.("accountsChanged", updateAccounts);
      provider.removeListener?.("chainChanged", updateChain);
      provider.removeListener?.("disconnect", clearWallet);
    };
  }, [activeProvider, providerRevision]);

  const switchNetwork = async () => {
    const provider = activeProvider;
    if (!provider || !account) return;
    setBusy(true);
    try {
      await switchToMainnet(provider);
      const currentChainId = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
      setChainId(currentChainId);
      setPreflight(null);
      setStatus(`Connected ${short(account)} on Ethereum Mainnet.`);
    } catch (error) {
      const message = walletErrorMessage(error);
      setStatus(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const requestPreflight = async (): Promise<Preflight> => {
    if (!account) throw new Error("Connect the executor owner wallet first.");
    const configuredExecutor = executorAddress?.trim() || "";
    const { data } = await api.post<Preflight>(`/candidates/${candidateId}/wallet-preflight`, { account });
    const expectedExecutor = assertPreflightUsesExecutor(data, configuredExecutor);
    setPreflight(data);
    setPreflightAt(Date.now());
    setPreflightExecutorAddress(expectedExecutor);
    setStatus(data.ready ? "Fresh mainnet preflight passed. Review the estimate before sending." : data.reason || "Route is not ready.");
    return data;
  };

  const prepare = async () => {
    if (!eligible) {
      setStatus("This opportunity needs a landed mainnet-fork pass before execution is available.");
      return;
    }
    setBusy(true);
    try {
      const provider = activeProvider;
      if (!provider) throw new Error("No injected EVM wallet found.");
      await switchToMainnet(provider);
      const accounts = await provider.request({ method: "eth_accounts" });
      const currentAccount = Array.isArray(accounts) ? String(accounts[0] || "") : "";
      if (!account || currentAccount.toLowerCase() !== account.toLowerCase()) {
        throw new Error("Reconnect the executor owner wallet before preflight.");
      }
      await requestPreflight();
    } catch (error) {
      setPreflight(null);
      const message = errMsg(error);
      setStatus(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const verifyWallet = async () => {
    const provider = activeProvider;
    if (!provider) throw new Error("No injected EVM wallet found.");
    await switchToMainnet(provider);
    const accounts = await provider.request({ method: "eth_accounts" });
    const active = Array.isArray(accounts) ? String(accounts[0] || "") : "";
    if (!account || active.toLowerCase() !== account.toLowerCase()) {
      throw new Error("Wallet account changed. Reconnect and run preflight again.");
    }
    return provider;
  };

  const waitForReceipt = async (provider: NonNullable<ReturnType<typeof connectedWalletProvider>>, txHash: string) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const receipt = await provider.request({
        method: "eth_getTransactionReceipt",
        params: [txHash],
      }) as Receipt;
      if (receipt) return receipt;
      await sleep(2000);
    }
    return null;
  };

  const validateRouteTokens = async (): Promise<RouteTokenValidation | null> => {
    if (!executorAddress || !isEthereumAddress(executorAddress)) {
      setRouteTokenValidation(null);
      setRouteTokenStatus("Set a valid executor contract in Guardrails before checking route-token permissions.");
      return null;
    }
    if (!routeTokenAddresses.length) {
      setRouteTokenValidation(null);
      setRouteTokenStatus("This candidate has no token addresses in its saved pool route.");
      return null;
    }
    if (routeTokenAddresses.some((address) => !isEthereumAddress(address))) {
      setRouteTokenValidation(null);
      setRouteTokenStatus("The candidate route contains an invalid token address; no permission request was prepared.");
      return null;
    }

    setRouteTokenChecking(true);
    setRouteTokenValidation(null);
    setRouteTokenStatus("Checking the exact route tokens against the configured executor on Ethereum Mainnet…");
    try {
      const tokens = [...new Set(routeTokenAddresses.map((address) => address.toLowerCase()))];
      const { data } = await api.post<RouteTokenValidation>("/executor/token-allowlist/validate", {
        tokens,
        account: account || null,
      });
      const expectedExecutor = executorAddress.toLowerCase();
      if (
        !isEthereumAddress(data.executor)
        || data.executor.toLowerCase() !== expectedExecutor
        || data.chain_id !== 1
      ) {
        throw new Error("Route-token validation did not match the configured executor on Ethereum Mainnet.");
      }
      if (!Array.isArray(data.tokens) || data.tokens.some((token) => !tokens.includes(token.address.toLowerCase()))) {
        throw new Error("Route-token validation returned tokens outside this candidate route.");
      }
      const returnedTokens = new Set(data.tokens.map((token) => token.address.toLowerCase()));
      if (tokens.some((address) => !returnedTokens.has(address))) {
        throw new Error("Route-token validation did not return a status for every token in this candidate route.");
      }
      for (const token of data.tokens) {
        const transaction = token.allow_transaction;
        if (!transaction) continue;
        if (
          transaction.chain_id !== 1
          || !isEthereumAddress(transaction.from)
          || !isEthereumAddress(transaction.to)
          || transaction.to.toLowerCase() !== expectedExecutor
          || (data.owner && transaction.from.toLowerCase() !== data.owner.toLowerCase())
        ) {
          throw new Error("A route-token permission request does not match the verified owner and configured executor.");
        }
      }
      setRouteTokenValidation(data);
      const notAllowed = data.tokens.filter((token) => token.status === "not_allowed").length;
      setRouteTokenStatus(notAllowed
        ? `${notAllowed} route token${notAllowed === 1 ? "" : "s"} need owner approval.`
        : "Route-token permissions checked at the current Ethereum block.");
      return data;
    } catch (error) {
      setRouteTokenValidation(null);
      const message = errMsg(error);
      setRouteTokenStatus(message);
      return null;
    } finally {
      setRouteTokenChecking(false);
    }
  };

  const routeTokenAddressKey = routeTokenAddresses.map((address) => address.toLowerCase()).join(",");
  useEffect(() => {
    if (!routeTokensDialogOpen) return;
    const key = `${candidateId}:${routeTokenAddressKey}:${account.toLowerCase()}:${(executorAddress || "").toLowerCase()}:${chainId}`;
    if (routeTokenValidationRequestKey.current === key) return;
    routeTokenValidationRequestKey.current = key;
    void validateRouteTokens();
  }, [routeTokensDialogOpen, candidateId, routeTokenAddressKey, account, executorAddress, chainId]);

  const sendAllowlist = async () => {
    const validation = routeTokenValidation;
    const missing = validation?.tokens.filter((token) => token.status === "not_allowed") || [];
    const transactions = missing
      .map((token) => token.allow_transaction)
      .filter((transaction): transaction is WalletTransaction => Boolean(transaction));
    if (!validation || !missing.length) {
      setRouteTokenStatus("No current route-token permission transaction is available.");
      return;
    }
    if (Date.now() / 1000 - validation.checked_at > 60) {
      setRouteTokenValidation(null);
      setRouteTokenStatus("Token validation expired. Refresh token status before approving.");
      return;
    }
    if (!validation.owner_matches || !account) {
      setRouteTokenStatus("Connect the configured executor owner wallet before approving route-token permissions.");
      return;
    }
    if (validation.paused) {
      setRouteTokenStatus("The executor is paused; unpause it before allowing route tokens.");
      return;
    }
    if (!onMainnet) {
      setRouteTokenStatus("Switch the connected owner wallet to Ethereum Mainnet before approving.");
      return;
    }
    if (transactions.length !== missing.length) {
      setRouteTokenStatus("A safe permission transaction is unavailable for at least one route token.");
      return;
    }
    const provider = activeProvider;
    if (!provider) {
      setRouteTokenStatus("The connected wallet is unavailable. Reconnect it, then retry route-token setup.");
      return;
    }
    setBusy(true);
    try {
      for (const [index, transaction] of transactions.entries()) {
        if (
          transaction.chain_id !== 1
          || transaction.to.toLowerCase() !== executorAddress?.toLowerCase()
          || transaction.from.toLowerCase() !== account.toLowerCase()
        ) {
          throw new Error("A permission request no longer matches the connected owner and configured executor.");
        }
        setRouteTokenStatus(`Review route-token permission ${index + 1}/${transactions.length} in your wallet.`);
        const hash = await sendWalletTransaction(provider, {
          from: account,
          to: transaction.to,
          data: transaction.data,
          value: "0x0",
        });
        if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
          throw new Error("Wallet did not return a valid allowlist transaction hash.");
        }
        setPendingHash(hash);
        setPendingKind("allowlist");
        setRouteTokenStatus(`Owner approval ${index + 1}/${transactions.length} submitted. Waiting for mainnet confirmation…`);
        const receipt = await waitForReceipt(provider, hash);
        if (!receipt) {
          setRouteTokenStatus(`Allowlist transaction is still pending: ${hash}`);
          return;
        }
        setPendingHash("");
        setPendingKind(null);
        if (receipt.status?.toLowerCase() !== "0x1") {
          throw new Error("Allowlist transaction reverted; the wallet still paid gas.");
        }
      }
      setRouteTokenStatus("Token permissions confirmed. Rechecking this route against the on-chain allowlist…");
      toast.success("Route token approval confirmed");
      await validateRouteTokens();
    } catch (error) {
      const message = errMsg(error) || walletErrorMessage(error);
      setRouteTokenStatus(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const recordTrade = async (txHash: string) => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const { data } = await api.post<{ status: string; trade?: unknown }>("/wallet-trades/record", {
        candidate_id: candidateId,
        account,
        tx_hash: txHash,
      });
      if (data.status === "landed" || data.status === "reverted") return data.status;
      await sleep(2500);
    }
    return "pending";
  };

  const checkPending = async () => {
    if (!pendingHash || !pendingKind) return;
    setBusy(true);
    try {
      const provider = await verifyWallet();
      const receipt = await waitForReceipt(provider, pendingHash);
      if (!receipt) {
        setStatus(`Transaction is still pending on mainnet: ${pendingHash}`);
        return;
      }
      if (pendingKind === "allowlist") {
        setPendingHash("");
        setPendingKind(null);
        if (receipt.status?.toLowerCase() !== "0x1") {
          setStatus(`Allowlist transaction reverted; gas was charged: ${pendingHash}`);
          setRouteTokenStatus(`Allowlist transaction reverted; gas was charged: ${pendingHash}`);
          toast.error("Allowlist transaction reverted; gas was charged.");
          return;
        }
        setRouteTokenStatus("Allowlist transaction confirmed. Rechecking the route-token permissions…");
        await validateRouteTokens();
        return;
      }
      const result = await recordTrade(pendingHash);
      if (result === "landed" || result === "reverted") {
        const hash = pendingHash;
        setPendingHash("");
        setPendingKind(null);
        setPreflight(null);
        if (result === "landed") {
          setStatus(`Trade landed: ${hash}`);
          toast.success("Wallet-approved trade landed");
        } else {
          setStatus(`Trade reverted; gas was charged: ${hash}`);
          toast.error("Trade reverted; gas was still charged.");
        }
        onExecuted();
      } else {
        setStatus(receipt.status?.toLowerCase() === "0x0"
          ? `Transaction reverted and gas was charged; backend receipt indexing is pending: ${pendingHash}`
          : `Transaction confirmed by wallet; backend receipt indexing is pending: ${pendingHash}`);
      }
    } catch (error) {
      const message = errMsg(error);
      setStatus(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const sendTrade = async () => {
    if (pendingHash || previousExecution?.status === "submitted") {
      toast.error("This candidate already has a pending wallet transaction.");
      reportAutoOutcome("pending", "This route already has a pending wallet transaction.");
      return;
    }
    setBusy(true);
    try {
      if (!eligible || !account || !onMainnet) {
        throw new Error("Connect the executor owner wallet on Ethereum Mainnet and run a fresh preflight first.");
      }
      const provider = activeProvider;
      if (!provider) throw new Error("The connected wallet is no longer available. Reconnect and run preflight again.");
      await verifyWallet();
      const prepared = await requestPreflight();
      const transaction = prepared.transaction;
      if (!prepared.ready || !transaction) {
        reportAutoOutcome("blocked", prepared.reason || "Fresh executor preflight did not provide a ready transaction.");
        return;
      }
      if (prepared.missing_tokens?.length) {
        setStatus("Route tokens need permission. Review the route-token approval before retrying execution.");
        reportAutoOutcome("blocked", "The fresh executor preflight requires route-token permissions.");
        return;
      }
      if (!prepared.deadline || prepared.deadline <= Math.floor(Date.now() / 1000)) {
        toast.error("Fresh preflight expired before wallet approval. Retry the review.");
        setPreflight(null);
        reportAutoOutcome("blocked", "Fresh preflight expired before wallet approval.");
        return;
      }
      if (transaction.to.toLowerCase() !== (executorAddress || "").trim().toLowerCase()) {
        throw new Error("Trade target no longer matches the Guardrails executor. Refresh Guardrails and retry.");
      }
      const call = { from: account, to: transaction.to, data: transaction.data, value: "0x0" };
      // The fresh server preflight already simulated this exact calldata and
      // supplied its gas estimate. Avoid RPC awaits before the wallet request
      // so the provider can show its per-transaction approval immediately.
      const estimate = BigInt(String(transaction.gas_estimate || 0));
      if (estimate <= 0n) throw new Error("Preflight did not return a valid gas estimate. Run preflight again.");
      const gas = `0x${((estimate * 125n + 99n) / 100n + 20_000n).toString(16)}`;
      setStatus("Review the route, gas fee, and contract call in your wallet before approving.");
      const hash = await sendWalletTransaction(provider, { ...call, gas });
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error("Wallet did not return a valid transaction hash.");
      }
      setPendingHash(hash);
      setPendingKind("trade");
      setStatus(`Trade submitted. Waiting for mainnet confirmation: ${hash}`);
      const receipt = await waitForReceipt(provider, hash);
      if (!receipt) {
        setStatus(`Trade is still pending in your wallet: ${hash}`);
        reportAutoOutcome("pending", "The transaction is still pending; automatic route preparation stopped.");
        return;
      }
      const recorded = await recordTrade(hash);
      if (recorded === "landed") {
        setPendingHash("");
        setPendingKind(null);
        toast.success("Wallet-approved trade landed");
        setStatus(`Trade landed: ${hash}`);
        setPreflight(null);
        reportAutoOutcome("landed");
        onExecuted();
      } else if (recorded === "reverted") {
        setPendingHash("");
        setPendingKind(null);
        toast.error("Trade reverted; gas was still charged.");
        setStatus(`Trade reverted; gas was charged: ${hash}`);
        setPreflight(null);
        reportAutoOutcome("reverted", "The wallet transaction reverted; automatic route preparation stopped.");
        onExecuted();
      } else {
        setStatus(receipt.status?.toLowerCase() === "0x0"
          ? `Transaction reverted and gas was charged; backend receipt indexing is pending: ${hash}`
          : `Transaction confirmed by the wallet; backend receipt indexing is pending: ${hash}`);
        reportAutoOutcome("pending", "Receipt indexing is pending; automatic route preparation stopped.");
      }
    } catch (error) {
      const message = errMsg(error);
      setStatus(message);
      reportAutoOutcome("failed", message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const onMainnet = chainId === MAINNET_CHAIN_ID || chainId === "1";
  const alreadyUsed = ["submitted", "landed", "reverted"].includes(previousExecution?.status || "");
  const canExecute = eligible && Boolean(account) && onMainnet && !busy && !alreadyUsed && !pendingHash;
  const needsRouteTokenApproval = Boolean(
    preflight?.missing_tokens?.length
    && (preflight.allowlist_transactions?.length || preflight.allowlist_transaction),
  );
  const preflightFresh = Boolean(
    preflight?.ready
    && preflightExecutorAddress === (executorAddress || "").trim().toLowerCase()
    && Date.now() - preflightAt <= 30_000
    && preflight.deadline
    && preflight.deadline > Math.floor(Date.now() / 1000),
  );
  const routeTokensNeedingPermission = routeTokenValidation?.tokens.filter((token) => token.status === "not_allowed") || [];
  const routeTokenTransactions = routeTokensNeedingPermission
    .map((token) => token.allow_transaction)
    .filter((transaction): transaction is WalletTransaction => Boolean(transaction));
  const routeTokenValidationFresh = Boolean(
    routeTokenValidation
    && Date.now() / 1000 - routeTokenValidation.checked_at <= 60,
  );
  const canApproveRouteTokens = Boolean(
    routeTokenValidationFresh
    && routeTokensNeedingPermission.length
    && routeTokenTransactions.length === routeTokensNeedingPermission.length
    && routeTokenValidation?.owner_matches
    && !routeTokenValidation.paused
    && account
    && onMainnet
    && activeProvider,
  );

  const openRouteTokensDialog = () => {
    setRouteTokensDialogOpen(true);
  };

  const refreshRouteTokens = () => {
    if (routeTokenChecking || busy || pendingHash) return;
    routeTokenValidationRequestKey.current = "";
    void validateRouteTokens();
  };

  useEffect(() => {
    if (!eligible || !account || !onMainnet || pendingHash || alreadyUsed) return;
    const key = `${candidateId}:${account.toLowerCase()}:${chainId}:${providerRevision}:${(executorAddress || "").toLowerCase()}`;
    if (preflightRequestKey.current === key) return;
    preflightRequestKey.current = key;
    let cancelled = false;
    setStatus("Checking the selected route and preparing its token permissions…");
    api.post<Preflight>(`/candidates/${candidateId}/wallet-preflight`, { account })
      .then(({ data }) => {
        if (cancelled) return;
        const expectedExecutor = assertPreflightUsesExecutor(data, executorAddress || "");
        setPreflight(data);
        setPreflightAt(Date.now());
        setPreflightExecutorAddress(expectedExecutor);
        setStatus(data.ready
          ? autoExecute
            ? "Fresh mainnet preflight passed. Opening a wallet approval prompt; no trade is sent unless you approve."
            : "Fresh mainnet preflight passed. Review the estimate before sending."
          : data.reason || "Route is not ready.");
      })
      .catch((error) => {
        if (cancelled) return;
        setPreflight(null);
        setPreflightExecutorAddress("");
        setStatus(errMsg(error));
        reportAutoOutcome("blocked", errMsg(error));
      });
    return () => { cancelled = true; };
  }, [candidateId, account, chainId, onMainnet, eligible, pendingHash, alreadyUsed, providerRevision, autoExecute, executorAddress]);

  useEffect(() => {
    if (!autoExecute || autoSendAttempted.current || busy) return;
    if (!eligible) return;
    if (!account || !onMainnet) {
      reportAutoOutcome("blocked", "Connect the owner wallet on Ethereum Mainnet before starting auto-prepare.");
      return;
    }
    if (!activeProvider) {
      reportAutoOutcome("blocked", "The selected wallet provider is no longer connected.");
      return;
    }
    if (!preflight) return;
    if (!preflight.ready) {
      reportAutoOutcome("blocked", preflight.reason || "Current executor preflight did not pass.");
      return;
    }
    if (needsRouteTokenApproval) {
      reportAutoOutcome("blocked", "This route needs a separate token-permission approval. Set it up manually, then start a new run.");
      return;
    }
    if (!preflightFresh) {
      reportAutoOutcome("blocked", "Preflight expired before wallet approval.");
      return;
    }
    if (alreadyUsed || pendingHash) {
      reportAutoOutcome("pending", "This route already has a submitted or pending transaction.");
      return;
    }
    if (document.visibilityState !== "visible") {
      reportAutoOutcome("blocked", "The app must remain visible before opening a wallet approval prompt.");
      return;
    }
    if (!canExecute) return;

    autoSendAttempted.current = true;
    setStatus("Fresh checks passed. Review and approve this transaction in your wallet.");
    void sendTrade();
  }, [
    autoExecute,
    busy,
    eligible,
    account,
    onMainnet,
    activeProvider,
    preflight,
    needsRouteTokenApproval,
    preflightFresh,
    alreadyUsed,
    pendingHash,
    canExecute,
    sendTrade,
    onAutoExecutionResult,
  ]);

  return (
    <section className="mt-5 border border-amber-800/70 bg-amber-950/20 p-3 space-y-3" data-testid="wallet-execution-panel">
      <div>
        <div className="label-eyebrow text-amber-300">
          Route check · {autoExecute ? "automatic preparation · wallet approval required" : "manual wallet approval"}
        </div>
        <p className="text-[11px] text-zinc-400 mt-1">
          {route}: the app checks every token in this route automatically. {autoExecute
            ? "The route is automatically prepared, then the wallet asks you to approve this trade."
            : "Use the button below to refresh preflight; any permission changes and the trade itself still require your wallet approval."}
          Reverts still cost gas; fork proof is not a profit guarantee.
        </p>
        <p className="text-[11px] text-amber-300 mt-1">
          Preflight detects the configured executor’s on-chain interface and simulates this exact route. The multi-leg executor supports 2–6 swaps across its listed V2/V3 adapters; only tokens on this route are considered.
        </p>
        <p className="text-[10px] text-zinc-500 mt-1">
          The scanner fork proof uses its bundled executor; this deployed contract is simulated separately at preflight.
        </p>
        <p className="mono break-all text-[10px] text-zinc-400 mt-1" data-testid="wallet-execution-configured-executor">
          Guardrails executor: {executorAddress || "Not configured"}
        </p>
      </div>
      {!eligible && (
        <p className="mono text-[11px] text-zinc-400" data-testid="wallet-execution-fork-required">
          Review & execute becomes available when the latest route refresh finishes with a landed mainnet-fork pass.
        </p>
      )}
      {historicalProofFallback && (
        <p className="mono text-[11px] text-amber-300" data-testid="wallet-execution-historical-proof">
          Latest fork revalidation was unavailable. The original fork proof is historical only; execution remains blocked unless the configured executor passes an exact current-state simulation and gas estimate.
        </p>
      )}
      {!account && (
        <p className="mono text-[11px] text-zinc-400" data-testid="wallet-execution-connect-instruction">
          Connect once using the Owner Wallet control before running preflight.
        </p>
      )}
      {!onMainnet && account && (
        <p className="mono text-[11px] text-amber-400" data-testid="wallet-execution-network-warning">
          Switch your wallet to Ethereum Mainnet before preflight.
        </p>
      )}
      {alreadyUsed && (
        <p className="mono text-[11px] text-zinc-400" data-testid="wallet-execution-already-used">
          This candidate already has a {previousExecution?.status} transaction. Wait for a fresh fork-validated candidate.
        </p>
      )}
      {preflight?.reason && <p className="mono text-[11px] text-amber-300" data-testid="wallet-execution-reason">{preflight.reason}</p>}
      {preflight?.missing_tokens?.length ? (
        <div className="space-y-2" data-testid="wallet-execution-missing-tokens">
          <p className="mono break-all text-[11px] text-zinc-400">
            Route tokens not allowed yet: {preflight.missing_tokens.join(", ")}
          </p>
          <p className="text-[10px] text-zinc-500">
            Open “Set up route tokens” to review this route’s token list and request owner-wallet permissions. Each trade still requires its own approval.
          </p>
        </div>
      ) : null}
      {preflight?.route_legs?.length ? (
        <div className="space-y-1 border-t border-zinc-800 pt-2" data-testid="wallet-execution-verified-route">
          <div className="label-eyebrow">Verified exact pools and token path</div>
          {preflight.route_legs.map((leg) => (
            <div key={`${leg.leg}:${leg.pool}`} className="mono break-all text-[10px] text-zinc-400">
              {leg.leg}. {leg.dex} · {leg.token_in_symbol} ({leg.token_in}) → {leg.token_out_symbol} ({leg.token_out}) · pool {leg.pool}
              {leg.fee ? ` · fee ${leg.fee}` : ""}
            </div>
          ))}
        </div>
      ) : null}
      {preflight?.ready && !preflight.missing_tokens?.length && (
        <p className="mono text-[11px] text-green-400" data-testid="wallet-execution-route-tokens-ready">
          This route’s tokens are already permitted by the configured executor.
        </p>
      )}
      {preflight?.ready && (
        <div className="space-y-2" data-testid="wallet-execution-estimate">
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 mono text-[11px]">
            <span className="text-zinc-500">Detected executor</span>
            <span>{preflight.executor_profile === "flasharb_multi" ? "Multi-leg · 2–6 swaps" : "Two-leg"}</span>
            <span className="text-zinc-500">Preflight contract</span><span className="break-all">{preflight.transaction?.to || "—"}</span>
            <span className="text-zinc-500">Fork proof block</span><span>{preflight.fork_block ?? "—"}</span>
            <span className="text-zinc-500">Preflight block</span><span>{preflight.current_block ?? "—"}</span>
            <span className="text-zinc-500">Fork proof age</span><span>{preflight.fork_age_blocks ?? "—"} blocks; exact current-state simulation passed</span>
            <span className="text-zinc-500">On-chain gas-cover floor</span><span>{preflight.minimum_profit_eth?.toFixed(6) ?? "—"} ETH</span>
            <span className="text-zinc-500">Buffered gas estimate</span><span>{((preflight.estimated_gas_fee_eth || 0) * 1.25).toFixed(6)} ETH</span>
            <span className="text-zinc-500">Net minimum after buffered gas</span><span className="text-green-400">≥ {preflight.estimated_net_profit_eth?.toFixed(6) ?? "—"} ETH</span>
            <span className="text-zinc-500">Gas price</span><span>{preflight.gas_price_gwei?.toFixed(2) ?? "—"} gwei</span>
          </div>
          <p className="text-[10px] text-zinc-500">
            No fixed ETH minimum per route. The on-chain floor covers estimated buffered gas only; this is not a profit guarantee. {preflight.warning}
          </p>
        </div>
      )}
      {status && <p className="mono break-all text-[11px] text-zinc-300" aria-live="polite" data-testid="wallet-execution-status">{status}</p>}
      {pendingHash && (
        <div className="space-y-2" data-testid="wallet-execution-pending">
          <p className="mono break-all text-[11px] text-zinc-400">
            Pending: <a className="underline" href={`https://etherscan.io/tx/${pendingHash}`} target="_blank" rel="noreferrer" data-testid="wallet-execution-tx-link">{pendingHash}</a>
          </p>
          <Button
            type="button"
            data-testid="wallet-execution-check-pending"
            disabled={busy}
            onClick={checkPending}
            variant="outline"
            className="rounded-none border-zinc-700"
          >
            {busy ? "Checking…" : "Check transaction status"}
          </Button>
        </div>
      )}
      {previousExecution?.tx_hash && (
        <p className="mono break-all text-[11px] text-zinc-400" data-testid="wallet-execution-previous">
          Previous wallet transaction: {previousExecution.status} · {previousExecution.tx_hash}
        </p>
      )}
      <div className="sticky bottom-0 z-20 -mx-3 border-t border-zinc-700 bg-zinc-950/95 p-3 backdrop-blur" data-testid="candidate-opportunity-execute-footer">
        <div className="flex flex-wrap gap-2">
          {account && !onMainnet && (
            <Button
              type="button"
              data-testid="wallet-execution-switch-network"
              disabled={busy}
              onClick={switchNetwork}
              variant="outline"
              className="rounded-none border-amber-700 text-amber-300"
            >
              {busy ? "Switching…" : "Switch to Ethereum Mainnet"}
            </Button>
          )}
          <Button
            type="button"
            data-testid="wallet-execution-setup-route-tokens"
            disabled={busy || Boolean(pendingHash)}
            onClick={openRouteTokensDialog}
            variant="outline"
            className="rounded-none border-amber-700 text-amber-300"
          >
            {busy ? "Working…" : "Set up route tokens"}
          </Button>
          <Button
            type="button"
            data-testid={preflightFresh ? "wallet-execution-send" : "wallet-execution-preflight"}
            disabled={!canExecute}
            onClick={preflightFresh ? sendTrade : prepare}
            variant="outline"
            className="rounded-none border-zinc-700 text-green-300"
          >
            {busy ? "Working…" : preflightFresh ? "Execute trade in wallet" : "Review & execute"}
          </Button>
        </div>
        {!preflightFresh && (
          <p className="mono mt-2 text-[10px] text-zinc-500">
            {autoExecute
              ? "Each route requires its own wallet approval. A rejection, pending transaction, missing token permission, or failed check stops the run."
              : historicalProofFallback
              ? "Review & execute will check the exact route against the configured executor at the current Ethereum state; a failed or unavailable simulation remains blocked."
              : "Review & execute refreshes the route proof and mainnet preflight first. Once they pass, click Execute trade in wallet to open the owner-wallet approval prompt."}
          </p>
        )}
      </div>
      <Dialog
        open={routeTokensDialogOpen}
        onOpenChange={(open) => {
          setRouteTokensDialogOpen(open);
          if (!open) routeTokenValidationRequestKey.current = "";
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto rounded-none border-amber-800/70 bg-zinc-950 text-zinc-100 sm:max-w-xl" data-testid="route-token-setup-dialog">
          <DialogHeader>
            <DialogTitle className="font-display text-left">Set up route tokens</DialogTitle>
            <DialogDescription className="text-left text-zinc-400">
              Review the exact tokens in this candidate route. Permission checks do not depend on a fresh fork proof; a fresh proof is still required before a trade. Any permission change is an on-chain owner-wallet transaction and may cost gas.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="border border-zinc-800 p-3">
              <div className="label-eyebrow mb-2">Candidate route</div>
              <div className="mono break-all text-[11px] text-zinc-200">{route}</div>
            </div>
            {!eligible && (
              <p className="mono text-[11px] text-zinc-400" role="status" data-testid="route-token-setup-fork-independent">
                Permission checks are independent of fork freshness. A fresh landed fork proof is still required before executing a trade.
              </p>
            )}
            {!account && (
              <p className="mono text-[11px] text-zinc-400" data-testid="route-token-setup-connect-required">
                Connect the executor owner wallet to read or change route-token permissions.
              </p>
            )}
            {account && !onMainnet && (
              <p className="mono text-[11px] text-amber-300" data-testid="route-token-setup-network-required">
                Switch the connected wallet to Ethereum Mainnet before preparing permissions.
              </p>
            )}
            {routeTokenStatus && (
              <p className="mono break-all text-[11px] text-zinc-300" role="status" data-testid="route-token-setup-status">
                {routeTokenStatus}
              </p>
            )}
            {routeTokenValidation && (
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 border border-zinc-800 p-3 mono text-[10px]" data-testid="route-token-setup-validation">
                <span className="text-zinc-500">Executor</span>
                <span className="break-all">{routeTokenValidation.executor}</span>
                <span className="text-zinc-500">Ethereum block</span>
                <span>{routeTokenValidation.block}</span>
                <span className="text-zinc-500">Owner wallet</span>
                <span>{routeTokenValidation.owner_matches ? "Connected wallet is owner" : routeTokenValidation.owner ? "Connected wallet is not owner" : "Not identified"}</span>
                <span className="text-zinc-500">Executor paused</span>
                <span>{routeTokenValidation.paused ? "Yes" : "No"}</span>
              </div>
            )}
            {routeTokenValidation?.tokens?.length ? (
              <div className="border border-zinc-800" data-testid="route-token-setup-list">
                <div className="label-eyebrow border-b border-zinc-800 px-3 py-2">Route token permissions</div>
                {routeTokenValidation.tokens.map((token) => (
                  <div key={token.address.toLowerCase()} className="flex flex-col gap-1 border-b border-zinc-900 px-3 py-2 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <div className="mono text-[11px] text-zinc-100">{token.symbol}</div>
                      <div className="mono break-all text-[10px] text-zinc-500">{token.address}</div>
                    </div>
                    <span className={`mono text-[10px] ${token.status === "allowed" ? "text-green-400" : token.status === "not_allowed" ? "text-amber-300" : "text-red-300"}`}>
                      {token.status === "allowed"
                        ? "Allowed"
                        : token.status === "not_allowed"
                          ? "Permission needed"
                          : token.status.replaceAll("_", " ")}
                    </span>
                  </div>
                ))}
              </div>
            ) : routeTokenValidation
              && routeTokenValidation.tokens.length > 0
              && routeTokenValidation.tokens.every((token) => token.status === "allowed") ? (
              <p className="mono border border-green-900/70 p-3 text-[11px] text-green-400" data-testid="route-token-setup-all-allowed">
                All tokens in this route are already allowed by the configured executor.
              </p>
            ) : null}
            {routeTokenValidation?.tokens.some((token) => token.status === "not_a_contract" || token.status === "unreadable") && (
              <p className="mono text-[11px] text-amber-300" data-testid="route-token-setup-block-reason">
                One or more route-token statuses could not be safely confirmed; no permission request will be sent for those tokens.
              </p>
            )}
            {routeTokenTransactions.length > 0 && (
              <p className="mono text-[10px] text-zinc-500" data-testid="route-token-setup-transaction-count">
                {routeTokenTransactions.length} permission transaction{routeTokenTransactions.length === 1 ? "" : "s"} will be presented one at a time in your wallet.
              </p>
            )}
            {routeTokensNeedingPermission.length > routeTokenTransactions.length && (
              <p className="mono text-[11px] text-amber-300">
                A safe permission request is unavailable for at least one token. Refresh status or check the executor configuration.
              </p>
            )}
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              type="button"
              variant="outline"
              disabled={routeTokenChecking || busy || Boolean(pendingHash)}
              onClick={refreshRouteTokens}
              data-testid="route-token-setup-refresh"
              className="rounded-none border-zinc-700"
            >
              {routeTokenChecking ? "Checking…" : "Refresh token status"}
            </Button>
            {routeTokensNeedingPermission.length > 0 && (
              <Button
                type="button"
                disabled={!canApproveRouteTokens || routeTokenChecking || busy || Boolean(pendingHash)}
                onClick={() => void sendAllowlist()}
                data-testid="route-token-setup-approve"
                className="rounded-none bg-amber-400 text-zinc-950 hover:bg-amber-300"
              >
                {busy ? "Waiting…" : "Approve route tokens in wallet"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
};
