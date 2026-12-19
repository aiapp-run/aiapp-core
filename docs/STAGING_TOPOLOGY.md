# Six-repo staging topology contract

This document defines the unified Cloudflare Workers staging topology for six repositories: `aiapp-core`, `aiapp-store`, `aiapp-dsh`, `aiapp-domon`, `aiapp-gitcell`, and `aiapp-comfyui`.

Authoritative implementation and machine-readable outputs:

- TypeScript contract and validators: `src/control/staging-config.ts`
- Core Wrangler staging template: `config/wrangler-staging.jsonc`
- Six-repo read-only audit script: `scripts/audit-6repo-staging.mjs`
- Contract unit tests: `tests/staging-config/staging-config.test.ts`
- Machine-readable artifact: `/tmp/aiapp-6repo-sync/staging-topology.json`

## Domain and worker naming conventions

Every staging origin uses HTTPS under `aiapp.run` and starts with `staging.` or `staging-`. Loopback hosts (`127.0.0.1`, `localhost`, `::1`), synthetic zones (`.invalid`, `.local`), and bare production hosts (`store.aiapp.run`, `dsh.aiapp.run`, `git.aiapp.run`, `comfyui.aiapp.run`) are rejected at the parser boundary.

Every staging Worker name is lowercase alphanumeric with hyphens and contains `staging` so deployments cannot overwrite production Workers.

| Repo id | Repository | Worker name | Wrangler config | Staging domain | Staging origin |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `core` | `aiapp-core` | `aiapp-core-staging` | `config/wrangler-staging.jsonc` | `staging.aiapp.run` | `https://staging.aiapp.run` |
| `store` | `aiapp-store` | `aiapp-store-worker-staging` | `packages/store-worker/wrangler.jsonc` | `staging-store.aiapp.run` | `https://staging-store.aiapp.run` |
| `dsh` | `aiapp-dsh` | `aiapp-dsh-staging` | `apps/dsh-site/wrangler.jsonc` | `staging-dsh.aiapp.run` | `https://staging-dsh.aiapp.run` |
| `domon` | `aiapp-domon` | `aiapp-auth-staging` | `packages/auth-worker/wrangler.jsonc` | `staging-auth.aiapp.run` | `https://staging-auth.aiapp.run` |
| `domon` | `aiapp-domon` | `domon-site-staging` | `apps/domon-site/wrangler.jsonc` | `staging-domon.aiapp.run` | `https://staging-domon.aiapp.run` |
| `gitcell` | `aiapp-gitcell` | `gitcell-staging` | `wrangler.jsonc` | `staging-git.aiapp.run` | `https://staging-git.aiapp.run` |
| `comfyui` | `aiapp-comfyui` | `aiapp-comfyui-worker-staging` | `wrangler.jsonc` | `staging-comfyui.aiapp.run` | `https://staging-comfyui.aiapp.run` |

`staging-auth.aiapp.run` carries no product brand substring so `aiapp-dsh` can point `DSH_SSO_VERIFY_URL` at it while keeping its repository free of brand tokens.

## OAuth2 issuer and redirect URI alignment

`aiapp-auth-staging` is the single OAuth2 and PKCE S256 issuer for staging.

- Issuer URL: `https://staging-auth.aiapp.run/api/auth`
- RFC 8414 discovery URL: `https://staging-auth.aiapp.run/.well-known/oauth-authorization-server/api/auth`
- Token introspection URL: `https://staging-auth.aiapp.run/api/auth/oauth2/introspect`
- Session lookup URL: `https://staging-auth.aiapp.run/api/auth/get-session`

All four client families request scope `app:identity` with PKCE method `S256`. `aiapp-core` does not run a browser OAuth2 login flow; it validates sessions at the `ZA01` verifier boundary against `AIAPP_SSO_ISSUER=https://staging-auth.aiapp.run/api/auth`.

