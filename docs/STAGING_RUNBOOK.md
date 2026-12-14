# Six-repo staging deployment runbook

This runbook covers the staging release sequence, required secrets, and drift audit steps across six repositories: `aiapp-core`, `aiapp-domon`, `aiapp-store`, `aiapp-dsh`, `aiapp-gitcell`, and `aiapp-comfyui`.

For canonical hostnames, OAuth2 client IDs, CORS origins, and Cloudflare resource bindings, see `docs/STAGING_TOPOLOGY.md` and `src/control/staging-config.ts`.

## Release order

Deploy staging in three ordered stages so shared contracts and OAuth2 discovery are live before downstream clients start.

### Stage 1: `core` (`aiapp-core`)

1. Build and verify `aiapp-core` before provisioning Cloudflare resources.

```bash
pnpm run build
pnpm run typecheck
pnpm run test:exports
pnpm exec playwright test tests/staging-config/
```

2. Provision the staging Cloudflare resources declared in `config/wrangler-staging.jsonc`: D1 database `aiapp-core-catalog-staging` (`CATALOG_DB`) and R2 bucket `aiapp-core-artifacts-staging` (`ARTIFACTS_BUCKET`).
3. Replace `REPLACE_WITH_STAGING_ACCOUNT_ID` and `REPLACE_WITH_STAGING_D1_DATABASE_ID` in the deployment config. Apply `db/migrations` to `aiapp-core-catalog-staging`, provision the core secrets with `wrangler secret put`, and deploy `aiapp-core-staging` (`https://staging.aiapp.run`).
4. Verify `aiapp-core-staging` responds over HTTPS on `https://staging.aiapp.run` with read-only catalog mode (`AIAPP_RELEASE_CATALOG_MODE=read-only`).

### Stage 2: `domon` (`aiapp-domon`)

Deploy `aiapp-domon` second because `aiapp-auth-staging` (`https://staging-auth.aiapp.run`) is the single OAuth2 and PKCE S256 issuer for `core`, `store`, `dsh`, `gitcell`, and `comfyui`.

1. Provision D1 database `aiapp-auth-db-staging` (`DATABASE`, migrations under `drizzle`) and KV namespace `aiapp-auth-kv-staging` (`KV`) for `packages/auth-worker/wrangler.jsonc`.
2. Provision `BETTER_AUTH_SECRET` on `aiapp-auth-staging`, apply `drizzle` migrations, and deploy `aiapp-auth-staging` (`https://staging-auth.aiapp.run`) first.
3. Verify the issuer discovery endpoint returns HTTP 200 before deploying `domon-site-staging` or any Stage 3 client:

```bash
curl -fsS https://staging-auth.aiapp.run/.well-known/oauth-authorization-server/api/auth
```

4. Provision D1 database `domon-site-db-staging` (`SESSION_DB`, schema auto-bootstrapped at runtime / ops cron), replace its placeholder `database_id` in `apps/domon-site/wrangler.jsonc` (`env.staging`), and deploy `domon-site-staging` (`https://staging-domon.aiapp.run`).

### Stage 3: `store`, `dsh`, `gitcell`, and `comfyui`

Deploy the four client applications after Stage 1 and Stage 2 are healthy. They do not depend on one another's deploy order, so you can deploy them in sequence or in parallel.

| Repo id | Repository | Worker name | Wrangler config | Required resource provisioning before deploy |
| :--- | :--- | :--- | :--- | :--- |
| `store` | `aiapp-store` | `aiapp-store-worker-staging` | `packages/store-worker/wrangler.jsonc` | D1 `aiapp-store-db-staging` (`DATABASE`, migrations in `packages/store-worker/src`), R2 `aiapp-store-bundles-staging` (`BUNDLE_ARTIFACTS`) |
| `dsh` | `aiapp-dsh` | `aiapp-dsh-staging` | `apps/dsh-site/wrangler.jsonc` | KV `aiapp-dsh-drafts-staging` (`DSH_DRAFTS_KV`) |
| `gitcell` | `aiapp-gitcell` | `gitcell-staging` | `wrangler.jsonc` (`env.staging`) | D1 `gitcell-db-staging` (`DB`), R2 `gitcell-packs-staging` (`REPO_PACKS`), Durable Objects `REPO` (`RepoCell`) and `REGISTRY` (`Registry`) |
| `comfyui` | `aiapp-comfyui` | `aiapp-comfyui-worker-staging` | `wrangler.jsonc` (`env.staging`) | D1 `aiapp-comfyui-db-staging` (`DATABASE`), R2 `aiapp-comfyui-storage-staging` (`STORAGE`) |

