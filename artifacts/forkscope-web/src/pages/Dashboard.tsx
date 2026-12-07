import { useState } from "react";
import { toast } from "sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { TopBar } from "../components/TopBar";
import { Funnel } from "../components/Funnel";
import { PnlPanel } from "../components/PnlPanel";
import { CandidatesTable } from "../components/CandidatesTable";
import { RootCause } from "../components/RootCause";
import { EventsLog, TradesTable } from "../components/TradesEvents";
import { Settings } from "../components/Settings";
import { RouteSimulations } from "../components/RouteSimulations";
import { Blacklist } from "../components/Blacklist";
import { ForkProof } from "../components/ForkProof";
import { Layer2Panel } from "../components/Layer2Panel";
import { Layer2OpportunitiesTable } from "../components/Layer2OpportunitiesTable";
import { ScannerCoverage } from "../components/ScannerCoverage";
import { PoolPriceTable } from "../components/PoolPriceTable";
import { MempoolScanner } from "../components/MempoolScanner";
import { Withdraw } from "../components/Withdraw";
import { usePoll } from "../lib/usePoll";
import { api, errMsg } from "../lib/api";
import type { EventItem, ForkProofResponse, ForkValidationResponse, FunnelResponse, OpportunityForkRefreshJob, RootCauseResponse, StatusResponse, TradesResponse } from "../types";

const TABS = [
  { id: "rootcause", label: "Root cause" },
  { id: "trades", label: "Trades" },
  { id: "events", label: "Events" },
  { id: "guardrails", label: "Guardrails" },
  { id: "custody", label: "Custody automation" },
  { id: "batch-simulations", label: "Batch simulations" },
  { id: "withdraw", label: "Withdraw" },
  { id: "blacklist", label: "Blacklist" },
  { id: "forkproof", label: "Opportunity forks" },
  { id: "layer2", label: "Layer 2" },
];