| Repo id | OAuth role | Client id | Issuer env keys (`aiapp-auth`) | Registered redirect URIs |
| :--- | :--- | :--- | :--- | :--- |
| `core` | `session-consumer` (`ZA01`) | None | None | None |
| `domon` | `issuer` | Authoritative provider | `APP_SSO_ENABLED=1`, `PUBLIC_BASE_URL=https://staging-auth.aiapp.run` | Pins all four family callback lists below |
| `store` | `client` (`store`) | `store_domon-store` | `STORE_OAUTH_CLIENT_SOURCES=domon-store`, `STORE_OAUTH_CALLBACKS` | `https://staging-store.aiapp.run/auth/callback` |
| `dsh` | `client` (`dsh`) | `dsh_domon-dsh`, `dsh_aiapp-dsh` | `DSH_OAUTH_CLIENT_SOURCES=domon-dsh,aiapp-dsh`, `DSH_OAUTH_CALLBACKS` | `https://staging-dsh.aiapp.run/auth/callback`, `https://staging-domon.aiapp.run/auth/callback` |
| `gitcell` | `client` (`gitcell`) | `gitcell_domon-git` | `GITCELL_OAUTH_CLIENT_SOURCES=domon-git`, `GITCELL_OAUTH_CALLBACKS` | `https://staging-git.aiapp.run/user/oauth2/domon-git/callback` |
| `comfyui` | `client` (`comfyui`) | `comfyui_domon-comfyui` | `COMFYUI_OAUTH_CLIENT_SOURCES=domon-comfyui`, `COMFYUI_OAUTH_CALLBACKS` | `https://staging-comfyui.aiapp.run/auth/callback` |

Cross-repo invariants enforced by `parseStagingTopology`:

1. Every client `issuerUrl` and core `AIAPP_SSO_ISSUER` equals `https://staging-auth.aiapp.run/api/auth`.
2. Every client `clientId` equals `<family>_<sourceId>`, and that `sourceId` appears in the matching family on `domon`.
3. Every client `redirectUri` belongs to that repository's own staging origins and appears in `domon`'s registered callbacks for that family.
4. No `redirectUri` appears in more than one OAuth family.

## CORS and allowed origins

Every repository must include its own `primaryOrigin` in `cors.allowedOrigins`, and every allowed origin must belong to one of the six staging repositories.

| Repo id | CORS policy kind | Credentials | Allowed origins |
| :--- | :--- | :--- | :--- |
| `core` | `strict-allowlist` | `true` | `https://staging.aiapp.run` |
| `store` | `same-site-and-public-read` (`aiapp.run`, open wildcard public read) | `true` | `https://staging-store.aiapp.run`, `https://staging-dsh.aiapp.run`, `https://staging-domon.aiapp.run`, `https://staging-git.aiapp.run`, `https://staging-comfyui.aiapp.run` |
| `dsh` | `strict-allowlist` | `true` | `https://staging-dsh.aiapp.run` |
| `domon` | `strict-allowlist` | `true` | `https://staging-auth.aiapp.run`, `https://staging-domon.aiapp.run` |
| `gitcell` | `strict-allowlist` | `true` | `https://staging-git.aiapp.run`, `https://staging-dsh.aiapp.run` |
| `comfyui` | `strict-allowlist` | `true` | `https://staging-comfyui.aiapp.run`, `https://staging-dsh.aiapp.run` |

## D1, R2, KV, Durable Objects, and secrets checklist

Cloudflare binding identifiers within a repository cannot collide across D1, R2, KV, and Durable Objects. Deploy-mode validation rejects zero UUIDs (`00000000-0000-0000-0000-000000000000`) and `REPLACE_WITH_*` placeholders. Secrets must be provisioned with `wrangler secret put` and must never appear in plaintext `vars`.

