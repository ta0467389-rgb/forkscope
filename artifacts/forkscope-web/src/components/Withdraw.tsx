import { useCallback, useEffect, useRef, useState } from "react";
import { useBrowserWallet } from "./BrowserWallet";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { MAINNET_CHAIN_ID } from "../lib/evmWallet";

const OWNER_SELECTOR = "0x8da5cb5b";
const WITHDRAW_ETH_SELECTOR = "0x4782f779";
const WITHDRAW_PROBE_RECIPIENT = "0x000000000000000000000000000000000000dead";
const WEI_PER_ETH = 10n ** 18n;

type ExecutorState = {
  owner: string;
  balanceWei: bigint;
  supportsWithdrawal: boolean;
};

const isAddress = (value: string) => /^0x[0-9a-fA-F]{40}$/.test(value);

function encodeWithdrawEth(recipient: string, amount: bigint) {
  return `${WITHDRAW_ETH_SELECTOR}${recipient.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
}

function parseEthAmount(value: string): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d{0,18})?$/.test(trimmed)) return null;
  const [whole, fraction = ""] = trimmed.split(".");
  try {
    return BigInt(whole) * WEI_PER_ETH + BigInt(fraction.padEnd(18, "0") || "0");
  } catch {
    return null;
  }
}

function formatEthAmount(value: bigint) {
  const whole = value / WEI_PER_ETH;
  const fraction = (value % WEI_PER_ETH).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function rpcError(error: unknown) {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return "The wallet request failed. Check the wallet and try again.";
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export function Withdraw({ executorAddress }: { executorAddress?: string }) {
  const wallet = useBrowserWallet();
  const [executor, setExecutor] = useState<ExecutorState | null>(null);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState("");
  const [amount, setAmount] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [txStatus, setTxStatus] = useState("");
  const amountEdited = useRef(false);
  const isMainnet = wallet.chainId.toLowerCase() === MAINNET_CHAIN_ID;
  const configuredAddress = executorAddress?.trim() ?? "";

  const refresh = useCallback(async () => {
    const provider = wallet.provider;
    if (!provider || !isAddress(configuredAddress) || !isMainnet) {
      setExecutor(null);
      setReadError(
        !configuredAddress
          ? "Save an executor address in Guardrails first."
          : configuredAddress && !isAddress(configuredAddress)
            ? "The saved executor address is invalid. Correct it in Guardrails."
            : !isMainnet
              ? "Connect a wallet on Ethereum Mainnet to read this contract."
              : "Connect your browser wallet to read the executor.",
      );
      return;
    }

    setLoading(true);
    try {
      const [rawCode, rawOwner, rawBalance] = await Promise.all([
        provider.request({ method: "eth_getCode", params: [configuredAddress, "latest"] }),
        provider.request({
          method: "eth_call",
          params: [{ to: configuredAddress, data: OWNER_SELECTOR }, "latest"],
        }),
        provider.request({ method: "eth_getBalance", params: [configuredAddress, "latest"] }),
      ]);
      if (typeof rawCode !== "string" || (!/^0x(?:[0-9a-f]{2})+$/i.test(rawCode) && rawCode !== "0x")) {
        throw new Error("The connected network did not return valid contract code.");
      }
      if (rawCode === "0x" || rawCode === "0x0") {
        throw new Error("There is no deployed contract at the saved executor address on Ethereum Mainnet.");
      }
      if (typeof rawOwner !== "string" || !/^0x[0-9a-f]{64}$/i.test(rawOwner)) {
        throw new Error("The executor returned an invalid owner address.");
      }
      if (typeof rawBalance !== "string" || !/^0x[0-9a-f]+$/i.test(rawBalance)) {
        throw new Error("The connected network returned an invalid ETH balance.");
      }

      const owner = `0x${rawOwner.slice(-40)}`;
      const balanceWei = BigInt(rawBalance);
      let supportsWithdrawal = false;
      try {
        await provider.request({
          method: "eth_call",
          params: [
            {
              from: owner,
              to: configuredAddress,
              data: encodeWithdrawEth(WITHDRAW_PROBE_RECIPIENT, 0n),
              value: "0x0",
            },
            "latest",
          ],
        });
        supportsWithdrawal = true;
      } catch {
        // An older deployed executor may not include the ETH withdrawal method.
      }

      setExecutor({ owner, balanceWei, supportsWithdrawal });
      setReadError("");
      if (!amountEdited.current) setAmount(formatEthAmount(balanceWei));
    } catch (error) {
      setExecutor(null);
      setReadError(rpcError(error));
    } finally {
      setLoading(false);
    }
  }, [configuredAddress, isMainnet, wallet.provider]);

  useEffect(() => {
    amountEdited.current = false;
    setAmount("");
    setTxStatus("");
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const amountWei = parseEthAmount(amount);
  const isOwner = Boolean(
    wallet.address && executor?.owner.toLowerCase() === wallet.address.toLowerCase(),
  );
  const canWithdraw = Boolean(
    !busy &&
      !loading &&
      executor?.supportsWithdrawal &&
      isMainnet &&
      isOwner &&
      executor.balanceWei > 0n &&
      amountWei !== null &&
      amountWei > 0n &&
      amountWei <= executor.balanceWei,
  );

  const withdraw = async () => {
    if (!canWithdraw || !executor || !wallet.address || !wallet.provider || amountWei === null) return;
    setConfirmOpen(false);
    setBusy(true);
    setTxStatus("Checking the wallet, owner, and withdrawal on Ethereum Mainnet…");

    try {
      const provider = wallet.provider;
      const accounts = await provider.request({ method: "eth_accounts" });
      const activeAccount = Array.isArray(accounts) ? String(accounts[0] || "") : "";
      const chainId = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
      if (!activeAccount || activeAccount.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new Error("The connected wallet account changed. Reconnect the executor owner wallet and retry.");
      }
      if (chainId !== MAINNET_CHAIN_ID && chainId !== "1") {
        throw new Error("Switch the connected wallet to Ethereum Mainnet before withdrawing.");
      }
      if (activeAccount.toLowerCase() !== executor.owner.toLowerCase()) {
        throw new Error("The connected wallet is not the executor owner.");
      }
      if (amountWei > executor.balanceWei) {
        throw new Error("The requested amount is greater than the executor's current ETH balance. Refresh and retry.");
      }

      const transaction = {
        from: activeAccount,
        to: configuredAddress,
        data: encodeWithdrawEth(activeAccount, amountWei),
        value: "0x0",
      };
      await provider.request({
        method: "eth_call",
        params: [transaction, "latest"],
      });

      const latestChainId = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
      const latestAccounts = await provider.request({ method: "eth_accounts" });
      const latestAccount = Array.isArray(latestAccounts) ? String(latestAccounts[0] || "") : "";
      if (
        (latestChainId !== MAINNET_CHAIN_ID && latestChainId !== "1") ||
        latestAccount.toLowerCase() !== executor.owner.toLowerCase()
      ) {
        throw new Error("The wallet account or network changed during preflight. Review the connection and retry.");
      }

      setTxStatus("Review the ETH withdrawal and gas in your wallet, then approve or reject it.");
      const hash = await wallet.requestWallet("eth_sendTransaction", [transaction]);
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error("The wallet did not return a valid transaction hash.");
      }

      setTxStatus(`Withdrawal submitted. Waiting for Ethereum Mainnet confirmation: ${hash}`);
      let receipt: { status?: string } | null = null;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        receipt = (await provider.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        })) as { status?: string } | null;
        if (receipt) break;
        await sleep(1500);
      }
      if (!receipt) {
        setTxStatus(`Withdrawal is still pending: ${hash}. Check the wallet or Etherscan before retrying.`);
        return;
      }
      if (receipt.status?.toLowerCase() !== "0x1") {
        throw new Error("The withdrawal transaction reverted. Check its receipt before trying again.");
      }

      setTxStatus(`ETH withdrawal confirmed: ${hash}`);
      amountEdited.current = false;
      await refresh();
    } catch (error) {
      setTxStatus(rpcError(error));
    } finally {
      setBusy(false);
    }
  };

  const contractOwnerDisplay = executor?.owner
    ? `${executor.owner.slice(0, 8)}…${executor.owner.slice(-6)}`
    : "unavailable";

  return (
    <section className="max-w-3xl border border-zinc-800 bg-zinc-950/70 p-4 sm:p-6 space-y-5" data-testid="withdraw-panel">
      <header className="space-y-2">
        <div className="label-eyebrow">Owner-controlled contract withdrawal</div>
        <h2 className="text-lg font-semibold text-white">Withdraw ETH</h2>
        <p className="text-sm leading-relaxed text-zinc-400">
          Read the configured executor’s ETH balance and withdraw to its owner wallet. The transaction is
          simulated first, then signed directly in your connected wallet; the app never broadcasts it.
        </p>
      </header>

      {configuredAddress && isAddress(configuredAddress) && (
        <div className="grid gap-3 border-y border-zinc-800 py-4 sm:grid-cols-2">
          <div>
            <div className="label-eyebrow">Configured executor</div>
            <div className="mt-1 break-all font-mono text-xs text-zinc-300" data-testid="withdraw-executor-address">
              {configuredAddress}
            </div>
          </div>
          <div>
            <div className="label-eyebrow">Contract owner</div>
            <div className="mt-1 font-mono text-xs text-zinc-300" data-testid="withdraw-contract-owner">
              {contractOwnerDisplay}
            </div>
          </div>
          <div>
            <div className="label-eyebrow">ETH available in contract</div>
            <div className="mt-1 font-mono text-lg text-white" data-testid="withdraw-contract-balance">
              {executor ? `${formatEthAmount(executor.balanceWei)} ETH` : loading ? "Reading…" : "Unavailable"}
            </div>
          </div>
          <div>
            <div className="label-eyebrow">Withdrawal method</div>
            <div className={`mt-1 text-xs ${executor?.supportsWithdrawal ? "text-emerald-400" : "text-zinc-400"}`} data-testid="withdraw-method-status">
              {executor
                ? executor.supportsWithdrawal
                  ? "Available on this contract"
                  : "Not included in this deployed contract"
                : "Checking contract"}
            </div>
          </div>
        </div>
      )}

      {executor?.supportsWithdrawal && (
        <div className="space-y-2">
          <Label htmlFor="withdraw-amount" className="label-eyebrow">Amount to withdraw (ETH)</Label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="withdraw-amount"
              data-testid="withdraw-amount"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              onChange={(event) => {
                amountEdited.current = true;
                setAmount(event.target.value);
              }}
              placeholder="0.0"
              aria-describedby="withdraw-amount-help"
              className="mono rounded-none"
            />
            <Button
              type="button"
              variant="outline"
              className="rounded-none"
              disabled={!executor.balanceWei}
              onClick={() => {
                amountEdited.current = false;
                setAmount(formatEthAmount(executor.balanceWei));
              }}
            >
              Max
            </Button>
          </div>
          <p id="withdraw-amount-help" className="text-[11px] text-zinc-500">
            Recipient is fixed to the executor owner: {wallet.address || "connect the owner wallet"}.
          </p>
          {amount && (amountWei === null || amountWei <= 0n) && (
            <p className="text-xs text-amber-300" role="alert">Enter a positive ETH amount with up to 18 decimal places.</p>
          )}
          {amountWei !== null && executor && amountWei > executor.balanceWei && (
            <p className="text-xs text-amber-300" role="alert">The amount exceeds the current contract balance.</p>
          )}
        </div>
      )}

      {readError && <p role="alert" className="border border-amber-900/70 bg-amber-950/20 p-3 text-xs text-amber-200" data-testid="withdraw-read-error">{readError}</p>}
      {executor && !isOwner && (
        <p role="alert" className="border border-amber-900/70 bg-amber-950/20 p-3 text-xs text-amber-200">
          Connect the contract owner wallet to withdraw. The connected account is not authorized.
        </p>
      )}
      {executor && !executor.supportsWithdrawal && (
        <p className="border border-zinc-800 p-3 text-xs leading-relaxed text-zinc-400">
          This deployed contract does not expose the owner-only ETH withdrawal method. A website update cannot
          add a function to an already deployed contract. The updated AtomicFlashExecutor includes withdrawal
          support for future deployments; this contract’s funds remain unchanged.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          data-testid="withdraw-review-button"
          disabled={!canWithdraw}
          onClick={() => setConfirmOpen(true)}
          className="rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa] disabled:opacity-50"
        >
          {busy ? "Waiting for wallet…" : loading ? "Reading contract…" : "Review ETH withdrawal"}
        </Button>
        <Button type="button" variant="outline" disabled={loading || busy} onClick={() => void refresh()} className="rounded-none">
          Refresh balance
        </Button>
      </div>

      {txStatus && <p role="status" className="mono break-all text-xs text-zinc-300" data-testid="withdraw-status">{txStatus}</p>}

      <AlertDialog open={confirmOpen} onOpenChange={(open) => !busy && setConfirmOpen(open)}>
        <AlertDialogContent className="rounded-none border-zinc-700 bg-zinc-950 text-white">
          <AlertDialogHeader>
            <AlertDialogTitle>Review ETH withdrawal</AlertDialogTitle>
            <AlertDialogDescription className="text-left leading-relaxed text-zinc-300">
              Withdraw <strong className="text-white">{amountWei === null ? "0" : formatEthAmount(amountWei)} ETH</strong> from
              {" "}<span className="font-mono break-all">{configuredAddress}</span> to the owner wallet
              {" "}<span className="font-mono break-all">{wallet.address}</span>. This is an on-chain transaction
              and will cost gas. The wallet will ask you to approve or reject it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className="rounded-none">Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={!canWithdraw}
              onClick={(event) => {
                event.preventDefault();
                void withdraw();
              }}
              className="rounded-none bg-[#00E599] text-zinc-950 hover:bg-[#00ffaa]"
            >
              Continue to wallet
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
