import { Wallet, LogOut, Loader2 } from "lucide-react";
import { useWallet, isMobile, MOBILE_WALLETS, openLink } from "./wallet";

export const WalletLinks = () => {
  const { uri } = useWallet();
  if (!uri || !isMobile()) return null;
  return (
    <div className="tg-glass p-3 space-y-2" data-testid="tg-wallet-links">
      <div className="tg-label">Open your wallet app to approve</div>
      <div className="grid grid-cols-2 gap-2">
        {MOBILE_WALLETS.map((w) => (
          <button key={w.name} className="tg-btn ghost !py-2 text-[12px]" onClick={() => openLink(w.link(uri))} data-testid={`tg-open-${w.name.toLowerCase()}`}>
            {w.name}
          </button>
        ))}
      </div>
    </div>
  );
};

export const ConnectWallet = () => {
  const { projectId, account, connecting, error, connect, disconnect } = useWallet();
  if (!projectId) return null;
  return (
    <div className="space-y-2" data-testid="tg-connect-wallet">
      {account ? (
        <div className="tg-glass p-3 flex items-center justify-between">
          <span className="flex items-center gap-2 text-[13px]">
            <span className="tg-pulse" /> <span className="tg-mono" data-testid="tg-wallet-address">{account.slice(0, 6)}…{account.slice(-4)}</span>
          </span>
          <button className="tg-btn ghost !py-1.5 !px-3 text-[12px]" onClick={disconnect} data-testid="tg-disconnect-wallet-btn">
            <LogOut size={13} /> Disconnect
          </button>
        </div>
      ) : (
        <button className="tg-btn ghost w-full" onClick={connect} disabled={connecting} data-testid="tg-connect-wallet-btn">
          {connecting ? <Loader2 size={15} className="animate-spin" /> : <Wallet size={15} />}
          {connecting ? "Waiting for wallet…" : "Connect wallet · WalletConnect"}
        </button>
      )}
      <WalletLinks />
      {error && <div className="text-[12px] tg-amber" data-testid="tg-wallet-error">{error}</div>}
    </div>
  );
};