| Repo id | D1 bindings | R2 bindings | KV bindings | Durable Objects | Required secrets (min length) | Optional secrets |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `core` | `CATALOG_DB` (`aiapp-core-catalog-staging`, `db/migrations`) | `ARTIFACTS_BUCKET` (`aiapp-core-artifacts-staging`) | None | None | `AIAPP_SESSION_SECRET` (16), `STORE_PUBLISH_IDENTITY` (3), `STORE_PUBLISH_TOKEN` (16) | None |
| `store` | `DATABASE` (`aiapp-store-db-staging`, `packages/store-worker/src`) | `BUNDLE_ARTIFACTS` (`aiapp-store-bundles-staging`) | None | None | `STORE_SSO_CLIENT_SECRET` (16), `STORE_REPORT_IP_SALT` (16) | `STORE_REVIEWER_SUBJECTS` (3), `CORE_PUBLISH_APP_SECRETS_JSON` (16), `STORE_BILLING_WEBHOOK_SECRET` (16) |
| `dsh` | None | None | `DSH_DRAFTS_KV` (`aiapp-dsh-drafts-staging`) | None | None | `DSH_SSO_CLIENT_SECRET` (16) |
| `domon` | `DATABASE` (`aiapp-auth-db-staging`, `drizzle`, `aiapp-auth-staging`), `SESSION_DB` (`domon-site-db-staging`, `domon-site-staging`) | None | `KV` (`aiapp-auth-kv-staging`, `aiapp-auth-staging`) | None | `BETTER_AUTH_SECRET` (32) | `DOMON_STORE_BILLING_WEBHOOK_SECRET` (16) |
| `gitcell` | `DB` (`gitcell-db-staging`) | `REPO_PACKS` (`gitcell-packs-staging`) | None | `REPO` (`RepoCell`), `REGISTRY` (`Registry`) | `GITCELL_OAUTH_CLIENT_SECRET` (16), `GITCELL_SESSION_SECRET` (16) | None |
| `comfyui` | `DATABASE` (`aiapp-comfyui-db-staging`) | `STORAGE` (`aiapp-comfyui-storage-staging`) | None | None | `COMFYUI_SSO_CLIENT_SECRET` (16) | `COMFY_QUEUE_AUTH_TOKEN` (16) |

Deployment CI also requires `CLOUDFLARE_API_TOKEN` (min 16 chars) and `CLOUDFLARE_ACCOUNT_ID` (32 hex chars matching `account_id`).

Forbidden plaintext variables per repository:

- `core`: `AIAPP_SESSION_SECRET`, `STORE_PUBLISH_TOKEN`, `CLOUDFLARE_API_TOKEN`
- `store`: retired `DOMON_SSO_ISSUER`, `DOMON_SSO_CLIENT_ID`, `DOMON_SSO_CLIENT_SECRET`, plus local-only flags `STORE_LOCAL_REGISTRATION_ENABLED`, `STORE_LOCAL_PASSWORD_LOGIN_ENABLED`, `STORE_PILOT_ALLOW_LOOPBACK_ISSUER`
- `dsh`: `DSH_SSO_CLIENT_SECRET`
- `domon`: `BETTER_AUTH_SECRET`
- `gitcell`: `GITCELL_OAUTH_CLIENT_SECRET`, `GITCELL_SESSION_SECRET`
- `comfyui`: `COMFYUI_SSO_CLIENT_SECRET`, `COMFY_QUEUE_AUTH_TOKEN`, `SYNTHETIC_AUTH_SECRET`

## Validation entry points

Import the topology contract from `aiapp-core/control/staging-config`:

```ts
import {
  DEFAULT_STAGING_TOPOLOGY,
  DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH,
  aggregateRepoAuditVerdict,
  auditRepoConfigAgainstTopology,
  buildStagingTopologyArtifact,
  formatStagingTopologyAuditIssue,
  loadStagingTopologyArtifact,
  parseJsonc,
  parseStagingTopology,
  parseStagingTopologyArtifact,
  resolveWranglerEnvironmentConfig,
  safeLoadStagingTopologyArtifact,
  safeParseStagingTopology,
  safeParseStagingTopologyArtifact,
  summarizeStagingAuditVerdicts,
} from 'aiapp-core/control/staging-config';
```

