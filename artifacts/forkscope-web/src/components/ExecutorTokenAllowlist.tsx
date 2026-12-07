import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, errMsg } from "../lib/api";
import { short } from "../lib/format";
import { sendWalletTransaction, walletErrorMessage } from "../lib/evmWallet";
import { MassSelectedTokenAllowlist } from "./MassSelectedTokenAllowlist";
import { useBrowserWallet } from "./BrowserWallet";
import { Button } from "./ui/button";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

type TokenOption = {
  symbol: string;
  address: string;
  decimals: number;
  candidate_id?: string;
  route?: string;
  fork_block?: number;
  fork_age_blocks?: number | null;
  proof_source?: "original_scanner";
};
type CandidateTokenResponse = {
  current_block: number;
  candidates_scanned: number;
  candidate_limit_reached: boolean;
  scanner_passed_candidates: number;
  tokens: TokenOption[];
  default_token: string | null;
};
type TokenStatus = {
  address: string;
  symbol: string;
  has_code: boolean;
  allowed: boolean | null;
  status: "allowed" | "not_allowed" | "not_a_contract" | "unreadable";
  allow_transaction?: { from: string; to: string; data: string; value: string; chain_id: number } | null;
};
type Validation = {
  chain_id: number;
  block: number;
  checked_at: number;
  executor: string;
  owner: string | null;
  owner_matches: boolean;
  paused: boolean;
  profile: "atomic_two_leg" | "flasharb_multi";
  supported_dexes: { name: string; kind: string; factory: string | null }[];
  tokens: TokenStatus[];
};

