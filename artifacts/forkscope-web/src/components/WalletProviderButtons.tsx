import { useState } from "react";
import { AuthState, ClientState, StamperType, WalletSource, useTurnkey } from "@turnkey/react-wallet-kit";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import { createTurnkeyEip1193Provider } from "../lib/turnkey-provider";
import { useBrowserWallet } from "./BrowserWallet";
import { Button } from "./ui/button";

const turnkeyConfigured = Boolean(
  import.meta.env.VITE_TURNKEY_ORGANIZATION_ID &&
    import.meta.env.VITE_TURNKEY_AUTH_PROXY_CONFIG_ID,
);
const privyConfigured = Boolean(import.meta.env.VITE_PRIVY_APP_ID);
const isEvmAddress = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);

function TurnkeyButton() {
  const walletContext = useBrowserWallet();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const turnkey = useTurnkey();
  const embeddedWallet = turnkey.wallets.find(
    (wallet) =>
      wallet.source === WalletSource.Embedded &&
      wallet.accounts.some((account) => isEvmAddress(account.address)),
  );
  const walletAccount = embeddedWallet?.accounts.find((account) =>
    isEvmAddress(account.address),
  );

  const connect = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    try {
      if (turnkey.clientState !== ClientState.Ready) {
        throw new Error("Turnkey is still initializing. Try again in a moment.");
      }
      if (turnkey.authState !== AuthState.Authenticated) {
        await turnkey.handleLogin();
        setStatus("Turnkey sign-in finished. Click Connect Turnkey again to select its wallet.");
        return;
      }
      if (!walletAccount || !embeddedWallet) {
        setStatus("Create an Ethereum wallet in Turnkey, then connect it here.");
        return;
      }

      const provider = createTurnkeyEip1193Provider({
        walletAccount,
        signAndSendTransaction: (input) =>
          turnkey.signAndSendTransaction({
            ...input,
            stampWith: StamperType.Passkey,
          }),
      });
      await walletContext.connectExternalProvider(provider, "Turnkey");
      setStatus("Turnkey connected. Each transaction requires a passkey approval.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Turnkey connection failed.");
    } finally {
      setBusy(false);
    }
  };

  const createWallet = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    try {
      if (turnkey.authState !== AuthState.Authenticated) {
        await turnkey.handleLogin();
        setStatus("Turnkey sign-in finished. Click Create Turnkey wallet to continue.");
        return;
      }
      await turnkey.createWallet({
        walletName: "Flasharb owner wallet",
        accounts: ["ADDRESS_FORMAT_ETHEREUM"],
      });
      await turnkey.refreshWallets({ stampWith: StamperType.Passkey });
      setStatus("Turnkey Ethereum wallet created. Click Connect Turnkey to select it.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Turnkey wallet setup failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="turnkey-wallet-control">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy || turnkey.clientState !== ClientState.Ready}
        data-testid="connect-turnkey-wallet"
        onClick={() => void connect()}
        title="Connect a Turnkey embedded Ethereum wallet"
        className="h-9 rounded-none border-violet-700 px-2 text-[11px]"
      >
        {busy ? "Turnkey…" : "Connect Turnkey"}
      </Button>
      {turnkey.authState === AuthState.Authenticated && !walletAccount && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || turnkey.clientState !== ClientState.Ready}
          data-testid="create-turnkey-wallet"
          onClick={() => void createWallet()}
          title="Create an Ethereum wallet in your Turnkey account"
          className="h-9 rounded-none border-zinc-700 px-2 text-[11px]"
        >
          Create Turnkey wallet
        </Button>
      )}
      {status && (
        <span
          className="max-w-64 text-[10px] leading-tight text-zinc-300"
          role="status"
          aria-live="polite"
          data-testid="turnkey-wallet-status"
        >
          {status}
        </span>
      )}
    </div>
  );
}

