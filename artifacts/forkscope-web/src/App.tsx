import { useEffect, useState } from "react";
import "./App.css";
import { Toaster } from "./components/ui/sonner";
import { api, clearToken, getToken } from "./lib/api";
import Dashboard from "./pages/Dashboard";
import { TokenGate } from "./components/TokenGate";
import { BrowserWalletProvider } from "./components/BrowserWallet";
import { PrivyProvider } from "@privy-io/react-auth";
import { TurnkeyProvider } from "@turnkey/react-wallet-kit";
import CustodyPortal from "./pages/CustodyPortal";

const privyAppId =
  typeof import.meta.env.VITE_PRIVY_APP_ID === "string"
    ? import.meta.env.VITE_PRIVY_APP_ID
    : "";
const turnkeyOrganizationId =
  typeof import.meta.env.VITE_TURNKEY_ORGANIZATION_ID === "string"
    ? import.meta.env.VITE_TURNKEY_ORGANIZATION_ID
    : "";
const turnkeyAuthProxyConfigId =
  typeof import.meta.env.VITE_TURNKEY_AUTH_PROXY_CONFIG_ID === "string"
    ? import.meta.env.VITE_TURNKEY_AUTH_PROXY_CONFIG_ID
    : "";

function WalletSdkProviders({ children }: { children: React.ReactNode }) {
  let content = children;

  if (turnkeyOrganizationId && turnkeyAuthProxyConfigId) {
    content = (
      <TurnkeyProvider
        config={{
          organizationId: turnkeyOrganizationId,
          authProxyConfigId: turnkeyAuthProxyConfigId,
        }}
      >
        {content}
      </TurnkeyProvider>
    );
  }

  if (privyAppId) {
    content = (
      <PrivyProvider
        appId={privyAppId}
        config={{
          embeddedWallets: {
            ethereum: { createOnLogin: "users-without-wallets" },
          },
        }}
      >
        {content}
      </PrivyProvider>
    );
  }

  return content;
}

export default function App() {
  const [authState, setAuthState] = useState<"checking" | "locked" | "authed">(() => getToken() ? "checking" : "locked");
  const isCustodyRoute = window.location.pathname.replace(/\/+$/, "").endsWith("/custody");

  useEffect(() => {
    if (isCustodyRoute || !getToken()) {
      setAuthState("locked");
      return;
    }
    let active = true;
    void api.get("/status")
      .then(() => {
        if (active) setAuthState("authed");
      })
      .catch(() => {
        clearToken();
        if (active) setAuthState("locked");
      });
    return () => {
      active = false;
    };
  }, [isCustodyRoute]);

  const logout = () => {
    clearToken();
    setAuthState("locked");
  };
  return (
    <BrowserWalletProvider>
      <div className="min-h-screen">
        {isCustodyRoute ? (
          <WalletSdkProviders>
            <CustodyPortal />
          </WalletSdkProviders>
        ) : authState === "checking" ? (
          <div className="min-h-screen flex items-center px-8 md:px-24 mono text-xs text-zinc-500">Checking operator authorization…</div>
        ) : authState === "authed" ? (
          <WalletSdkProviders>
            <Dashboard onAuthFail={logout} />
          </WalletSdkProviders>
        ) : (
          <TokenGate onOk={() => setAuthState("authed")} />
        )}
        <Toaster theme="dark" position="bottom-left" />
      </div>
    </BrowserWalletProvider>
  );
}
