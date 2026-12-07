# Forkscope implementation plan

## Scope and implementation

Preserve the uploaded Forkscope React/Vite application, its existing dashboard appearance, components, labels, routes, and API behavior. The live API already configured by the source (`https://forkscope.emergent.host`) reports a running scanner worker and three RPC providers; keep the source's configurable API override and default. Keep gas-aware economic-profit reporting, raw scanner values, token decimal/unit conversions, latest-mainnet-fork validation, and operator-gated execution controls as supplied. Do not manufacture opportunity rows or change their pass criteria.

Add a visually native, read-only pending Ethereum mempool monitor as a small additive scanner section in the existing interface. Subscribe to pending transaction hashes through a public Ethereum WebSocket RPC, fetch transaction details with bounded concurrency, identify common Uniswap V2/V3 swap method selectors, and show pending hash/route hint, router, observed gas fee fields and raw values with human-unit conversions. This monitor is observational only: it does not submit, bundle, backrun, front-run, sandwich, or automatically trade. It runs only while the dashboard tab is open and the operator starts it; the existing backend scanner/fork checker remains the source of confirmed scanner candidates and fork-validated opportunities. Keep the current UI language and design system; do not redesign or replace the supplied interface.

## Technical layout

- `artifacts/forkscope-web/`: supplied React/Vite app and its components; original UI and API adapter.
- `artifacts/forkscope-web/src/components/`: add the compact mempool monitor using the existing dark, terminal-like visual language.
- `artifacts/forkscope-web/src/lib/`: add a bounded WebSocket JSON-RPC subscription/parser helper with lifecycle cleanup and unit conversion.
- `artifacts/forkscope-web/public/manus-routes.json`: route manifest for `/` and `/custody`.
- Existing API server, scanner, economic-profit, raw-unit conversion, and fork-validation source from the archive is preserved as source; the hosted website uses its existing configured API rather than duplicating or claiming to operate that separate service.

## Build and delivery workflow

Use the existing pnpm workspace and lockfile. Install the checked-in workspace dependencies, register TypeScript diagnostics, run the frontend typecheck/build and relevant existing backend fork/pricing tests, declare the foreground Vite Preview command on port 3000, verify the preview and route manifest with HTTP, then checkpoint to the canonical Manus repository and publish the static build. The first publication may be private by default. Live API validation requires the operator's existing token to be entered in the supplied TokenGate; the token must not be committed or embedded in the public client bundle. Live fork-passed opportunities are data-dependent and are reported only if the connected backend returns them after real fork execution. The mempool view is explicitly session-scoped and not an always-on hosted backend worker.

## Design

Reuse the uploaded app's exact black/zinc dashboard, monospace data labels, green status accent, dense tables, existing typography, spacing, and responsive conventions. Add only a compact status/list section in that same language; preserve all existing routes and visual hierarchy. No new decorative assets or wholesale redesign.