- `parseStagingTopology(raw)` parses an `unknown` JSON object once at the boundary into `StagingTopologyContract` and checks `topologyDigest` when present.
- `parseStagingTopologyArtifact(raw)` parses an `unknown` JSON object into `StagingTopologyArtifact` and fails closed when `topologyDigest` is missing, malformed, or mismatched.
- `loadStagingTopologyArtifact(filePath)` reads a JSON artifact file from disk and validates both schema invariants and `topologyDigest` fail-closed. `safeLoadStagingTopologyArtifact(filePath)` and `safeParseStagingTopologyArtifact(raw)` return `{ ok: true, value }` or `{ ok: false, error }`.
- `buildStagingTopologyArtifact()` produces the canonical six-repo contract plus its canonical SHA-256 `topologyDigest`.
- `resolveWranglerEnvironmentConfig(configInput, envName = 'staging')` parses an `unknown` Wrangler config once at the boundary and returns the effective configuration object for `envName`. When `env[envName]` exists, inheritable top-level fields (`main`, `compatibility_date`, `compatibility_flags`, `observability`, `migrations`, `account_id`, `routes`, `workers_dev`, `name`) carry over unless overridden by `env[envName]`, while Cloudflare Wrangler non-inheritable keys (`vars`, `d1_databases`, `r2_buckets`, `kv_namespaces`, `durable_objects`, `secrets`, and other service bindings) come only from `env[envName]`. When `env[envName]` is absent, top-level fields apply as-is (as in `config/wrangler-staging.jsonc`, `store`, and `dsh`). Malformed `configInput`, `env`, `env[envName]`, nested `env`, or invalid `envName` values throw `ContractError`.
- `auditRepoConfigAgainstTopology({ repoId, configInput, mode, workerName, configPath, envInput, wranglerEnv })` resolves `configInput` through `resolveWranglerEnvironmentConfig(configInput, wranglerEnv ?? 'staging')` by default (pass `wranglerEnv: null` to audit top-level fields directly), checks the result against the topology, and returns one of three `StagingTopologyAuditVerdict` variants:
  - `aligned`: worker name, bindings (`database_name`, `bucket_name`, KV, Durable Objects), routes, OAuth client sources and callbacks, CORS origins, and non-placeholder IDs match the topology.
  - `template-only`: in `template` mode, every structural and routing rule matches the topology, and only Cloudflare resource IDs (`account_id`, D1 `database_id`, KV `id`) or optional `envInput` secrets hold recognized placeholder values listed in `pendingPlaceholders`.
  - `drifted`: one or more structural, binding, route, OAuth, origin, or plaintext-secret violations exist in `issues`. In `deploy` mode, placeholders also produce `drifted`.
- For multi-worker repositories such as `domon` (`aiapp-auth-staging` and `domon-site-staging`), pass `workerName` or `configPath` so each Worker checks only its own bindings and variables, then combine per-worker results with `aggregateRepoAuditVerdict`.

## Six-repo read-only audit script

Run `scripts/audit-6repo-staging.mjs` after building `aiapp-core` to inspect all six repositories without modifying any file on disk:

```bash
pnpm run build
node scripts/audit-6repo-staging.mjs
node scripts/audit-6repo-staging.mjs --json
node scripts/audit-6repo-staging.mjs --mode deploy --fail-on-drift
```

The script reads `/tmp/aiapp-6repo-sync/staging-topology.json` through `loadStagingTopologyArtifact` when that file exists and fails closed if its schema or `topologyDigest` is invalid. Pass `--use-default-topology` to audit against `DEFAULT_STAGING_TOPOLOGY`, `--topology <path>` to validate a specific artifact file, or `--workspace-dir <dir>` and `--repo-dir <repoId>=<dir>` to target alternate checkout directories.

Verify the contract, package exports, and committed core staging template with:

```bash
pnpm run build
pnpm run typecheck
pnpm run test:exports
pnpm exec playwright test tests/staging-config/
```