For each repository:

1. Replace placeholder Cloudflare resource IDs (`REPLACE_WITH_*` and `00000000-0000-0000-0000-000000000000`) in the staging config or `env.staging` block.
2. Apply D1 migrations when the Worker declares a D1 binding (`store`, `gitcell`, `comfyui`).
3. Provision all required Worker secrets with `wrangler secret put` (pass `--env staging` for `gitcell` and `comfyui`).
4. Deploy the staging Worker and check its staging HTTPS origin and OAuth2 redirect flow against `https://staging-auth.aiapp.run/api/auth`.

## Required secrets inventory

Provision every runtime secret through `wrangler secret put`. Never commit real secret values or declare secret keys under plaintext `vars` in any Wrangler config file.

### CI deployment credentials (all 6 repos)

| Secret | Minimum format | Scope |
| :--- | :--- | :--- |
| `CLOUDFLARE_API_TOKEN` | 16 characters | Deployment CI only |
| `CLOUDFLARE_ACCOUNT_ID` | 32 hex characters matching `account_id` | Deployment CI only |

### Per-repository Worker secrets

| Repo id | Worker name | Required secrets (minimum length) | Optional secrets (minimum length) | Forbidden plaintext `vars` keys |
| :--- | :--- | :--- | :--- | :--- |
| `core` | `aiapp-core-staging` | `AIAPP_SESSION_SECRET` (16), `STORE_PUBLISH_IDENTITY` (3), `STORE_PUBLISH_TOKEN` (16) | None | `AIAPP_SESSION_SECRET`, `STORE_PUBLISH_TOKEN`, `CLOUDFLARE_API_TOKEN` |
| `domon` | `aiapp-auth-staging` | `BETTER_AUTH_SECRET` (32) | None | `BETTER_AUTH_SECRET` |
| `domon` | `domon-site-staging` | None | `DOMON_STORE_BILLING_WEBHOOK_SECRET` (16) | `BETTER_AUTH_SECRET` |
| `store` | `aiapp-store-worker-staging` | `STORE_SSO_CLIENT_SECRET` (16), `STORE_REPORT_IP_SALT` (16) | `STORE_REVIEWER_SUBJECTS` (3), `CORE_PUBLISH_APP_SECRETS_JSON` (16), `STORE_BILLING_WEBHOOK_SECRET` (16) | `DOMON_SSO_ISSUER`, `DOMON_SSO_CLIENT_ID`, `DOMON_SSO_CLIENT_SECRET`, `STORE_LOCAL_REGISTRATION_ENABLED`, `STORE_LOCAL_PASSWORD_LOGIN_ENABLED`, `STORE_PILOT_ALLOW_LOOPBACK_ISSUER` |
| `dsh` | `aiapp-dsh-staging` | None | `DSH_SSO_CLIENT_SECRET` (16) | `DSH_SSO_CLIENT_SECRET` |
| `gitcell` | `gitcell-staging` | `GITCELL_OAUTH_CLIENT_SECRET` (16), `GITCELL_SESSION_SECRET` (16) | None | `GITCELL_OAUTH_CLIENT_SECRET`, `GITCELL_SESSION_SECRET` |
| `comfyui` | `aiapp-comfyui-worker-staging` | `COMFYUI_SSO_CLIENT_SECRET` (16) | `COMFY_QUEUE_AUTH_TOKEN` (16) | `COMFYUI_SSO_CLIENT_SECRET`, `COMFY_QUEUE_AUTH_TOKEN`, `SYNTHETIC_AUTH_SECRET` |

Notes on secret matching across repositories:

- `STORE_PUBLISH_TOKEN` on `aiapp-core-staging` must match the publish secret configured for `aiapp-store-worker-staging` when store-publish admission is enabled (`CORE_PUBLISH_APP_SECRETS_JSON`).
- Each client OAuth2 secret (`STORE_SSO_CLIENT_SECRET`, `DSH_SSO_CLIENT_SECRET`, `GITCELL_OAUTH_CLIENT_SECRET`, `COMFYUI_SSO_CLIENT_SECRET`) must match the client secret registered on `aiapp-auth-staging` for its corresponding client ID.