const mainnet = (chainId: string) => {
  try {
    return BigInt(chainId) === 1n;
  } catch {
    return false;
  }
};
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const ExecutorTokenAllowlist = ({ executorAddress }: { executorAddress?: string }) => {
  const wallet = useBrowserWallet();
  const [candidateTokens, setCandidateTokens] = useState<TokenOption[]>([]);
  const [registeredTokens, setRegisteredTokens] = useState<TokenOption[]>([]);
  const [selected, setSelected] = useState("");
  const [tokenSearch, setTokenSearch] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [loadingTokens, setLoadingTokens] = useState(true);
  const [loadingRegistry, setLoadingRegistry] = useState(false);
  const [tokenRefreshRevision, setTokenRefreshRevision] = useState(0);
  const [candidateTokenError, setCandidateTokenError] = useState("");
  const [checking, setChecking] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const [validation, setValidation] = useState<Validation | null>(null);
  const [error, setError] = useState("");
  const deferredTokenSearch = useDeferredValue(tokenSearch);
  const registryLoaded = useRef(false);
  const tokenSearchInput = useRef<HTMLInputElement>(null);
  const selectionTouched = useRef(false);
  const advanceAfterAllowed = useRef(false);
  const autoAdvanceVisited = useRef(new Set<string>());

  const loadCandidateTokens = useCallback(async (chooseDefault: boolean) => {
    setLoadingTokens(true);
    setCandidateTokenError("");
    try {
      const { data } = await api.get<CandidateTokenResponse>("/executor/token-allowlist/candidate-tokens");
      setCandidateTokens(data.tokens || []);
      if (chooseDefault && !selectionTouched.current) {
        setValidation(null);
        setTokenRefreshRevision((revision) => revision + 1);
        autoAdvanceVisited.current.clear();
        if (data.default_token) {
          advanceAfterAllowed.current = true;
          setSelected(data.default_token);
        } else {
          advanceAfterAllowed.current = false;
          setSelected("");
        }
      }
      if (!data.tokens?.length) {
        setCandidateTokenError("No saved scanner-passed route tokens were found. Registered tokens remain searchable, but this does not mark any route executable.");
      }
      return data;
    } catch (cause) {
      const message = errMsg(cause);
      setCandidateTokenError(message);
      return null;
    } finally {
      setLoadingTokens(false);
    }
  }, []);

  const loadRegisteredTokens = useCallback(async () => {
    if (registryLoaded.current) return;
    registryLoaded.current = true;
    setLoadingRegistry(true);
    try {
      const { data } = await api.get<{ tokens: TokenOption[] }>("/tokens");
      setRegisteredTokens(data.tokens || []);
    } catch (cause) {
      registryLoaded.current = false;
      setCandidateTokenError((current) => current || errMsg(cause));
    } finally {
      setLoadingRegistry(false);
    }
  }, []);

  useEffect(() => {
    void loadCandidateTokens(true);
    void loadRegisteredTokens();
  }, [loadCandidateTokens, loadRegisteredTokens]);

  const tokens = useMemo(() => {
    const merged = new Map<string, TokenOption>();
    candidateTokens.forEach((token) => merged.set(token.address.toLowerCase(), token));
    registeredTokens.forEach((token) => {
      const key = token.address.toLowerCase();
      if (!merged.has(key)) merged.set(key, token);
    });
    return [...merged.values()];
  }, [candidateTokens, registeredTokens]);

  useEffect(() => {
    const token = validation?.tokens[0];
    if (!advanceAfterAllowed.current || token?.status !== "allowed" || !selected) return;
    const currentKey = selected.toLowerCase();
    autoAdvanceVisited.current.add(currentKey);
    const selectedIndex = candidateTokens.findIndex((item) => item.address.toLowerCase() === currentKey);
    const upcoming = selectedIndex >= 0 ? candidateTokens.slice(selectedIndex + 1) : candidateTokens;
    const next = upcoming.find((item) => !autoAdvanceVisited.current.has(item.address.toLowerCase()));
    if (!next) {
      advanceAfterAllowed.current = false;
      return;
    }
    advanceAfterAllowed.current = true;
    setValidation(null);
    setSelected(next.address);
  }, [candidateTokens, selected, validation]);

  const validate = useCallback(async (showResult = false) => {
    if (!executorAddress) {
      setValidation(null);
      setError("Set the executor contract in Guardrails before validating tokens.");
      return null;
    }
    if (!selected) {
      setValidation(null);
      setError("Select a token from the dropdown.");
      return null;
    }
    setChecking(true);
    setError("");
    try {
      const { data } = await api.post<Validation>("/executor/token-allowlist/validate", {
        tokens: [selected],
        account: wallet.address || null,
      });
      setValidation(data);
      const token = data.tokens[0];
      if (showResult && token) {
        toast.success(
          token.status === "allowed"
            ? `${token.symbol} is already allowed on the executor`
            : token.status === "not_allowed"
              ? `${token.symbol} validated; review the Allow action below`
              : `${token.symbol} check completed: ${token.status.replaceAll("_", " ")}`,
        );
      }
      return data;
    } catch (cause) {
      setValidation(null);
      const message = errMsg(cause);
      setError(message);
      if (showResult) toast.error(message);
      return null;
    } finally {
      setChecking(false);
    }
  }, [executorAddress, selected, wallet.address]);

  useEffect(() => {
    if (!selected || !executorAddress) return;
    void validate();
  }, [selected, executorAddress, wallet.address, wallet.chainId, tokenRefreshRevision, validate]);

  const selectedToken = validation?.tokens[0];
  const transaction = selectedToken?.allow_transaction;
  const query = deferredTokenSearch.trim().toLowerCase();
  const filteredTokens = tokens.filter((token) => {
    return !query
      || token.symbol.toLowerCase().includes(query)
      || token.address.toLowerCase().includes(query)
      || token.route?.toLowerCase().includes(query);
  });
  const filteredCandidateTokens = filteredTokens.filter((token) => Boolean(token.candidate_id));
  const candidateAddresses = new Set(candidateTokens.map((token) => token.address.toLowerCase()));
  const filteredRegisteredTokens = filteredTokens.filter((token) => !candidateAddresses.has(token.address.toLowerCase()));
  const visibleCandidateTokens = filteredCandidateTokens.slice(0, 100);
  const visibleRegisteredTokens = filteredRegisteredTokens.slice(0, 100);
  const selectedOption = tokens.find((token) => token.address.toLowerCase() === selected.toLowerCase());
  const selectToken = (token: TokenOption) => {
    selectionTouched.current = true;
    advanceAfterAllowed.current = false;
    setSelected(token.address);
    setValidation(null);
    setTokenSearch("");
    setDropdownOpen(false);
  };
  const canAllow = Boolean(
    transaction
    && validation?.owner_matches
    && !validation.paused
    && mainnet(wallet.chainId)
    && wallet.provider
    && selectedToken?.status === "not_allowed",
  );
  const allowBlockReason = !selectedToken
    ? ""
    : selectedToken.status === "allowed"
      ? "This token is already allowed; no permission transaction is needed."
      : selectedToken.status === "not_a_contract"
        ? "This address has no token contract code on Ethereum Mainnet."
        : selectedToken.status === "unreadable"
          ? "The executor’s on-chain allowlist status could not be read."
          : !wallet.provider || !wallet.address
            ? "Connect the executor owner wallet to enable the Allow button."
            : !mainnet(wallet.chainId)
              ? "Switch the connected wallet to Ethereum Mainnet."
              : !validation?.owner_matches
                ? "The connected wallet is not the executor owner."
                : validation.paused
                  ? "The executor is paused; unpause it before allowing tokens."
                  : !transaction
                    ? "No safe allow transaction is available for this executor."
                    : "";

  const allowSelected = async () => {
    if (!canAllow || !transaction || !wallet.provider) return;
    if (Date.now() / 1000 - validation!.checked_at > 60) {
      setError("Token check expired. Recheck the selected token before approving.");
      setValidation(null);
      return;
    }
    if (!mainnet(wallet.chainId) || wallet.address.toLowerCase() !== transaction.from.toLowerCase()) {
      setError("Connect the executor owner wallet on Ethereum Mainnet, then recheck this token.");
      return;
    }
    setAllowing(true);
    setError("");
    try {
      // Make the wallet request directly from this click. The server only
      // prepared unsigned calldata; it never signs or broadcasts this action.
      const hash = await sendWalletTransaction(wallet.provider, {
        from: transaction.from,
        to: transaction.to,
        data: transaction.data,
        value: transaction.value,
      });
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error("Wallet did not return a valid transaction hash.");
      }
      toast.success("Allowlist transaction approved by wallet");
      setError(`Waiting for mainnet confirmation: ${hash}`);
      for (let attempt = 0; attempt < 45; attempt += 1) {
        const receipt = await wallet.provider.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        }) as { status?: string } | null;
        if (receipt) {
          if (receipt.status?.toLowerCase() !== "0x1") {
            throw new Error(`Allowlist transaction reverted; gas was charged: ${hash}`);
          }
          toast.success("Token allowed on the configured executor");
          setError("Token allowed. Moving to the next live route token…");
          await loadCandidateTokens(false);
          advanceAfterAllowed.current = true;
          await validate();
          return;
        }
        await wait(2000);
      }
      setError(`Transaction is still pending: ${hash}`);
    } catch (cause) {
      const message = errMsg(cause) || walletErrorMessage(cause);
      setError(message);
      toast.error(message);
    } finally {
      setAllowing(false);
    }
  };

  return (
    <section className="border border-zinc-800 p-4 space-y-3" data-testid="executor-token-allowlist">
      <div>
        <div className="label-eyebrow">Token allowlist · validate and allow</div>
        <p className="mt-1 text-[11px] text-zinc-500">
          The dropdown prioritizes unique route tokens from the original scanner fork proofs, even when those opportunities are now old.
          This only prepares token permissions; every trade still requires a current fork and contract simulation plus your wallet approval.
        </p>
      </div>

      <div className="space-y-2">
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
          <Popover
            open={dropdownOpen}
            onOpenChange={(open) => {
              setDropdownOpen(open);
              if (open) {
                setTokenSearch("");
                void loadRegisteredTokens();
              }
            }}
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                role="combobox"
                aria-expanded={dropdownOpen}
                data-testid="allowlist-token-select"
                disabled={allowing}
                variant="outline"
                className="h-auto min-h-10 w-full justify-between rounded-none border-zinc-700 bg-zinc-950 py-2 mono text-xs"
              >
                <span className="truncate text-left">
                  {loadingTokens
                    ? "Route tokens loading · open to search"
                    : selectedOption
                      ? (
                        <>
                          <span className="block">{selectedOption.symbol} · {short(selectedOption.address)}</span>
                          {selectedOption.candidate_id && (
                            <span className="block truncate text-[10px] text-zinc-500">
                              Scanner route · {selectedOption.route}
                            </span>
                          )}
                        </>
                      )
                      : "Choose a token"}
                </span>
                <ChevronsUpDown className="ml-2 h-3.5 w-3.5 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="w-[var(--radix-popover-trigger-width)] min-w-[320px] border-zinc-700 bg-zinc-950 p-0"
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                window.requestAnimationFrame(() => tokenSearchInput.current?.focus());
              }}
            >
              <div className="bg-zinc-950 text-zinc-100">
                <label className="flex items-center border-b border-zinc-800 px-3" htmlFor="allowlist-token-search">
                  <Search className="mr-2 h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
                  <input
                    ref={tokenSearchInput}
                    id="allowlist-token-search"
                    type="search"
                  data-testid="allowlist-token-search"
                  value={tokenSearch}
                    onChange={(event) => setTokenSearch(event.target.value)}
                    placeholder="Search symbol, address, or route"
                    className="h-10 w-full bg-transparent py-2 mono text-xs outline-none placeholder:text-zinc-500"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Search tokens in allowlist dropdown"
                  />
                </label>
                <div className="max-h-72 overflow-y-auto p-1" role="listbox" aria-label="Available tokens">
                  {filteredCandidateTokens.length === 0 && filteredRegisteredTokens.length === 0 && (
                    <p className="py-6 text-center text-sm text-zinc-500" data-testid="allowlist-token-search-empty">
                      No matching scanner-passed or registered tokens.
                    </p>
                  )}
                  {filteredCandidateTokens.length > 0 && (
                    <div role="group" aria-label="Original scanner-passed routes">
                      <div className="px-2 py-1.5 text-xs font-medium text-zinc-500">Original scanner-passed routes</div>
                      {visibleCandidateTokens.map((token) => (
                        <button
                          type="button"
                          key={`live-${token.address}`}
                          role="option"
                          aria-selected={selected.toLowerCase() === token.address.toLowerCase()}
                          data-testid={`allowlist-candidate-token-${token.address.toLowerCase()}`}
                          onClick={() => selectToken(token)}
                          className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left mono text-xs hover:bg-zinc-800 focus-visible:bg-zinc-800 focus-visible:outline-none"
                        >
                          <Check className={`h-3.5 w-3.5 ${selected.toLowerCase() === token.address.toLowerCase() ? "opacity-100" : "opacity-0"}`} />
                          <span className="min-w-0 flex-1">
                            <span className="block">{token.symbol} · {short(token.address)}</span>
                            <span className="block truncate text-[10px] text-zinc-500">
                              {token.route} · original fork block {token.fork_block}
                              {token.fork_age_blocks != null ? ` · ${token.fork_age_blocks} blocks old` : ""}
                            </span>
                          </span>
                        </button>
                      ))}
                      {filteredCandidateTokens.length > visibleCandidateTokens.length && (
                        <div className="px-3 py-2 mono text-[10px] text-zinc-500">
                          Showing 100 matches; refine the search to narrow the list.
                        </div>
                      )}
                    </div>
                  )}
                  {filteredRegisteredTokens.length > 0 && (
                    <div role="group" aria-label="Other registered tokens">
                      <div className="px-2 py-1.5 text-xs font-medium text-zinc-500">
                        {loadingRegistry ? "Other registered tokens · loading…" : "Other registered tokens"}
                      </div>
                      {visibleRegisteredTokens.map((token) => (
                        <button
                          type="button"
                          key={`registered-${token.address}`}
                          role="option"
                          aria-selected={selected.toLowerCase() === token.address.toLowerCase()}
                          data-testid={`allowlist-registered-token-${token.address.toLowerCase()}`}
                          onClick={() => selectToken(token)}
                          className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left mono text-xs hover:bg-zinc-800 focus-visible:bg-zinc-800 focus-visible:outline-none"
                        >
                          <Check className={`h-3.5 w-3.5 ${selected.toLowerCase() === token.address.toLowerCase() ? "opacity-100" : "opacity-0"}`} />
                          {token.symbol} · {short(token.address)}
                        </button>
                      ))}
                      {filteredRegisteredTokens.length > visibleRegisteredTokens.length && (
                        <div className="px-3 py-2 mono text-[10px] text-zinc-500">
                          Showing 100 matches; type more to narrow the list.
                        </div>
                      )}
                    </div>
                  )}
                  {loadingRegistry && (
                    <div className="px-3 py-2 mono text-[10px] text-zinc-500" role="status">
                      Loading remaining registered tokens…
                    </div>
                  )}
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            data-testid="allowlist-validate-button"
            disabled={!selected || checking || !executorAddress}
            onClick={() => void validate(true)}
            variant="outline"
            className="rounded-none border-zinc-700"
          >
            {checking ? "Checking…" : "Validate token"}
          </Button>
          <Button
            type="button"
            data-testid="allowlist-refresh-live-tokens"
            disabled={loadingTokens || allowing}
            onClick={() => {
              selectionTouched.current = false;
              void loadCandidateTokens(true);
            }}
            variant="outline"
            className="rounded-none border-zinc-700"
          >
            {loadingTokens ? "Refreshing…" : "Refresh live list"}
          </Button>
        </div>
        {candidateTokenError && (
          <p className="mono text-[10px] text-zinc-400" role="status" data-testid="allowlist-candidate-token-status">
            {candidateTokenError}
          </p>
        )}
      </div>

      {validation && selectedToken && (
        <div className="space-y-3" data-testid="allowlist-validation-result">
          <div className="grid gap-1 mono text-[11px] sm:grid-cols-2">
            <span className="text-zinc-500">Executor</span><span className="break-all">{short(validation.executor)}</span>
            <span className="text-zinc-500">Network / block</span><span>Ethereum Mainnet · {validation.block}</span>
            <span className="text-zinc-500">Executor profile</span>
            <span>{validation.profile === "flasharb_multi" ? "Multi-DEX · 2–6 legs" : "Uniswap V3 → V2 · two legs"}</span>
            <span className="text-zinc-500">Selected token</span><span>{selectedToken.symbol} · {short(selectedToken.address)}</span>
            <span className="text-zinc-500">Token contract code</span><span>{selectedToken.has_code ? "verified" : "not found"}</span>
            <span className="text-zinc-500">Allowlist status</span>
            <span className={selectedToken.status === "allowed" ? "text-green-400" : selectedToken.status === "not_allowed" ? "text-amber-300" : "text-red-300"}>
              {selectedToken.status === "allowed" ? "Allowed on-chain" :
                selectedToken.status === "not_allowed" ? "Not allowed" :
                  selectedToken.status === "not_a_contract" ? "No token contract at this address" :
                    "Could not read on-chain status"}
            </span>
            <span className="text-zinc-500">Owner wallet</span>
            <span>{validation.owner_matches ? "Connected wallet is executor owner" : "Connect the executor owner wallet to allow"}</span>
            <span className="text-zinc-500">Wallet network</span>
            <span>{mainnet(wallet.chainId) ? "Ethereum Mainnet" : "Switch to Ethereum Mainnet"}</span>
            <span className="text-zinc-500">Executor paused</span><span>{validation.paused ? "Yes" : "No"}</span>
          </div>

          <div className="border-t border-zinc-800 pt-2">
            <div className="label-eyebrow mb-2">Verified DEX adapters</div>
            <div className="flex flex-wrap gap-1.5">
              {validation.supported_dexes.map((dex) => (
                <span key={dex.name} className="mono border border-zinc-700 px-2 py-1 text-[10px] text-zinc-300">
                  {dex.name}{dex.factory ? ` · ${short(dex.factory)}` : ""}
                </span>
              ))}
            </div>
            <p className="mt-1 text-[10px] text-zinc-500">
              Each opportunity is also checked against its exact pool factory, token pair, fee tier, route order, and mainnet simulation before a trade can be prepared.
            </p>
          </div>

          <Button
            type="button"
            data-testid="allowlist-allow-button"
            disabled={!canAllow || allowing || checking}
            onClick={() => void allowSelected()}
            className="w-full rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa] disabled:opacity-50"
          >
            {allowing ? "Waiting for wallet…" : selectedToken.status === "allowed" ? "Token already allowed" : "Allow selected token"}
          </Button>
          {!canAllow && allowBlockReason && (
            <p data-testid="allowlist-block-reason" className="mono text-[10px] text-amber-300" role="status">
              {allowBlockReason}
            </p>
          )}
        </div>
      )}

      {error && <p className="mono break-all text-[11px] text-amber-300" role="status" aria-live="polite">{error}</p>}
      {!wallet.address && <p className="mono text-[10px] text-zinc-500">Connect the executor owner wallet to approve an allowlist change.</p>}
      <MassSelectedTokenAllowlist executorAddress={executorAddress} tokens={tokens} />
    </section>
  );
};
