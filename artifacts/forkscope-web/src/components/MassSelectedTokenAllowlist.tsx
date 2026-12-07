import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, errMsg } from "../lib/api";
import { short } from "../lib/format";
import { sendWalletTransaction } from "../lib/evmWallet";
import { useBrowserWallet } from "./BrowserWallet";
import { Button } from "./ui/button";

type TokenOption = {
  address: string;
  symbol: string;
  candidate_id?: string;
  route?: string;
};

type AllowTransaction = {
  from: string;
  to: string;
  data: string;
  value: string;
  chain_id: number;
  tokens: string[];
};

type SelectedTokenStatus = {
  address: string;
  symbol: string;
  has_code: boolean;
  allowed: boolean | null;
  status: "allowed" | "not_allowed" | "not_a_contract" | "unreadable";
  allow_simulated?: boolean;
  allow_simulation_error?: string | null;
};

type SelectedTokenPreview = {
  chain_id: number;
  block: number;
  checked_at: number;
  executor: string;
  owner: string | null;
  account: string | null;
  owner_matches: boolean;
  paused: boolean;
  profile: string;
  tokens: SelectedTokenStatus[];
  already_allowed_count: number;
  excluded_count: number;
  missing_count: number;
  batch_transaction: AllowTransaction | null;
  fallback_transactions: AllowTransaction[];
  batch_mode: "none" | "batch" | "sequential";
  batch_notice: string | null;
  batch_error: string | null;
};