## Drift audit procedure with `audit-6repo-staging.mjs`

`scripts/audit-6repo-staging.mjs` reads every selected repository's Wrangler config in read-only mode, resolves `env.staging` inheritance through `resolveWranglerEnvironmentConfig`, and validates the result against the staging topology contract.

### Prerequisites

Build `aiapp-core` so `dist/control/staging-config.js` is current:

```bash
pnpm run build
```

If `/tmp/aiapp-6repo-sync/staging-topology.json` exists, `audit-6repo-staging.mjs` loads it and verifies its `topologyDigest` fail-closed. If that file does not exist, or when you pass `--use-default-topology`, the script audits against the built-in `DEFAULT_STAGING_TOPOLOGY`.

### Step 1: Audit template-mode configs before provisioning

Run this check on committed configs while placeholder Cloudflare IDs are still present. It exits 0 when every repo is `aligned` or `template-only`, and exits 1 if any repo is `drifted`.

```bash
# All six repositories
node scripts/audit-6repo-staging.mjs --fail-on-drift

# Z-side subset (core, gitcell, comfyui)
node scripts/audit-6repo-staging.mjs --repos core,gitcell,comfyui --fail-on-drift

# Machine-readable JSON report
node scripts/audit-6repo-staging.mjs --fail-on-drift --json
```

If the sibling checkouts live outside the parent directory of `aiapp-core`, point the script at them with `--workspace-dir <dir>`, `AIAPP_REPOS_DIR=<dir>`, or repeatable `--repo-dir <repoId>=<dir>` flags.

### Step 2: Audit deploy-mode configs right before `wrangler deploy`

After provisioning Cloudflare account, D1, and KV IDs, run the audit in `deploy` mode so any remaining placeholder (`REPLACE_WITH_*` or zero UUID) counts as drift and exits 1:

```bash
# Single repo pre-deploy gate (example: core)
node scripts/audit-6repo-staging.mjs --repos core --mode deploy --fail-on-drift

# Full six-repo pre-deploy gate requiring every worker to be aligned
node scripts/audit-6repo-staging.mjs --mode deploy --fail-on-drift --require-aligned
```

### Step 3: Interpret verdicts and exit codes

| Verdict | `template` mode with `--fail-on-drift` | `deploy` mode with `--fail-on-drift` | Meaning |
| :--- | :--- | :--- | :--- |
| `aligned` | Exit 0 | Exit 0 | Worker name, bindings, routes, OAuth2 fields, CORS origins, and real Cloudflare IDs match the topology. |
| `template-only` | Exit 0 | Upgraded to `drifted` (Exit 1) | Structure matches the topology, and `pendingPlaceholders` lists unprovisioned Cloudflare IDs. |
| `drifted` | Exit 1 | Exit 1 | Missing config, JSONC parse error, mismatched worker name, binding, route, OAuth2, or CORS setting, plaintext secret in `vars`, or placeholder in `deploy` mode. |

Adding `--require-aligned` exits 1 whenever any selected repo or Worker verdict is not `aligned`, even in `template` mode.

### Step 4: Resolve drift and re-verify

1. Inspect each `drift:` line in the text output or `repos.<repoId>.workers[].verdict.issues` in the `--json` output.
2. Fix the offending Wrangler config in its owning repository (or update `src/control/staging-config.ts` and `docs/STAGING_TOPOLOGY.md` first if the topology contract itself changed).
3. Re-run `pnpm run build` (when `aiapp-core` changed) and re-run `node scripts/audit-6repo-staging.mjs --fail-on-drift` until `drifted=0`.
4. Run the core verification gate in `aiapp-core`:

```bash
node scripts/check-all.mjs --build
```

## Release readiness gate with `staging-release-readiness.mjs`

`scripts/staging-release-readiness.mjs` combines the template-mode drift audit, `docs/STAGING_RUNBOOK.md` presence, candidate handshake path checks, and the dependency-ordered Cloudflare placeholder and secrets checklist into one read-only report across the six repositories. It never writes to the repositories or to `/tmp/aiapp-6repo-sync/`.

### Usage

```bash
pnpm run build

# Full six-repo readiness report
node scripts/staging-release-readiness.mjs --workspace-dir /home/<you>/pnpm_repos

# Machine-readable report with the deployment order checklist
node scripts/staging-release-readiness.mjs --json --workspace-dir /home/<you>/pnpm_repos

# Scope to a subset of repositories
node scripts/staging-release-readiness.mjs --repos core,gitcell,comfyui --json
```

