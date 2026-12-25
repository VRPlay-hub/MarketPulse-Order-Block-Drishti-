# MarketPulse India — Cloudflare Workers Deployment Guide

This document details the architecture, security hardening, and step-by-step procedures to deploy **MarketPulse India** to **Cloudflare Workers** with Static Assets.

This deployment model allows the application to run globally at Cloudflare's edge on a 100% serverless runtime, remaining 24/7 accessible without Google AI Studio being open or needing a long-running Node.js virtual machine.

---

## 1. Architecture Audit & Dual-Runtime Design

MarketPulse India supports **dual deployment targets** from a single codebase:

| Component | Standard / Cloud Run Runtime | Cloudflare Workers Runtime |
| :--- | :--- | :--- |
| **Runtime Engine** | Node.js v20+ / Docker container | Cloudflare Workers (V8 isolates + `nodejs_compat`) |
| **Package Manager** | Bun / Node.js (with `bun.lock`) | Bun (with `bun.lock`) |
| **Entry Point** | `server.ts` (Express 4) | `src/worker.ts` (`export default { fetch }`) |
| **Frontend Assets** | `dist/` served via `express.static` & SPA catch-all | `dist/` served via Cloudflare Static Assets (`env.ASSETS`) |
| **API Endpoints** | Express routes mounted on `/api/market/*` | Native fetch router mounted on `/api/market/*` |
| **Upstox Secrets** | Container `UPSTOX_ACCESS_TOKEN` env var | Cloudflare Encrypted Secret `UPSTOX_ACCESS_TOKEN` |
| **Session Security** | In-memory session with environment fallback | Locked to encrypted secret; unauthorized modification rejected (403) |
| **CORS Policy** | Express CORS middleware | Restricted strictly to application origins; wildcard `*` prohibited |
| **Persistence** | Firebase Auth & Cloud Firestore (client-side SDK) | Firebase Auth & Cloud Firestore (client-side SDK) |
| **Demo Fallback** | `DemonstrationMarketProvider` (0 credentials) | `DemonstrationMarketProvider` (0 credentials) |

### Key Audit & Security Findings:
1. **Zero Node OS Primitives in Core Business Logic**: The market provider, calculations, order block algorithms, and Upstox client in `src/server/marketDataService.ts` use only standard Web APIs (`fetch`, `Headers`, `Request`, `Response`, `Date`, `Math`, `Map`, `URLSearchParams`, `JSON`). They do not use `fs`, `net`, `http`, or `child_process`.
2. **SPA Routing**: The `assets` binding in `wrangler.jsonc` specifies `"not_found_handling": "single-page-application"`. Client-side route navigations (e.g., `/settings`, `/journal`, `/backtest`) automatically serve `dist/index.html`.
3. **API Integrity & Parity**: All seven `/api/market/*` routes present in Express are handled with full functional parity in `src/worker.ts`:
   - `GET /api/market/status` (Health & feed status)
   - `GET /api/market/quotes?symbols=...` (Batched quotes with caching)
   - `GET /api/market/candles?symbol=...&interval=...&count=...` (Historical OHLCV)
   - `GET /api/market/indices` (Benchmark index snapshots)
   - `GET /api/market/upstox/status` (Safe read-only connection status; never returns token)
   - `POST /api/market/upstox/connect` (Protected; disabled when secret is active or request is unauthenticated)
   - `POST /api/market/upstox/disconnect` (Protected; disabled when secret is active or request is unauthenticated)