const isMainnet = (chainId: string) => {
  try {
    return BigInt(chainId) === 1n;
  } catch {
    return false;
  }
};

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const MassSelectedTokenAllowlist = ({
  executorAddress,
  tokens,
}: {
  executorAddress?: string;
  tokens: TokenOption[];
}) => {
  const wallet = useBrowserWallet();
  const [search, setSearch] = useState("");
  const [selectedAddresses, setSelectedAddresses] = useState<string[]>([]);
  const [preview, setPreview] = useState<SelectedTokenPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const deferredSearch = useDeferredValue(search.trim().toLowerCase());

  const tokenByAddress = useMemo(
    () => new Map(tokens.map((token) => [token.address.toLowerCase(), token])),
    [tokens],
  );
  const selectedTokens = selectedAddresses
    .map((address) => tokenByAddress.get(address.toLowerCase()))
    .filter((token): token is TokenOption => Boolean(token));
  const filteredTokens = useMemo(() => {
    const results = tokens.filter((token) => !deferredSearch
      || token.symbol.toLowerCase().includes(deferredSearch)
      || token.address.toLowerCase().includes(deferredSearch)
      || token.route?.toLowerCase().includes(deferredSearch));
    return results.slice(0, 150);
  }, [deferredSearch, tokens]);
  const transaction = preview?.batch_transaction || preview?.fallback_transactions[0] || null;
  const pendingCount = preview?.batch_mode === "sequential"
    ? preview.fallback_transactions.length
    : preview?.batch_transaction?.tokens.length || 0;
  const previewMatchesSelection = Boolean(
    preview
      && preview.tokens.length === selectedAddresses.length
      && preview.tokens.every((token) => selectedAddresses.some((address) => address.toLowerCase() === token.address.toLowerCase())),
  );
  const canApprove = Boolean(
    transaction
      && previewMatchesSelection
      && preview?.chain_id === 1
      && preview.owner_matches
      && !preview.paused
      && preview.executor.toLowerCase() === executorAddress?.toLowerCase()
      && preview.account?.toLowerCase() === wallet.address?.toLowerCase()
      && preview.owner?.toLowerCase() === wallet.address?.toLowerCase()
      && transaction.from.toLowerCase() === wallet.address?.toLowerCase()
      && transaction.to.toLowerCase() === preview.executor.toLowerCase()
      && transaction.chain_id === 1
      && wallet.provider
      && wallet.address
      && isMainnet(wallet.chainId)
      && Date.now() / 1000 - preview.checked_at <= 60,
  );

  useEffect(() => {
    sequence.current += 1;
    setPreview(null);
    setError("");
  }, [wallet.address, wallet.chainId, executorAddress]);

  const toggleToken = (token: TokenOption) => {
    sequence.current += 1;
    setPreview(null);
    setError("");
    const key = token.address.toLowerCase();
    const alreadySelected = selectedAddresses.some((address) => address.toLowerCase() === key);
    if (alreadySelected) {
      setSelectedAddresses((current) => current.filter((address) => address.toLowerCase() !== key));
    } else if (selectedAddresses.length >= 100) {
      setError("Select no more than 100 tokens per owner-wallet approval.");
    } else {
      setSelectedAddresses((current) => [...current, token.address]);
    }
  };

  const validateSelected = async () => {
    if (!executorAddress) {
      setError("Set the executor contract in Guardrails before validating selected tokens.");
      return null;
    }
    if (!selectedAddresses.length) {
      setError("Select at least one token to validate.");
      return null;
    }
    if (!wallet.address || !isMainnet(wallet.chainId)) {
      setError("Connect the executor owner wallet on Ethereum Mainnet before validating.");
      return null;
    }

    const requestId = ++sequence.current;
    const requestedAddresses = [...selectedAddresses];
    const requestedAccount = wallet.address;
    setChecking(true);
    setError("");
    setPreview(null);
    try {
      const { data } = await api.post<SelectedTokenPreview>("/executor/token-allowlist/prepare-selected", {
        account: requestedAccount,
        tokens: requestedAddresses,
      });
      if (requestId !== sequence.current) return null;
      if (wallet.address?.toLowerCase() !== requestedAccount.toLowerCase()
        || data.account?.toLowerCase() !== requestedAccount.toLowerCase()) {
        throw new Error("The connected wallet changed during validation. Recheck the selected tokens.");
      }
      if (data.executor.toLowerCase() !== executorAddress.toLowerCase()) {
        throw new Error("The configured executor changed. Recheck the selected tokens.");
      }
      if (data.tokens.length !== requestedAddresses.length) {
        throw new Error("The server did not return validation for every selected token.");
      }
      setPreview(data);
      if (data.batch_error) toast.error(data.batch_error);
      else if (data.missing_count === 0) toast.success("All selected tokens are already allowed.");
      else if (data.batch_mode === "batch") toast.success("Selected-token batch simulation passed.");
      else if (data.batch_mode === "sequential") toast.success("Individual permission simulations are ready.");
      else toast.error("No selected token permission is ready for approval.");
      return data;
    } catch (cause) {
      if (requestId !== sequence.current) return null;
      const message = errMsg(cause);
      setError(message);
      toast.error(message);
      return null;
    } finally {
      if (requestId === sequence.current) setChecking(false);
    }
  };

  const approveSelected = async () => {
    if (!canApprove || !transaction || !preview || !wallet.provider || !wallet.address) return;
    if (Date.now() / 1000 - preview.checked_at > 60) {
      setError("This selected-token simulation expired. Validate the selection again.");
      setPreview(null);
      return;
    }

    setSending(true);
    setError("");
    try {
      const hash = await sendWalletTransaction(wallet.provider, {
        from: transaction.from,
        to: transaction.to,
        data: transaction.data,
        value: transaction.value,
      });
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error("Wallet did not return a valid allowlist transaction hash.");
      }
      setError(`Waiting for mainnet confirmation: ${hash}`);
      let receipt: { status?: string } | null = null;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        receipt = await wallet.provider.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        }) as { status?: string } | null;
        if (receipt) break;
        await wait(2000);
      }
      if (!receipt) {
        setError(`Allowlist transaction is still pending: ${hash}`);
        return;
      }
      if (receipt.status?.toLowerCase() !== "0x1") {
        throw new Error(`Selected-token allowlist transaction reverted; gas was charged: ${hash}`);
      }
      toast.success(
        preview.batch_mode === "batch"
          ? `${pendingCount} selected token(s) allowed on-chain.`
          : "One selected token allowed on-chain. Validate again for the next token.",
      );
      setError("");
      setPreview(null);
      await validateSelected();
    } catch (cause) {
      const message = errMsg(cause);
      setError(message);
      toast.error(message);
    } finally {
      setSending(false);
    }
  };

  const blockReason = !preview
    ? ""
    : preview.batch_error
      ? preview.batch_error
      : preview.paused
        ? "The executor is paused; no permission transaction is available."
        : !wallet.provider || !wallet.address
          ? "Connect the executor owner wallet to approve selected tokens."
          : !isMainnet(wallet.chainId)
            ? "Switch the connected wallet to Ethereum Mainnet."
            : !preview.owner_matches
              ? "The connected wallet is not the configured executor owner."
              : pendingCount === 0
                ? "No new permissions are needed for the selected tokens."
                : !transaction
                  ? "No simulated permission transaction is available."
                  : "";

  return (
    <section className="border border-zinc-800 p-3 space-y-3" data-testid="mass-token-allowlist">
      <div>
        <div className="label-eyebrow">Mass token allowlist · selected tokens</div>
        <p className="mt-1 text-[11px] text-zinc-500">
          Select up to 100 route or registered tokens. The app simulates the combined permission call first and falls back to individually simulated owner approvals when needed. Allowlisting does not guarantee a trade: every route still needs its own current executor preflight.
        </p>
      </div>

      <label className="block">
        <span className="sr-only">Search tokens to select for mass allowlisting</span>
        <input
          type="search"
          data-testid="mass-token-search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search route tokens or registered tokens"
          className="h-9 w-full border border-zinc-700 bg-zinc-950 px-3 mono text-xs outline-none placeholder:text-zinc-500 focus:border-[#00E599]"
          autoComplete="off"
          spellCheck={false}
        />
      </label>

      <div className="flex flex-wrap gap-2">
        <span className="mono self-center text-[10px] text-zinc-400" data-testid="mass-token-count">
          {selectedAddresses.length}/100 selected
        </span>
        <Button
          type="button"
          data-testid="mass-token-clear"
          disabled={!selectedAddresses.length || checking || sending}
          onClick={() => {
            sequence.current += 1;
            setSelectedAddresses([]);
            setPreview(null);
            setError("");
          }}
          variant="outline"
          className="h-8 rounded-none border-zinc-700"
        >
          Clear selection
        </Button>
      </div>

      <div className="max-h-56 overflow-auto border border-zinc-800" data-testid="mass-token-options">
        {filteredTokens.length === 0 ? (
          <p className="p-3 mono text-[10px] text-zinc-500" data-testid="mass-token-empty">
            No tokens match this search.
          </p>
        ) : filteredTokens.map((token) => {
          const key = token.address.toLowerCase();
          const checked = selectedAddresses.some((address) => address.toLowerCase() === key);
          return (
            <label
              key={key}
              data-testid={`mass-token-row-${key}`}
              className="flex cursor-pointer items-center gap-2 border-b border-zinc-900 px-2 py-2 hover:bg-zinc-900"
            >
              <input
                type="checkbox"
                data-testid={`mass-token-checkbox-${key}`}
                checked={checked}
                disabled={checking || sending || (!checked && selectedAddresses.length >= 100)}
                onChange={() => toggleToken(token)}
                className="accent-[#00E599]"
              />
              <span className="min-w-0 flex-1 truncate mono text-[10px]">
                {token.symbol} · {short(token.address)}
                {token.candidate_id && token.route && (
                  <span className="ml-2 text-zinc-500">route {token.route}</span>
                )}
              </span>
              {checked && <span className="mono text-[9px] text-[#00E599]">selected</span>}
            </label>
          );
        })}
        {tokens.length > filteredTokens.length && (
          <p className="p-2 mono text-[9px] text-zinc-500" data-testid="mass-token-result-cap">
            Showing 150 matches. Search by symbol or address to narrow the list.
          </p>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          data-testid="mass-token-validate"
          disabled={!selectedAddresses.length || checking || sending || !executorAddress}
          onClick={() => void validateSelected()}
          variant="outline"
          className="rounded-none border-zinc-700"
        >
          {checking ? "Simulating selected tokens…" : "Validate selected"}
        </Button>
        <Button
          type="button"
          data-testid="mass-token-allow"
          disabled={!canApprove || checking || sending}
          onClick={() => void approveSelected()}
          className="rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa] disabled:opacity-50"
        >
          {sending
            ? "Waiting for wallet…"
            : preview?.batch_mode === "sequential"
              ? `Allow next selected token (${pendingCount} ready)`
              : `Allow ${pendingCount} selected token(s)`}
        </Button>
      </div>

      {preview && (
        <div className="space-y-2" data-testid="mass-token-preview">
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 mono text-[10px]">
            <span className="text-zinc-500">Executor owner</span>
            <span>{preview.owner ? short(preview.owner) : "unreadable"}</span>
            <span className="text-zinc-500">Wallet</span>
            <span>{wallet.address ? short(wallet.address) : "not connected"}</span>
            <span className="text-zinc-500">Checked at block</span>
            <span>{preview.block}</span>
            <span className="text-zinc-500">Already allowed</span>
            <span>{preview.already_allowed_count}</span>
            <span className="text-zinc-500">Needs permission</span>
            <span>{preview.missing_count}</span>
            <span className="text-zinc-500">Skipped / unreadable</span>
            <span>{preview.excluded_count}</span>
          </div>
          {preview.batch_notice && (
            <p className="mono text-[10px] text-amber-300" data-testid="mass-token-notice" role="status">
              {preview.batch_notice}
            </p>
          )}
          <div className="max-h-36 overflow-auto border border-zinc-800">
            {preview.tokens.map((token) => (
              <div
                key={token.address.toLowerCase()}
                data-testid={`mass-token-status-${token.address.toLowerCase()}`}
                className="flex flex-wrap justify-between gap-2 border-b border-zinc-900 px-2 py-1 mono text-[10px]"
              >
                <span>{token.symbol} · {short(token.address)}</span>
                <span className={
                  token.status === "allowed" ? "text-green-400"
                    : token.status === "not_allowed" && token.allow_simulated !== false ? "text-amber-300"
                      : "text-red-300"
                }>
                  {token.allow_simulated === false
                    ? `permission failed: ${token.allow_simulation_error || "simulation reverted"}`
                    : token.status.replaceAll("_", " ")}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {!canApprove && blockReason && preview && (
        <p className="mono text-[10px] text-amber-300" data-testid="mass-token-block-reason" role="status">
          {blockReason}
        </p>
      )}
      {selectedAddresses.length > selectedTokens.length && (
        <p className="mono text-[10px] text-amber-300" role="status">
          Some selected tokens are no longer in the loaded list. Clear selection and refresh Guardrails.
        </p>
      )}
      {error && <p className="mono break-all text-[10px] text-amber-300" role="status" aria-live="polite">{error}</p>}
      {!wallet.address && <p className="mono text-[10px] text-zinc-500">Connect the executor owner wallet to approve this selection.</p>}
    </section>
  );
};
