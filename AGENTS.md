# Drishti review and release

Use a codex/ branch based on current main. Keep changes in a pull request until the owner explicitly approves releasing the reviewed revision. Never push directly to main. A merge starts the existing Cloudflare deployment. Do not enable auto-merge or manually deploy without approval.

Run bun install --frozen-lockfile, bun run lint, bun test, bun run build and bunx wrangler deploy --dry-run. Review checks also run scripts/drishti-smoke.cjs in Chromium. Keep fixtures separate from production. Do not add credentials to PR checks, screenshots or logs.

Review the checks and screenshots in Actions before release. Report blockers and distinguish simulated checks from live verification. After an approved merge verify the deploy job and version. Do not retry broker throttling, change credentials or run live broker probes without explicit authorization. Use isolated mode for approved single probes. Do not ask for tokens or session cookies.