4. **Security Hardening on Public Worker Endpoints**:
   - **Secret Lock**: When `UPSTOX_ACCESS_TOKEN` is configured as a Cloudflare encrypted secret, dynamic connection or disconnection is permanently disabled (returns HTTP 403) to prevent tampering with the shared session.
   - **Authentication Requirement**: If no secret is configured, unauthenticated public visitors cannot inject tokens or disconnect feeds (returns HTTP 403 unless authorized with `ADMIN_API_KEY`).
   - **Restricted CORS**: Cross-Origin Resource Sharing is strictly restricted to verified application origins (the Worker's own origin, localhost development ports, or explicit `ALLOWED_ORIGINS`). Wildcard `*` headers are prohibited. Unauthorized origins receive HTTP 403 on preflight.

---

## 2. Prerequisites

1. **Cloudflare Account**: Sign up at [cloudflare.com](https://dash.cloudflare.com/sign-up) (Free tier is sufficient).
2. **Bun**: Bun v1.4+ installed locally (uses existing `bun.lock`).
3. **Cloudflare Wrangler CLI**: Installed locally or run via `bunx wrangler`.
4. **Upstox API Credentials (Optional)**:
   - For real market data: Upstox Access Token from the Upstox Developer Portal.
   - If no token is provided, the app automatically runs in **Demonstration Mode** with zero configuration required.

---

## 3. Step-by-Step Deployment Instructions

### Step 1: Clone and Install Dependencies
```bash
git clone <your-repository-url>
cd marketpulse-india
bun install --frozen-lockfile
```

### Step 2: Authenticate Wrangler with Cloudflare
Log in to your Cloudflare account from your terminal:
```bash
bunx wrangler login
```
*A browser window will open asking you to authorize Wrangler.*

### Step 3: Verify the Build and Tests Locally
```bash
# 1. Run strict TypeScript checks
bun run lint

# 2. Run test suite (executes all 44 unit and Worker tests)
bun test

# 3. Compile frontend production bundle
bun run build

# 4. Perform Cloudflare Worker deployment dry run
bunx wrangler deploy --dry-run
```
Expected dry-run output:
```text
✨ Read 4 files from the assets directory ./dist
Total Upload: ~75 KiB
Your Worker has access to the following bindings:
Binding Resource
env.ASSETS Assets
env.MARKET_DATA_PROVIDER ("upstox") Environment Variable
--dry-run: exiting now.
```

### Step 4: Configure Upstox Credentials (Optional)
To configure a persistent, encrypted Upstox Access Token at the Cloudflare Worker level:
```bash
bunx wrangler secret put UPSTOX_ACCESS_TOKEN
```
When prompted, paste your Upstox API token. It will be encrypted and stored securely within Cloudflare KMS. Once set, the Worker automatically locks the session and ignores dynamic token injection attempts.

### Step 5: Deploy to Cloudflare Workers
Deploy the full application (frontend static assets + backend Worker API):
```bash
bunx wrangler deploy
```
Wrangler will output your live URL:
```text
Uploaded marketpulse-india (x.xx sec)
Deployed marketpulse-india triggers (x.xx sec)
  https://marketpulse-india.<your-subdomain>.workers.dev
Current Version ID: ...
```

---

## 4. Automated CI/CD via GitHub Actions

The repository includes `.github/workflows/deploy.yml` using Bun for deterministic, frozen-lockfile builds and automated verification:

```yaml
name: Deploy MarketPulse India to Cloudflare Workers

on:
  push:
    branches:
      - main
  workflow_dispatch:

permissions:
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    name: Build, Test & Deploy
    steps:
      - name: Checkout Repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.4.4

      - name: Install Dependencies
        run: bun install --frozen-lockfile

      - name: Run TypeScript Strict Check
        run: bun run lint

      - name: Run Test Suite (All 44 Unit & Worker Tests)
        run: bun test

      - name: Build Frontend Production Bundle
        run: bun run build

      - name: Cloudflare Worker Deployment Validation (Dry Run)
        run: bunx wrangler deploy --dry-run

      - name: Deploy to Cloudflare Workers
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
        run: bunx wrangler deploy
```

### GitHub Repository Secrets Required:
- `CLOUDFLARE_API_TOKEN`: Created in Cloudflare Dashboard under **My Profile -> API Tokens -> Create Token -> Edit Cloudflare Workers**.
- `CLOUDFLARE_ACCOUNT_ID`: Found on your Cloudflare dashboard sidebar.

---

## 5. Post-Deployment Verification Checklist

Once deployed, verify the endpoints on your `workers.dev` domain:

1. **SPA Routing**:
   - Open `https://<your-worker>.workers.dev/` in your browser. The dashboard should render immediately.
   - Refresh on `https://<your-worker>.workers.dev/settings` to verify client-side SPA routing.
2. **API Status**:
   - Navigate to `https://<your-worker>.workers.dev/api/market/status`.
   - Response returns JSON with `status: "ok"`, `provider: "upstox"` (or `"demonstration"`), and `isReady: true`.
3. **Quotes Endpoint**:
   - Navigate to `https://<your-worker>.workers.dev/api/market/quotes?symbols=RELIANCE,TCS`.
   - Response contains valid JSON quote objects with prices, changes, and `feedStatus`.
4. **Historical Candles Endpoint**:
   - Navigate to `https://<your-worker>.workers.dev/api/market/candles?symbol=RELIANCE&timeframe=1D&count=10`.
   - Response returns array of OHLCV candles.
5. **Security Verification**:
   - Issue an unauthenticated `POST /api/market/upstox/connect` or `POST /api/market/upstox/disconnect`: should return HTTP 403 Forbidden.
   - Issue a cross-origin `OPTIONS` request with an unauthorized `Origin`: should return HTTP 403 Forbidden.

---

## 6. Security & Operational Notes

- **Zero-Credential Safety**: The codebase contains no hardcoded tokens or secrets. If no secret is configured, the application operates in safe Demonstration Mode.
- **Client Security**: Access tokens are never returned in HTTP responses or stored in `localStorage`.
- **Worker Execution Limits**: Cloudflare Workers free plan allows up to 100,000 requests/day with 10ms CPU time per request. MarketPulse India's memory cache and batched quotes operate in under 2ms CPU time, well within free-tier limits.
