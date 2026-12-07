# TODO

- [ ] Preserve and migrate the supplied Forkscope website and UI
  - Use the code in the uploaded archive as the source; keep the supplied React/Vite application, routes, screen structure, labels, styling, layout, responsive behavior, and API adapter intact. Do not replace it with a lookalike.
  - Keep the existing API endpoint/configuration behavior and operator-token gate; do not commit, publish, or expose operator credentials.

- [ ] Keep scanner economics and fork-validation checks faithful to the supplied implementation
  - Retain gas estimation/checks, raw on-chain integer amounts, token-decimal conversions, economic pricing, raw scanner pricing, and latest-mainnet-fork validation in the supplied code paths.
  - Only report opportunities that the connected backend records as having passed its actual fork validation and profit criteria. Do not synthesize or fabricate opportunities.
  - Verify relevant source/tests for gas, pool pricing, raw-unit handling, and fork validation.

- [ ] Add pending-mempool scanning without changing the app's trading authorization model
  - Add an opt-in, read-only pending-transaction subscription using a WebSocket RPC, with bounded detail fetches and connection cleanup.
  - Identify supported common Uniswap V2/V3 swap transaction selectors and display pending observations, gas values and raw-to-human unit conversions in the supplied dashboard style.
  - Keep the mempool monitor observational: it must not submit or automatically execute, front-run, backrun, bundle, or sandwich transactions.
  - Clearly communicate that browser-based observation runs only while the dashboard is open; do not imply continuous background scanning.

- [ ] Build, preview, checkpoint, and publish the website
  - Set TypeScript diagnostics before application-code edits; preserve pnpm workspace/lockfile conventions.
  - Serve the `/` and `/custody` routes and verify the Vite build, relevant existing checks, route manifest, and Preview responses.
  - Save the finished website as a canonical Manus checkpoint and publish the static site; report the confirmed published URL and privacy status only when the platform confirms them.

- [ ] Surface live fork-validated opportunities when available
  - Use the connected API's authenticated, real scanner/fork-validation results; make no unsupported claim that an opportunity exists or is profitable.
  - If the current backend has no passed opportunity, or validation is blocked by missing operator authorization/provider state, preserve the actual status/reason and tell the user what is needed rather than fabricating a pass.
