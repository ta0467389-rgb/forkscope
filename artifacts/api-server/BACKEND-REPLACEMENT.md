# Forkscope API replacement — approved rollout

## What is prepared

The FastAPI scanner source under `backend/` contains the corrected ETH-value calculation and separate fail-closed economic eligibility gate. `backend/Dockerfile` packages that API and Foundry Anvil. The container defaults to `WORKER_ENABLED=0`, `LAYER2_WORKER_ENABLED=0`, and `ALLOW_LIVE_MAINNET=0`, so creating the image does not start a second scanner or enable mainnet execution.

The replacement must use the existing `DATABASE_URL` to preserve Forkscope records. The URL was added to the project’s secure secret store; it is never copied into this document or image. RPC and operator credentials must likewise be injected at runtime from secure project secrets.

## Production deployment and cutover status

The user approved deployment and API routing cutover, with scanner workers left disabled. The replacement must connect to the existing `DATABASE_URL`; service startup can seed archive data or update engine configuration/migration markers if expected rows are absent. This startup-write risk was disclosed and explicitly accepted before proceeding.

The frontend now defaults to same-origin `/api` requests, while an explicit `VITE_BACKEND_URL` continues to override that default. The WebDev server feature and deployment use `artifacts/api-server/backend/Dockerfile` with unauthenticated health path `/api/health`. Published path routing sends `/api/*` to the replacement server and all other paths to the existing static frontend. Both worker flags and live mainnet execution remain disabled by default.

## Pre-deployment validation

- Economic conversion tests: 4 passing tests.
- Backend Python bytecode compilation: passed.
- Frontend typecheck and production build: passed.
- Docker image build and container health check: not run because Docker is unavailable in this workspace.
- Production API deployment, database-backed startup, and traffic cutover: approved; pending hosted build/deploy and health verification.
