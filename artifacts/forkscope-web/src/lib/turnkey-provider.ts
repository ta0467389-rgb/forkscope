import {
  createPublicClient,
  http,
  serializeTransaction,
  type Address,
  type Hex,
} from "viem";
import { mainnet } from "viem/chains";
import type { Eip1193Provider } from "./injected-wallet";

export const TURNKEY_PUBLIC_RPC_URL = "https://ethereum-rpc.publicnode.com";

type Receipt = { status: "success" | "reverted" };
type TurnkeyRpc = {
  getBalance: (address: Address) => Promise<bigint>;
  getTransactionCount: (address: Address) => Promise<number>;
  getGasPrice: () => Promise<bigint>;
  estimateGas: (transaction: {
    account: Address;
    to: Address;
    data: Hex;
    value: bigint;
  }) => Promise<bigint>;
  getTransactionReceipt: (hash: Hex) => Promise<Receipt>;
};

type TurnkeyWalletAccount = { address: string };
type TurnkeySignAndSendInput<TWalletAccount extends TurnkeyWalletAccount> = {
  walletAccount: TWalletAccount;
  unsignedTransaction: Hex;
  transactionType: "TRANSACTION_TYPE_ETHEREUM";
  rpcUrl: string;
  stampWith: "passkey";
};

type TurnkeyProviderOptions<TWalletAccount extends TurnkeyWalletAccount> = {
  walletAccount: TWalletAccount;
  signAndSendTransaction: (
    input: TurnkeySignAndSendInput<TWalletAccount>,
  ) => Promise<string>;
  rpcUrl?: string;
  rpc?: TurnkeyRpc;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseQuantity(value: unknown, label: string, defaultValue = 0n) {
  if (value === undefined || value === null || value === "") return defaultValue;
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^(0x[0-9a-f]+|[0-9]+)$/i.test(value)) {
    return BigInt(value);
  }
  throw new Error(`Turnkey received an invalid ${label}.`);
}

function assertAddress(value: unknown, label: string): Address {
  if (typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value)) {
    throw new Error(`Turnkey received an invalid ${label}.`);
  }
  return value as Address;
}

function assertHexData(value: unknown): Hex {
  if (value === undefined || value === null || value === "") return "0x";
  if (
    typeof value !== "string" ||
    !/^0x(?:[0-9a-f]{2})*$/i.test(value)
  ) {
    throw new Error("Turnkey received invalid transaction data.");
  }
  return value as Hex;
}

function createTurnkeyRpc(rpcUrl: string): TurnkeyRpc {
  const client = createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl, { retryCount: 1, timeout: 15_000 }),
  });
  return {
    getBalance: (address) => client.getBalance({ address }),
    getTransactionCount: (address) =>
      client.getTransactionCount({ address, blockTag: "pending" }),
    getGasPrice: () => client.getGasPrice(),
    estimateGas: ({ account, to, data, value }) =>
      client.estimateGas({ account, to, data, value }),
    getTransactionReceipt: async (hash) => {
      const receipt = await client.getTransactionReceipt({ hash });
      return { status: receipt.status };
    },
  };
}

export function createTurnkeyEip1193Provider<
  TWalletAccount extends TurnkeyWalletAccount,
>({
  walletAccount,
  signAndSendTransaction,
  rpcUrl = TURNKEY_PUBLIC_RPC_URL,
  rpc = createTurnkeyRpc(rpcUrl),
}: TurnkeyProviderOptions<TWalletAccount>): Eip1193Provider {
  const account = assertAddress(walletAccount.address, "wallet address");

  return {
    request: async ({ method, params }) => {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [account];
        case "eth_chainId":
          return "0x1";
        case "wallet_switchEthereumChain": {
          const requestedChain = asRecord(params?.[0])?.chainId;
          if (requestedChain !== "0x1" && requestedChain !== "1") {
            throw new Error("Turnkey execution is limited to Ethereum Mainnet.");
          }
          return null;
        }
        case "eth_getBalance": {
          const requestedAddress = assertAddress(params?.[0], "balance address");
          const blockTag = params?.[1] ?? "latest";
          if (blockTag !== "latest") {
            throw new Error("Turnkey balance reads are limited to the latest block.");
          }
          return `0x${(await rpc.getBalance(requestedAddress)).toString(16)}`;
        }
        case "eth_getTransactionReceipt": {
          const hash = params?.[0];
          if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash)) {
            throw new Error("Turnkey received an invalid transaction hash.");
          }
          try {
            const receipt = await rpc.getTransactionReceipt(hash as Hex);
            return { status: receipt.status === "success" ? "0x1" : "0x0" };
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            if (/not found|unknown transaction/i.test(message)) return null;
            throw cause;
          }
        }
        case "eth_sendTransaction": {
          const transaction = asRecord(params?.[0]);
          if (!transaction) {
            throw new Error("Turnkey did not receive a transaction to approve.");
          }
          const from = assertAddress(transaction.from, "sender address");
          if (from.toLowerCase() !== account.toLowerCase()) {
            throw new Error("The transaction sender does not match the connected Turnkey wallet.");
          }
          const suppliedChainId = transaction.chainId;
          if (
            suppliedChainId !== undefined &&
            parseQuantity(suppliedChainId, "chain ID") !== 1n
          ) {
            throw new Error("Turnkey execution is limited to Ethereum Mainnet.");
          }
          const to = assertAddress(transaction.to, "recipient address");
          const data = assertHexData(transaction.data);
          const value = parseQuantity(transaction.value, "transaction value");
          const suppliedGas = parseQuantity(transaction.gas, "gas limit");
          const [nonce, gasPrice] = await Promise.all([
            rpc.getTransactionCount(account),
            rpc.getGasPrice(),
          ]);
          const estimatedGas = suppliedGas > 0n
            ? suppliedGas
            : await rpc.estimateGas({ account, to, data, value });
          if (estimatedGas <= 0n) {
            throw new Error("Turnkey could not estimate transaction gas.");
          }
          const gas = suppliedGas > 0n
            ? suppliedGas
            : (estimatedGas * 125n + 99n) / 100n + 20_000n;
          const unsignedTransaction = serializeTransaction({
            chainId: 1,
            nonce,
            gas,
            gasPrice,
            to,
            data,
            value,
          });
          return signAndSendTransaction({
            walletAccount,
            unsignedTransaction,
            transactionType: "TRANSACTION_TYPE_ETHEREUM",
            rpcUrl,
            stampWith: "passkey",
          });
        }
        default:
          throw new Error(`Turnkey does not support the wallet request "${method}".`);
      }
    },
  };
}