export default function Dashboard({ onAuthFail }: { onAuthFail: () => void }) {
  const [opportunityForkJob, setOpportunityForkJob] = useState<OpportunityForkRefreshJob | null>(null);
  const [runningOpportunityFork, setRunningOpportunityFork] = useState(false);
  const [opportunityForkError, setOpportunityForkError] = useState("");
  const status = usePoll<StatusResponse>("/status", 5000, onAuthFail);
  const funnel = usePoll<FunnelResponse>("/funnel?hours=24", 15000, onAuthFail);
  const trades = usePoll<TradesResponse>("/trades", 10000, onAuthFail);
  const rc = usePoll<RootCauseResponse>("/rootcause?hours=24", 30000, onAuthFail);
  const events = usePoll<EventItem[]>("/events?limit=150", 10000, onAuthFail);
  const fork = usePoll<ForkProofResponse>("/forkproof", 15000, onAuthFail);
  const validation = usePoll<ForkValidationResponse>("/fork-validation", 5000, onAuthFail);
  const runOpportunityForkChecks = async () => {
    setRunningOpportunityFork(true);
    setOpportunityForkError("");
    try {
      const { data: queued } = await api.post<OpportunityForkRefreshJob>("/candidates/refresh-executable", {});
      setOpportunityForkJob(queued);
      let current = queued;
      while (current.status === "queued" || current.status === "running") {
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        const { data } = await api.get<OpportunityForkRefreshJob>(`/candidate-refresh-jobs/${current.job_id}`);
        current = data;
        setOpportunityForkJob(current);
      }
      if (current.status === "completed") {
        toast.success(`Mainnet-fork checks finished: ${current.confirmed} confirmed`);
      } else {
        toast.error(current.error || "Mainnet-fork checks stopped.");
      }
      void validation.reload();
    } catch (error) {
      const message = errMsg(error);
      setOpportunityForkError(message);
      toast.error(message);
      if (/401|unauthorized/i.test(message)) onAuthFail();
    } finally {
      setRunningOpportunityFork(false);
    }
  };
  const refreshSite = async () => {
    return Promise.all([
      status.reload(),
      funnel.reload(),
      trades.reload(),
      rc.reload(),
      events.reload(),
      fork.reload(),
      validation.reload(),
    ]);
  };

  return (
    <div data-testid="dashboard">
      <TopBar s={status.data} historicalForkCount={validation.data} connectionError={status.error} reload={status.reload} refreshSite={refreshSite} onLogout={onAuthFail} />
      <main className="px-4 md:px-6 py-6 space-y-4">
        <PoolPriceTable status={status.data ?? null} />
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
          <div className="lg:col-span-3"><Funnel f={funnel.data} /></div>
          <div className="space-y-4">
            <PnlPanel t={trades.data} />
          </div>
        </div>
        <CandidatesTable
          onAuthFail={onAuthFail}
          status={status.data ?? null}
          freshValidationCursor={validation.data?.latest_evidence
            ? `${validation.data.latest_evidence.created_at ?? ""}:${validation.data.latest_evidence.candidate_id ?? ""}:${validation.data.latest_evidence.block ?? ""}`
            : undefined}
        />
        <ScannerCoverage status={status.data ?? null} />
        <MempoolScanner />
        <Layer2OpportunitiesTable onAuthFail={onAuthFail} />
        <section className="border border-zinc-800 bg-zinc-950/90 p-4">
          <Tabs defaultValue="rootcause">
            <TabsList className="rounded-none bg-zinc-900 border border-zinc-800 mb-4 flex-wrap h-auto">
              {TABS.map((t) => (
                <TabsTrigger key={t.id} value={t.id} data-testid={`tab-${t.id}`} className="rounded-none mono text-[11px] uppercase tracking-wider">
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="rootcause"><RootCause r={rc.data} /></TabsContent>
            <TabsContent value="trades"><TradesTable t={trades.data} /></TabsContent>
            <TabsContent value="events"><EventsLog ev={events.data} /></TabsContent>
            <TabsContent value="guardrails"><Settings s={status.data} reload={status.reload} /></TabsContent>
            <TabsContent value="custody">
              <div className="relative overflow-hidden border border-zinc-800 bg-[#101719] p-5 sm:p-7" data-testid="panel-custody-entry">
                <div className="absolute inset-y-0 left-0 w-px bg-teal-700/70" />
                <div className="grid gap-6 lg:grid-cols-[1fr_auto] lg:items-end">
                  <div className="max-w-2xl">
                    <div className="mono text-[10px] uppercase tracking-[0.19em] text-teal-300/75">Customer systems <span className="px-1 text-zinc-700">/</span> Custody</div>
                    <h2 className="mt-3 text-xl font-semibold tracking-tight text-zinc-100">Customer automation, with gates in view.</h2>
                    <p className="mt-2 text-sm leading-6 text-zinc-400">
                      Configure a customer-specific Privy wallet and executor, collect signed consent, then review ownership, funding, chain, risk, and simulation readiness before any automation control is available.
                    </p>
                  </div>
                  <a href={`${import.meta.env.BASE_URL}custody`} data-testid="link-customer-custody" className="inline-flex min-h-10 items-center justify-center border border-teal-800 bg-teal-950/20 px-4 py-2 text-xs font-medium text-teal-200 transition-colors hover:border-teal-600 hover:bg-teal-900/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
                    Open customer custody setup <span aria-hidden="true" className="ml-2 text-teal-400">↗</span>
                  </a>
                </div>
                <div className="mt-6 grid gap-3 border-t border-zinc-800 pt-4 sm:grid-cols-3">
                  <div>
                    <div className="mono text-[9px] uppercase tracking-widest text-zinc-600">01 / Consent</div>
                    <p className="mt-1 text-xs text-zinc-400">Owner-signed authorization for the configured wallet and risk limits.</p>
                  </div>
                  <div>
                    <div className="mono text-[9px] uppercase tracking-widest text-zinc-600">02 / Readiness</div>
                    <p className="mt-1 text-xs text-zinc-400">Passing checks and simulation evidence are not a submitted trade.</p>
                  </div>
                  <div>
                    <div className="mono text-[9px] uppercase tracking-widest text-zinc-600">03 / Policy</div>
                    <p className="mt-1 text-xs text-amber-300/90" data-testid="status-custody-deployment-policy">Live custodial submission remains disabled by default.</p>
                  </div>
                </div>
              </div>
            </TabsContent>
            <TabsContent value="batch-simulations"><RouteSimulations onAuthFail={onAuthFail} /></TabsContent>
            <TabsContent value="withdraw"><Withdraw executorAddress={status.data?.config.executor_address} /></TabsContent>
            <TabsContent value="blacklist"><Blacklist list={status.data?.config.blacklist || []} reload={status.reload} /></TabsContent>
            <TabsContent value="forkproof"><ForkProof
              f={fork.data}
              history={validation.data}
              job={opportunityForkJob}
              refreshing={runningOpportunityFork}
              refreshError={opportunityForkError}
              onRun={() => void runOpportunityForkChecks()}
              reload={() => { void validation.reload(); void fork.reload(); }}
            /></TabsContent>
            <TabsContent value="layer2"><Layer2Panel onAuthFail={onAuthFail} /></TabsContent>
          </Tabs>
        </section>
      </main>
    </div>
  );
}