`pnpm run readiness:staging` runs the script without extra flags. The `--topology`, `--use-default-topology`, `--workspace-dir`, and `--repo-dir` flags behave like `audit-6repo-staging.mjs`. Set `AIAPP_6REPO_SYNC_DIR` to override the sync directory, which defaults to `/tmp/aiapp-6repo-sync`.

### Checks

The report sets `ready: true` only when every check passes:

1. The staging topology artifact matches its `topologyDigest`. A tampered body or an unknown schema fails closed before the report is built.
2. The template-mode drift audit reports `drifted=0` for the selected repositories and all 7 staging Workers.
3. Every selected repository has `docs/STAGING_RUNBOOK.md`. Missing repositories are listed under `missingRunbooks` instead of aborting the run.
4. `gitcell-candidate-ready.json` and `comfyui-candidate-ready.json`, when present, contain no `/tmp/` paths. Violations appear under `candidateHandshakes[].tmpPathViolations`.

Exit code 0 means `ready: true`. Exit code 1 means `ready: false` with `blockers` populated, or an input validation failure.

### Deployment order output

`deploymentOrder` lists each Worker with its pending Cloudflare IDs and secrets in dependency order:

1. `aiapp-auth-staging` (D1 `aiapp-auth-db-staging`, KV `aiapp-auth-kv-staging`, `BETTER_AUTH_SECRET`)
2. `aiapp-core-staging` (D1 `aiapp-core-catalog-staging`)
3. `aiapp-store-worker-staging` (D1 `aiapp-store-db-staging`)
4. `domon-site-staging`, `aiapp-dsh-staging`, `gitcell-staging`, `aiapp-comfyui-worker-staging` (parallel)

Each Worker entry carries `accountIdPlaceholder` (`REPLACE_WITH_STAGING_ACCOUNT_ID`), per-binding D1 and KV `idPlaceholder` values, and the `wrangler secret put` commands. The commands include `--env staging` for `gitcell` and `comfyui`. Fill the placeholders in each repository's staging config following the per-stage steps above, then re-run the gate until it reports `READY`.

## Post-deploy smoke check with `staging-smoke-check.mjs`

`scripts/staging-smoke-check.mjs` probes the seven deployed staging Workers over HTTP. It sends only HEAD and GET requests, so it never mutates staging state.

Per Worker it checks:

1. One health endpoint answers 2xx: `HEAD /health`, then `HEAD /healthz`, then `HEAD /_aiapp/health`.
2. The HTML entry at `/` answers 2xx and carries `x-content-type-options: nosniff`, `x-frame-options: DENY`, `referrer-policy: no-referrer`, and a CSP that contains `frame-ancestors 'none'`.

It also fetches the Domon OAuth discovery document (`/.well-known/oauth-authorization-server/api/auth`), parses it as JSON, and compares its `issuer` against the topology `ssoIssuerUrl` (`https://staging-auth.aiapp.run/api/auth`).

### Usage

```bash
pnpm run build

# Probe the live staging origins
pnpm run smoke:staging

# Machine-readable report
node scripts/staging-smoke-check.mjs --json

# Map staging domains to loopback stubs for a local drill
node scripts/staging-smoke-check.mjs --json --origin-map '{"staging.aiapp.run":"http://127.0.0.1:19610"}'
```

The topology comes from `--topology <path>` when given, from `/tmp/aiapp-6repo-sync/staging-topology.json` when that file exists, or from the built-in `DEFAULT_STAGING_TOPOLOGY` with `--use-default-topology`. The loader verifies the artifact `topologyDigest` and exits 1 on a mismatch.

`--origin-map` accepts inline JSON or a JSON file path. Every key must be a topology domain and every value must be a bare `http://127.0.0.1:<port>` or `https://` origin, so drills can point probes at loopback stubs without touching DNS.

`--timeout-ms` bounds each request (default 10000). Exit code 0 means every Worker and the discovery document passed. Exit code 1 means at least one probe failed, the topology artifact failed validation, or the CLI arguments were invalid. `scripts/staging-smoke-check.test.mjs` covers the pass path and the failure paths (missing security header, bad status code, unreachable origin, probe timeout, discovery drift) against loopback stub servers on ports 19610 through 19616.