function PrivyButton() {
  const walletContext = useBrowserWallet();
  const { ready, authenticated, login, logout } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const embeddedWallets = wallets.filter(
    (wallet) => wallet.walletClientType === "privy",
  );
  const selectedProvider = walletContext.providers.find(
    (provider) => provider.id === walletContext.selectedProviderId,
  );
  const privyWalletConnected =
    Boolean(walletContext.address) && selectedProvider?.name === "Privy";
  const connectedEmbeddedWallet = embeddedWallets.find(
    (wallet) => wallet.address.toLowerCase() === walletContext.address.toLowerCase(),
  );
  const embeddedWallet = connectedEmbeddedWallet ??
    (privyWalletConnected ? undefined : embeddedWallets[0]);

  const connect = async () => {
    if (busy) return;
    setStatus("");
    if (!ready) {
      setStatus("Privy is still initializing. Try again in a moment.");
      return;
    }
    if (!authenticated) {
      login();
       setStatus("Finish Privy sign-in, then click Verify Privy now again.");
      return;
    }
    if (!walletsReady) {
      setStatus("Privy is loading your wallet. Try again in a moment.");
      return;
    }
    if (privyWalletConnected && !connectedEmbeddedWallet) {
      setStatus(
        "The connected Privy address is not in the active Privy account. Sign in to the account that owns this exact wallet; Flasharb will not silently switch addresses.",
      );
      return;
    }
    if (!embeddedWallet) {
      setStatus(
        "This Privy sign-in returned no embedded wallet. A browser-connected wallet is different; sign in to the Privy account that owns the embedded wallet.",
      );
      return;
    }

    setBusy(true);
    try {
      const provider = await embeddedWallet.getEthereumProvider();
      await walletContext.connectExternalProvider(provider, "Privy");
       setStatus("Privy wallet verified and connected in Flasharb. Server signing authority is checked separately.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Privy connection failed.");
    } finally {
      setBusy(false);
    }
  };

  const disconnectWallet = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    try {
      embeddedWallet?.disconnect();
      walletContext.disconnect();
      setStatus("Privy wallet disconnected from Flasharb. Your Privy sign-in remains active.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not disconnect the Privy wallet.");
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    try {
      if (privyWalletConnected) walletContext.disconnect();
      await logout();
      setStatus("Signed out of Privy.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not sign out of Privy.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="privy-wallet-control">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy || !ready}
        data-testid="connect-privy-wallet"
        onClick={() => void connect()}
         title="Verify the connected embedded wallet belongs to this signed-in Privy account. Server signing authority is checked separately."
        className="h-9 rounded-none border-violet-700 px-2 text-[11px]"
      >
         {busy ? "Checking Privy…" : "Verify Privy now"}
      </Button>
      {privyWalletConnected && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          data-testid="disconnect-privy-wallet"
          onClick={() => void disconnectWallet()}
          title="Disconnect the Privy wallet from Flasharb without signing out"
          className="h-9 rounded-none border-zinc-700 px-2 text-[11px]"
        >
          Disconnect Privy
        </Button>
      )}
      {authenticated && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          data-testid="sign-out-privy"
          onClick={() => void signOut()}
          title="Sign out of the current Privy account"
          className="h-9 rounded-none border-zinc-700 px-2 text-[11px]"
        >
          Sign out Privy
        </Button>
      )}
      {status && (
        <span
          className="max-w-64 text-[10px] leading-tight text-zinc-300"
          role="status"
          aria-live="polite"
          data-testid="privy-wallet-status"
        >
          {status}
        </span>
      )}
    </div>
  );
}

export function WalletProviderButtons() {
  return (
    <>
      {turnkeyConfigured ? (
        <TurnkeyButton />
      ) : (
        <button
          type="button"
          disabled
          title="Add TURNKEY_ORGANIZATION_ID and TURNKEY_AUTH_PROXY_CONFIG_ID to enable Turnkey."
          data-testid="turnkey-wallet-not-configured"
          className="h-9 border border-zinc-800 px-2 text-[11px] text-zinc-500"
        >
          Turnkey setup needed
        </button>
      )}
      <PrivyWalletButton />
    </>
  );
}

export function PrivyWalletButton() {
  return privyConfigured ? (
    <PrivyButton />
  ) : (
        <button
          type="button"
          disabled
          title="Set VITE_PRIVY_APP_ID to the same Privy app used by the server."
          data-testid="privy-wallet-not-configured"
          className="h-9 border border-zinc-800 px-2 text-[11px] text-zinc-500"
        >
          Privy setup needed
        </button>
  );
}
