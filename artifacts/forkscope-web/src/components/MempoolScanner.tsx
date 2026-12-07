import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, ExternalLink, Pause, Play, Radio } from "lucide-react";
import {
  ETHEREUM_MEMPOOL_WS,
  formatRawInteger,
  formatWeiAsEth,
  formatWeiAsGwei,
  maxFeeCostWeiRaw,
  pendingTransactionFromRpc,
  type PendingTransaction,
} from "../lib/mempool";

type LinkRequest = { hash: string; firstSeenAt: number };
type RpcMessage = {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  method?: string;
  params?: { subscription?: string; result?: unknown };
};

const compact = (value: string, size = 8) => value.length > size * 2 + 3
  ? `${value.slice(0, size + 2)}…${value.slice(-size)}`
  : value;

const effectiveFeeRaw = (transaction: PendingTransaction) =>
  transaction.maxFeePerGasWeiRaw ?? transaction.gasPriceWeiRaw;

export function MempoolScanner() {
  const socket = useRef<WebSocket | null>(null);
  const nextId = useRef(1);
  const subscribeRequestId = useRef<number | null>(null);
  const subscriptionId = useRef<string | null>(null);
  const requestHashes = useRef(new Map<number, LinkRequest>());
  const queue = useRef<LinkRequest[]>([]);
  const knownHashes = useRef(new Set<string>());
  const inFlight = useRef(new Set<number>());
  const lastRequestAt = useRef(0);
  const [state, setState] = useState<"idle" | "connecting" | "live" | "error">("idle");
  const [error, setError] = useState("");
  const [transactions, setTransactions] = useState<PendingTransaction[]>([]);
  const [observed, setObserved] = useState(0);
  const [dropped, setDropped] = useState(0);

  const addTransaction = useCallback((tx: PendingTransaction) => {
    setTransactions((previous) => [tx, ...previous.filter((item) => item.hash !== tx.hash)].slice(0, 30));
  }, []);

  const pumpQueue = useCallback(() => {
    const active = socket.current;
    if (!active || active.readyState !== WebSocket.OPEN) return;
    while (queue.current.length > 0 && inFlight.current.size < 4) {
      const delay = 100 - (Date.now() - lastRequestAt.current);
      if (delay > 0) {
        window.setTimeout(pumpQueue, delay);
        return;
      }
      const item = queue.current.shift();
      if (!item) return;
      const id = nextId.current++;
      requestHashes.current.set(id, item);
      inFlight.current.add(id);
      lastRequestAt.current = Date.now();
      active.send(JSON.stringify({ jsonrpc: "2.0", method: "eth_getTransactionByHash", params: [item.hash], id }));
    }
  }, []);

  const receiveHash = useCallback((value: unknown) => {
    if (typeof value === "object" && value !== null) {
      const transaction = pendingTransactionFromRpc(value as Record<string, unknown>);
      if (transaction) {
        knownHashes.current.add(transaction.hash);
        setObserved((count) => count + 1);
        addTransaction(transaction);
      }
      return;
    }
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) return;
    if (knownHashes.current.has(value) || queue.current.some((item) => item.hash === value)) return;
    knownHashes.current.add(value);
    if (knownHashes.current.size > 1000) {
      const oldest = knownHashes.current.values().next().value;
      if (oldest) knownHashes.current.delete(oldest);
    }
    if (queue.current.length >= 120) {
      queue.current.shift();
      setDropped((count) => count + 1);
    }
    queue.current.push({ hash: value, firstSeenAt: Date.now() });
    pumpQueue();
  }, [addTransaction, pumpQueue]);

  const stop = useCallback(() => {
    const active = socket.current;
    socket.current = null;
    subscriptionId.current = null;
    subscribeRequestId.current = null;
    requestHashes.current.clear();
    inFlight.current.clear();
    queue.current = [];
    if (active) {
      active.onopen = null;
      active.onmessage = null;
      active.onerror = null;
      active.onclose = null;
      active.close();
    }
    setState("idle");
  }, []);

  const start = useCallback(() => {
    if (socket.current) return;
    setState("connecting");
    setError("");
    try {
      const active = new WebSocket(ETHEREUM_MEMPOOL_WS);
      socket.current = active;
      active.onopen = () => {
        const id = nextId.current++;
        subscribeRequestId.current = id;
        active.send(JSON.stringify({ jsonrpc: "2.0", method: "eth_subscribe", params: ["newPendingTransactions"], id }));
      };
      active.onmessage = (event) => {
        let message: RpcMessage;
        try {
          message = JSON.parse(String(event.data)) as RpcMessage;
        } catch {
          return;
        }
        if (message.id === subscribeRequestId.current) {
          if (message.error) {
            setError(message.error.message || "The provider rejected pending-transaction subscriptions.");
            setState("error");
            stop();
            setState("error");
            return;
          }
          subscriptionId.current = typeof message.result === "string" ? message.result : null;
          setState(subscriptionId.current ? "live" : "error");
          if (!subscriptionId.current) setError("The provider did not return a subscription ID.");
          return;
        }
        if (message.id !== undefined && requestHashes.current.has(message.id)) {
          const request = requestHashes.current.get(message.id);
          requestHashes.current.delete(message.id);
          inFlight.current.delete(message.id);
          if (request && message.result && typeof message.result === "object") {
            const transaction = pendingTransactionFromRpc(message.result as Record<string, unknown>, request.firstSeenAt);
            if (transaction) {
              setObserved((count) => count + 1);
              addTransaction(transaction);
            }
          }
          pumpQueue();
          return;
        }
        if (message.method === "eth_subscription" && message.params && message.params.subscription === subscriptionId.current) {
          receiveHash(message.params.result);
        }
      };
      active.onerror = () => {
        stop();
        setError("WebSocket connection failed. The public provider may be unavailable or rate-limiting subscriptions.");
        setState("error");
      };
      active.onclose = () => {
        if (socket.current === active) {
          socket.current = null;
          setState((current) => current === "error" ? current : "idle");
        }
      };
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open the public Ethereum WebSocket.");
      setState("error");
    }
  }, [addTransaction, pumpQueue, receiveHash, stop]);

  useEffect(() => () => stop(), [stop]);

  const isLive = state === "live";
  return (
    <section className="border border-zinc-800 bg-zinc-950/90 p-4" data-testid="mempool-scanner-panel">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="label-eyebrow flex items-center gap-2"><Activity className="h-3.5 w-3.5 text-[#00E599]" /> Public Ethereum mempool · read-only</div>
          <h2 className="font-display mt-1 text-base md:text-lg tracking-tight">Pending swap scanner</h2>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-500">
            Watches a public-node pending-transaction feed while this page is open. It labels supported Uniswap V2/V3 swap calls and converts raw gas/value units; pending observations are not fork proofs or confirmed opportunities.
          </p>
        </div>
        <button
          type="button"
          onClick={isLive || state === "connecting" ? stop : start}
          className="inline-flex min-h-9 shrink-0 items-center justify-center gap-2 border border-zinc-700 bg-zinc-900 px-3 text-xs text-zinc-200 transition-colors hover:border-[#00E599]/60 hover:text-[#00E599]"
          data-testid="mempool-scan-toggle"
        >
          {isLive || state === "connecting" ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          {state === "connecting" ? "Connecting…" : isLive ? "Stop scan" : "Start scan"}
        </button>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-zinc-900 py-2 mono text-[10px] text-zinc-500">
        <span className="inline-flex items-center gap-1.5" data-testid="mempool-scan-status">
          <Radio className={`h-3 w-3 ${isLive ? "text-[#00E599]" : state === "error" ? "text-amber-400" : "text-zinc-600"}`} />
          {isLive ? "LIVE · public feed" : state === "connecting" ? "CONNECTING" : state === "error" ? "FEED ERROR" : "IDLE"}
        </span>
        <span>{observed} supported swaps observed</span>
        <span>{dropped} transaction lookups skipped at queue limit</span>
        <span>Feed coverage varies by provider</span>
      </div>
      {error && <p className="mt-3 mono text-xs text-amber-300" role="status" data-testid="mempool-scan-error">{error}</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[840px] text-xs" data-testid="mempool-transactions-table">
          <thead>
            <tr className="label-eyebrow border-b border-zinc-800 text-left font-normal">
              <th className="px-2 py-2">first seen · swap method</th>
              <th className="px-2 py-2">transaction</th>
              <th className="px-2 py-2">router</th>
              <th className="px-2 py-2 text-right">fee cap · raw wei → gwei</th>
              <th className="px-2 py-2 text-right">max gas · ETH</th>
              <th className="px-2 py-2 text-right">value · raw wei → ETH</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map((transaction) => {
              const feeWei = effectiveFeeRaw(transaction);
              const maxFeeWei = maxFeeCostWeiRaw(transaction);
              return (
                <tr key={transaction.hash} className="border-b border-zinc-900 align-top hover:bg-zinc-900/40" data-testid="mempool-transaction-row">
                  <td className="px-2 py-2.5">
                    <div className="mono text-zinc-200">{new Date(transaction.firstSeenAt).toLocaleTimeString()}</div>
                    <div className="mt-1 max-w-[240px] text-[10px] text-zinc-500">{transaction.method}</div>
                  </td>
                  <td className="px-2 py-2.5 mono">
                    <a className="inline-flex items-center gap-1 text-[#00E599] hover:underline" href={`https://etherscan.io/tx/${transaction.hash}`} target="_blank" rel="noreferrer" title={transaction.hash}>
                      {compact(transaction.hash, 7)} <ExternalLink className="h-3 w-3" />
                    </a>
                    <div className="mt-1 text-[10px] text-zinc-600" title={`From ${transaction.from}`}>from {compact(transaction.from, 6)}</div>
                  </td>
                  <td className="px-2 py-2.5 mono text-zinc-400" title={transaction.to}>{compact(transaction.to, 6)}</td>
                  <td className="px-2 py-2.5 text-right mono">
                    <div className="text-zinc-300">{formatWeiAsGwei(feeWei)} gwei</div>
                    <div className="mt-1 text-[10px] text-zinc-600" title={feeWei ? `${formatRawInteger(feeWei)} wei` : "Fee cap not available"}>
                      {feeWei ? `${formatRawInteger(feeWei)} wei` : "unpriced"}
                    </div>
                  </td>
                  <td className="px-2 py-2.5 text-right mono">
                    <div className="text-zinc-300">{formatWeiAsEth(maxFeeWei)} ETH</div>
                    <div className="mt-1 text-[10px] text-zinc-600" title={`gas limit ${formatRawInteger(transaction.gasLimitRaw)} units`}>
                      limit {formatRawInteger(transaction.gasLimitRaw)} · max
                    </div>
                  </td>
                  <td className="px-2 py-2.5 text-right mono">
                    <div className="text-zinc-300">{formatWeiAsEth(transaction.valueWeiRaw)} ETH</div>
                    <div className="mt-1 text-[10px] text-zinc-600">{formatRawInteger(transaction.valueWeiRaw)} wei</div>
                  </td>
                </tr>
              );
            })}
            {transactions.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-8 text-center mono text-xs text-zinc-600" data-testid="mempool-transactions-empty">
                  {isLive ? "Waiting for supported pending swap transactions…" : "Start the scanner to watch supported pending swaps."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-[10px] leading-4 text-zinc-600">
        Public mempool feeds are incomplete and provider-dependent. Fee ceilings use the pending transaction's raw gas limit × fee cap, not a receipt-based gas charge. No wallet or transaction submission is invoked here.
      </p>
    </section>
  );
}
