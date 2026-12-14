# AI App Platform Deployment Quickstart

This runbook covers zero-guesswork provisioning, Store bundle publication, and deployment ordering for all 8 Cloudflare Workers across both presets:

- **`--preset official`**: Official decoupled domains (`aiapp.run`, `gitcell.dev`, `domon.ai`) with `https://auth.domon.ai` as the default OAuth2/SSO issuer.
- **`--preset self-host --domain <root-domain>`**: Brand-neutral self-hosted deployment rewriting all origins under `https://<service>.<root-domain>`.

---

## 1. Pre-Deployment Verification (Offline / Dry-Run Only)

Run these checks before touching any remote Cloudflare account:

```bash
# 1. Inspect the 3-stage deployment plan + pack all 26 official DSH bundles
cd ../aiapp-e2e
pnpm run platform:deploy --env production --preset official --dry-run --pack-bundles --json

# 2. Verify all 8 Workers pass offline `wrangler deploy --dry-run`
pnpm run verify:all-workers-dry-run --json

# 3. Verify cross-repo staging topology & readiness
cd ../aiapp-core
node scripts/audit-6repo-staging.mjs --fail-on-drift
pnpm run readiness:staging
```

---

## 2. Critical `@cloudflare/vite-plugin` Deploy Rule

5 Workers (`aiapp-auth`, `aiapp-core`, `aiapp-store`, `aiapp-domon`, `aiapp-gitcell`) use `@cloudflare/vite-plugin`, which writes `.wrangler/deploy/config.json` pointing to `dist-worker/<topLevelName>/wrangler.json`.

Always rebuild with `CLOUDFLARE_ENV=<env>` and verify the redirected target BEFORE deploying:

```bash
CLOUDFLARE_ENV=production pnpm run worker:build
# Verified by setup-deploy.mjs -> verifyViteRedirectedConfig(workerDir, expectedWorkerName, bindings)
pnpm exec wrangler deploy
```

For non-Vite Workers (`aiapp-dsh`, `aiapp-comfyui`, `aiapp-vivari`):

```bash
pnpm exec wrangler deploy --config wrangler.jsonc --env <staging|production>
```

---

## 3. Strict 3-Stage Provisioning, Store Publication & Deploy Order

Bootstrap each Worker's D1/R2/KV resources and patch placeholder IDs idempotently via `aiapp-core/scripts/setup-deploy.mjs`:

```bash
# Inspect plan without remote writes (default --dry-run)
node ../aiapp-core/scripts/setup-deploy.mjs --worker-dir <dir> --env production --preset official --json

# Provision D1/R2/KV, patch wrangler.jsonc placeholders, and run remote D1 migrations
# (Automatically dispatches `wrangler d1 migrations apply` for numbered migrations like core/auth/gitcell,
#  idempotent `wrangler d1 execute --file src/schema.sql` ONLY on empty D1 for store, and runtime-auto for domon/comfyui)
node ../aiapp-core/scripts/setup-deploy.mjs --worker-dir <dir> --env production --preset official --apply
```

### Stage 1 — Foundation Services
1. **`aiapp-auth`** (`packages/auth-worker`) — OAuth2/PKCE & SSO issuer (`https://auth.domon.ai`)
2. **`aiapp-core`** (`.`) — Hosted catalog & Service Binding host dispatch runtime
3. **`aiapp-store`** (`packages/store-worker`) — Catalog D1 (`DATABASE`), `BUNDLE_ARTIFACTS` R2, and review queue

### Stage 2 — Official DSH Bundles -> Store Approval -> `domon_preinstalled_plugins` D1 Seed
Publish official bundles strictly in dependency order after Stage 1 is healthy:

1. Build & pack Domon's first-party DSH bundles:
   ```bash
   cd ../aiapp-domon
   node scripts/pack-domon-bundles.mjs
   ```
2. Pack, publish & approve all official bundles (`@aiapp-run/dsh-auth`, `@domon-ai/dsh-*`, `@aiapp-comfyui/dsh-bundle`, `@aiapp-vivari/dsh-bundle`, `@gitcell-dev/dsh-bundle`) using an authenticated publisher + reviewer session:
   ```bash
   cd ../aiapp-store
   pnpm run publish:bundles --store-origin https://store.aiapp.run \
     --publisher-cookie "store_session=<PUBLISHER_COOKIE>" \
     --reviewer-cookie "store_session=<REVIEWER_COOKIE>" \
     --package-dir ../aiapp-auth/packages/dsh-auth \
     --manifest ../aiapp-domon/dist/domon-dsh-bundles/manifest.json \
     --package-dir ../aiapp-comfyui/packages/comfyui-dsh-bundle \
     --package-dir ../aiapp-vivari/packages/vivari-dsh-bundle \
     --package-dir ../aiapp-gitcell/packages/gitcell-dsh-bundle \
     --auto-approve --out-preinstalled ../aiapp-domon/dist/domon-dsh-bundles/preinstalled-plugins.json
   ```
3. Seed `domon_preinstalled_plugins` in `domon-site` D1 (`SESSION_DB`) idempotently:
   ```bash
   cd ../aiapp-domon
   pnpm run seed:preinstalled --env production \
     --input dist/domon-dsh-bundles/preinstalled-plugins.json --apply
   ```

### Stage 3 — App & Shell Workers
Deploy after Stage 2 bundles and preinstalled records exist:
1. **`aiapp-comfyui`** (`.`)
2. **`aiapp-vivari`** (`.`)
3. **`aiapp-gitcell`** (`apps/worker`)
4. **`aiapp-dsh`** (`apps/dsh-site`) — pass `--var DSH_SSO_VERIFY_URL:https://auth.domon.ai/api/auth/get-session` on official production deploy (keeps `aiapp-dsh` source brand-neutral while binding to `auth.domon.ai`)
5. **`aiapp-domon`** (`apps/domon-site`)

---

## 4. Required Secrets Checklist (`wrangler secret put`)

| Worker | Required Secrets |
| :--- | :--- |
| `aiapp-auth` | `BETTER_AUTH_SECRET`, `STORE_OAUTH_CLIENT_SECRET`, `DSH_OAUTH_CLIENT_SECRET`, `GITCELL_OAUTH_CLIENT_SECRET`, `COMFYUI_OAUTH_CLIENT_SECRET` |
| `aiapp-store` | `STORE_SSO_CLIENT_SECRET`, `STORE_REVIEWER_SUBJECTS`, `STORE_BILLING_WEBHOOK_SECRET`, `STORE_GITCELL_WEBHOOK_SECRET`, `STORE_REPORT_IP_SALT`, `STORE_PACKAGE_SIGNING_KEYS` (optional until signing enforced) |
| `aiapp-domon` | `SESSION_SIGNING_SECRET`, `DOMON_STORE_BILLING_WEBHOOK_SECRET`, `DOMON_AIAPP_AUTH_CLIENT_SECRET`, `DOMON_STRIPE_WEBHOOK_SECRET` (when Stripe enabled) |
| `aiapp-gitcell` | `GIT_TOKEN`, `GITCELL_SESSION_SECRET`, `GITCELL_OAUTH_CLIENT_SECRET`, `MIRROR_ALLOWED_HOST_LIST`, `MIRROR_CREDENTIAL_KEY`, `BUNDLE_SIGNING_SECRET`, `MAIL_PROVIDER_API_KEY`, `MAIL_SMTP_PASSWORD`, `MAIL_INBOUND_SECRET` |
| `aiapp-comfyui` | `COMFYUI_SSO_CLIENT_SECRET`, `COMFYUI_SESSION_SECRET` |
