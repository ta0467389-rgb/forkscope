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
  profile: "flasharb_multi";
  owner: string;
  chain_id: 1;
};

type TransactionReceipt = {
  status?: string;
  contractAddress?: string | null;
} | null;

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const DeployExecutorButton = ({ reload, currentAddress }: { reload: () => void; currentAddress?: string }) => {
  const [account, setAccount] = useState(connectedWalletAccount());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [deployedAddress, setDeployedAddress] = useState("");

  useEffect(() => subscribeToWalletConnection(({ provider, account: nextAccount }) => {
    if (connectedWalletProvider() !== provider) return;
    setAccount(nextAccount);
    setStatus("");
  }), []);

  const deploy = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("Preparing the compiled 2–6-leg executor for your owner wallet…");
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

      const { data } = await api.post<DeploymentData>("/executor/deployment-data", { account: activeAccount });
      if (data.profile !== "flasharb_multi" || data.chain_id !== 1 || data.owner.toLowerCase() !== activeAccount.toLowerCase()) {
        throw new Error("The server returned deployment data for a different network, owner, or contract profile.");
      }
      const deployment = { from: activeAccount, data: data.transaction_data, value: "0x0" };
      const estimate = BigInt(String(await provider.request({
        method: "eth_estimateGas",
        params: [deployment],
      })));
      if (estimate <= 0n) throw new Error("The wallet returned an invalid deployment gas estimate.");
      const gas = `0x${((estimate * 130n + 99n) / 100n + 30_000n).toString(16)}`;
      setStatus("Review the contract creation and gas in your wallet, then approve or reject it.");
      const hash = await sendWalletTransaction(provider, { ...deployment, gas });
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        throw new Error("The wallet did not return a valid deployment transaction hash.");
      }

      setStatus(`Deployment submitted. Waiting for Ethereum Mainnet confirmation: ${hash}`);
      let receipt: TransactionReceipt = null;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        receipt = await provider.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        }) as TransactionReceipt;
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
      const deployedCode = await provider.request({ method: "eth_getCode", params: [address, "latest"] });
      if (typeof deployedCode !== "string" || deployedCode === "0x" || deployedCode === "0x0") {
        throw new Error(`The deployment receipt has no contract code at ${address}.`);
      }
      setDeployedAddress(address);
      try {
        await api.put("/config", {
          executor_address: address,
          executor_profile: "flasharb_multi",
        });
      } catch (error) {
        setStatus(`Contract deployed at ${address}, but Guardrails could not save it: ${errMsg(error)}. Copy this address into Guardrails.`);
        reload();
        return;
      }
      setStatus(`Multi-leg executor deployed and saved in Guardrails: ${address}`);
      reload();
    } catch (error) {
      const message = walletErrorMessage(error) || errMsg(error);
      setStatus(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-zinc-800 p-3 space-y-2" data-testid="executor-deployment-panel">
      <div className="label-eyebrow">Deploy multi-leg executor</div>
      <p className="text-[11px] text-zinc-400">
        Deploys the compiled owner-controlled contract for 2–6 legs, Balancer/Aave flash loans, and the scanner’s fixed V2/V3 adapters.
        Your wallet shows the creation and gas details and must approve the deployment. The app will not deploy automatically.
      </p>
      <p className="text-[10px] text-amber-300">
        This does not enable every ERC-20 token or submit trades. Only route tokens can be enabled, with an owner-wallet approval; every trade still needs your wallet approval.
      </p>
      {currentAddress && (
        <p className="text-[10px] text-zinc-500">
          After deployment, Guardrails will point to the new address. The existing contract remains deployed and unchanged.
        </p>
      )}
      <Button
        type="button"
        data-testid="deploy-multileg-executor"
        disabled={busy || !account}
        onClick={() => void deploy()}
        variant="outline"
        className="w-full rounded-none border-amber-600 text-amber-300"
      >
        {busy ? "Waiting for wallet…" : account ? "Deploy 2–6-leg executor" : "Connect owner wallet to deploy"}
      </Button>
      {status && <p role="status" className="mono break-all text-[11px] text-zinc-300" data-testid="executor-deployment-status">{status}</p>}
      {deployedAddress && (
        <a
          className="mono break-all text-[11px] text-emerald-400 underline"
          href={`https://etherscan.io/address/${deployedAddress}`}
          target="_blank"
          rel="noreferrer"
          data-testid="executor-deployment-link"
        >
          View deployed contract
        </a>
      )}
    </div>
  );
};
