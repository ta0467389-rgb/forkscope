import { useEffect, useState } from "react";
import { Button } from "./ui/button";
import { api, errMsg } from "../lib/api";
import {
  connectedWalletAccount,
  connectedWalletProvider,
  sendWalletTransaction,
  subscribeToWalletConnection,
  switchToMainnet,
  walletErrorMessage,
} from "../lib/evmWallet";

type DeploymentData = {
  transaction_data: string;
  profile: "flasharb_auto";
  owner: string;
  chain_id: 1;
};

type TransactionReceipt = {
  status?: string;
  contractAddress?: string | null;
} | null;

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const isDeploymentData = (value: unknown, account: string): value is DeploymentData => {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<DeploymentData>;
  return (
    data.profile === "flasharb_auto" &&
    data.chain_id === 1 &&
    typeof data.owner === "string" &&
    data.owner.toLowerCase() === account.toLowerCase() &&
    typeof data.transaction_data === "string" &&
    /^0x(?:[0-9a-fA-F]{2})+$/.test(data.transaction_data)
  );
};

export const DeployAtomicFlashExecutorButton = ({
  reload,
  currentAddress,
}: {
  reload: () => void;
  currentAddress?: string;
}) => {
  const [account, setAccount] = useState(connectedWalletAccount());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [deployedAddress, setDeployedAddress] = useState("");

  useEffect(
    () =>
      subscribeToWalletConnection(({ provider, account: nextAccount }) => {
        if (connectedWalletProvider() !== provider) return;
        setAccount(nextAccount);
        setStatus("");
      }),
    [],
  );

  const deploy = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("Preparing the AtomicFlashExecutor deployment…");
    setDeployedAddress("");

    try {
      const provider = connectedWalletProvider();
      if (!provider) throw new Error("Connect the owner wallet before deploying.");

      await switchToMainnet(provider);
      const accounts = await provider.request({ method: "eth_accounts" });
      const activeAccount = Array.isArray(accounts) ? String(accounts[0] || "") : "";
      if (!activeAccount || activeAccount.toLowerCase() !== account.toLowerCase()) {
        throw new Error("The connected wallet changed. Reconnect the intended owner wallet and retry.");
      }

      const { data } = await api.post<DeploymentData>(
        "/executor/atomic-deployment-data",
        { account: activeAccount },
      );
      if (!isDeploymentData(data, activeAccount)) {
        throw new Error("The server returned invalid deployment data for this wallet or contract.");
      }

      const currentChain = String(await provider.request({ method: "eth_chainId" })).toLowerCase();
      if (currentChain !== "0x1" && currentChain !== "1") {
        throw new Error("Switch the connected wallet to Ethereum Mainnet before deploying.");
      }
      const deployment = {
        from: activeAccount,
        data: data.transaction_data,
        value: "0x0",
      };
      const estimate = BigInt(
        String(
          await provider.request({
            method: "eth_estimateGas",
            params: [deployment],
          }),
        ),
      );
      if (estimate <= 0n) throw new Error("The wallet returned an invalid deployment gas estimate.");
      const gas = `0x${((estimate * 130n + 99n) / 100n + 30_000n).toString(16)}`;

      const latestAccounts = await provider.request({ method: "eth_accounts" });
      const latestAccount = Array.isArray(latestAccounts) ? String(latestAccounts[0] || "") : "";
      if (latestAccount.toLowerCase() !== activeAccount.toLowerCase()) {
        throw new Error("The connected wallet changed. Reconnect the intended owner wallet and retry.");
      }

      setStatus("Review the Ethereum Mainnet contract creation and gas in your wallet, then approve or reject it.");
      const hash = await sendWalletTransaction(provider, { ...deployment, gas });
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error("The wallet did not return a valid deployment transaction hash.");
      }

      setStatus(`Deployment submitted. Waiting for Ethereum Mainnet confirmation: ${hash}`);
      let receipt: TransactionReceipt = null;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        receipt = (await provider.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        })) as TransactionReceipt;
        if (receipt) break;
        await sleep(1500);
      }
      if (!receipt) {
        setStatus(`Deployment is still pending: ${hash}. Check the wallet or explorer before retrying.`);
        return;
      }
      if (receipt.status?.toLowerCase() !== "0x1" || !receipt.contractAddress) {
        throw new Error("Deployment did not land successfully; check the wallet receipt before retrying.");
      }

      const address = receipt.contractAddress;
      const deployedCode = await provider.request({
        method: "eth_getCode",
        params: [address, "latest"],
      });
      if (typeof deployedCode !== "string" || deployedCode === "0x" || deployedCode === "0x0") {
        throw new Error(`The deployment receipt has no contract code at ${address}.`);
      }

      setDeployedAddress(address);
      try {
        await api.put("/config", { executor_address: address });
      } catch (error) {
        setStatus(
          `Contract deployed at ${address}, but Guardrails could not save it: ${errMsg(error)}. Copy this address into Guardrails.`,
        );
        reload();
        return;
      }

      setStatus(`AtomicFlashExecutor deployed and saved in Guardrails: ${address}`);
      reload();
    } catch (error) {
      setStatus(walletErrorMessage(error) || errMsg(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-zinc-800 p-3 space-y-2" data-testid="atomic-executor-deployment-panel">
      <div className="label-eyebrow">Deploy AtomicFlashExecutor</div>
      <p className="text-[11px] text-zinc-400">
        Deploys the Aave V3 / Balancer V2 flash-loan executor with its V2, V3, Balancer, Curve, and
        Uniswap V4 swap adapters to Ethereum Mainnet. Your connected wallet must review and approve
        the transaction and gas.
      </p>
      <p className="text-[10px] text-amber-300">
        Deployment does not start trades or allowlist tokens. After confirmation, Guardrails will use the new
        address; any previously deployed contract remains unchanged.
      </p>
      {currentAddress && (
        <p className="text-[10px] text-zinc-500">
          Currently configured executor: <span className="font-mono">{currentAddress}</span>
        </p>
      )}
      <Button
        type="button"
        data-testid="deploy-atomic-flash-executor"
        disabled={busy || !account}
        onClick={() => void deploy()}
        variant="outline"
        className="w-full rounded-none border-amber-600 text-amber-300"
      >
        {busy ? "Waiting for wallet…" : account ? "Deploy AtomicFlashExecutor" : "Connect owner wallet to deploy"}
      </Button>
      {status && (
        <p role="status" className="mono break-all text-[11px] text-zinc-300" data-testid="atomic-executor-deployment-status">
          {status}
        </p>
      )}
      {deployedAddress && (
        <a
          className="mono break-all text-[11px] text-emerald-400 underline"
          href={`https://etherscan.io/address/${deployedAddress}`}
          target="_blank"
          rel="noreferrer"
          data-testid="atomic-executor-deployment-link"
        >
          View deployed contract
        </a>
      )}
    </div>
  );
};
