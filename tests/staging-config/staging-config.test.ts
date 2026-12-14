import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { ContractError } from '../../src/contracts/errors.js';
import {
  DEFAULT_STAGING_TOPOLOGY,
  DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH,
  MANAGED_OAUTH_FAMILIES,
  REQUIRED_STAGING_D1_BINDINGS,
  REQUIRED_STAGING_R2_BINDINGS,
  REQUIRED_STAGING_SECRET_ENV_KEYS,
  STAGING_REPO_IDS,
  aggregateRepoAuditVerdict,
  auditRepoConfigAgainstTopology,
  buildStagingTopologyArtifact,
  computeStagingTopologyDigest,
  evaluateStagingDeployPreflight,
  formatStagingTopologyAuditIssue,
  isOAuthClientId,
  isStagingDomain,
  loadStagingTopologyArtifact,
  loadWranglerStagingConfigFile,
  parseJsonc,
  parseStagingRuntimeEnv,
  parseStagingTopology,
  parseStagingTopologyArtifact,
  parseWranglerStagingConfig,
  resolveWranglerEnvironmentConfig,
  safeLoadStagingTopologyArtifact,
  safeParseStagingTopology,
  safeParseStagingTopologyArtifact,
  safeParseWranglerStagingConfig,
  stripJsoncCommentsAndTrailingCommas,
  summarizeStagingAuditVerdicts,
} from '../../src/control/staging-config.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const STAGING_CONFIG_PATH = path.join(REPO_ROOT, 'config', 'wrangler-staging.jsonc');

const VALID_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const VALID_D1_UUID = '935ebf6e-868b-411c-996a-4079d73120d3';

function makeProvisionedConfig(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'aiapp-core-staging',
    account_id: VALID_ACCOUNT_ID,
    main: 'dist/worker.js',
    compatibility_date: '2026-12-03',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: false,
    observability: {
      enabled: true,
      traces: { enabled: true },
    },
    routes: [{ pattern: 'staging.aiapp.run', custom_domain: true }],
    d1_databases: [
      {
        binding: 'CATALOG_DB',
        database_name: 'aiapp-core-catalog-staging',
        database_id: VALID_D1_UUID,
        migrations_dir: 'db/migrations',
      },
    ],
    r2_buckets: [
      {
        binding: 'ARTIFACTS_BUCKET',
        bucket_name: 'aiapp-core-artifacts-staging',
      },
    ],
    vars: {
      AIAPP_ENV: 'staging',
      AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
      AIAPP_RELEASE_CATALOG_MODE: 'read-only',
      AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
    },
    secrets: {
      required: [...REQUIRED_STAGING_SECRET_ENV_KEYS],
    },
    ...overrides,
  };
}

function makeValidDeployEnv(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    CLOUDFLARE_API_TOKEN: 'cf-staging-api-token-0123456789abcdef',
    CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
    AIAPP_SESSION_SECRET: 'staging-session-secret-0123456789abcdef',
    STORE_PUBLISH_IDENTITY: 'staging-ci-publisher',
    STORE_PUBLISH_TOKEN: 'staging-publish-token-0123456789abcdef',
    ...overrides,
  };
}

test.describe('staging-config: committed wrangler-staging.jsonc template & JSONC parser', () => {
  test('validates committed config/wrangler-staging.jsonc in template mode and blocks unprovisioned deploy mode', () => {
    expect(existsSync(STAGING_CONFIG_PATH)).toBe(true);

    const templateConfig = loadWranglerStagingConfigFile(STAGING_CONFIG_PATH, {
      mode: 'template',
    });
    expect(templateConfig.name).toBe('aiapp-core-staging');
    expect(templateConfig.workersDev).toBe(false);
    expect(templateConfig.observability).toEqual({ enabled: true, tracesEnabled: true });
    expect(templateConfig.d1Databases.map((d) => d.binding)).toEqual([...REQUIRED_STAGING_D1_BINDINGS]);
    expect(templateConfig.r2Buckets.map((b) => b.binding)).toEqual([...REQUIRED_STAGING_R2_BINDINGS]);
    expect(templateConfig.vars.AIAPP_ENV).toBe('staging');
    expect(templateConfig.vars.AIAPP_ALLOWED_ORIGINS).toEqual(['https://staging.aiapp.run']);
    expect(templateConfig.vars.AIAPP_RELEASE_CATALOG_MODE).toBe('read-only');
    expect(templateConfig.requiredSecrets).toEqual([...REQUIRED_STAGING_SECRET_ENV_KEYS]);

    const migrationsDir = path.join(REPO_ROOT, templateConfig.d1Databases[0].migrationsDir);
    expect(existsSync(migrationsDir)).toBe(true);
    expect(readdirSync(migrationsDir).some((file) => file.endsWith('.sql'))).toBe(true);

    expect(() => loadWranglerStagingConfigFile(STAGING_CONFIG_PATH)).toThrow(ContractError);

    const parsedRaw = parseJsonc(readFileSync(STAGING_CONFIG_PATH, 'utf8'), STAGING_CONFIG_PATH);
    const preflightTemplate = evaluateStagingDeployPreflight({
      configInput: parsedRaw,
      mode: 'template',
    });
    expect(preflightTemplate.kind).toBe('template-only');
    if (preflightTemplate.kind === 'template-only') {
      expect(preflightTemplate.pendingPlaceholders).toEqual([
        'account_id=REPLACE_WITH_STAGING_ACCOUNT_ID',
        'd1_databases[CATALOG_DB].database_id=REPLACE_WITH_STAGING_D1_DATABASE_ID',
      ]);
    }

    const preflightDeploy = evaluateStagingDeployPreflight({
      configInput: parsedRaw,
      envInput: makeValidDeployEnv(),
      mode: 'deploy',
    });
    expect(preflightDeploy.kind).toBe('blocked');
  });

  test('strips JSONC comments and trailing commas while preserving URLs inside strings', () => {
    const raw = `{
      // line comment
      "url": "https://staging.aiapp.run/path/*not-a-comment*/",
      /* block comment
         across lines */
      "list": ["a", "b",],
    }`;
    const cleaned = stripJsoncCommentsAndTrailingCommas(raw);
    expect(JSON.parse(cleaned)).toEqual({
      url: 'https://staging.aiapp.run/path/*not-a-comment*/',
      list: ['a', 'b'],
    });

    expect(() => parseJsonc('{ /* unterminated')).toThrow(ContractError);
    expect(() => parseJsonc('{ bad json }')).toThrow(ContractError);
  });
});

test.describe('staging-config: fail-closed D1, R2, vars, and runtime env validation', () => {
  test('accepts a fully provisioned staging config and runtime env', () => {
    const config = parseWranglerStagingConfig(makeProvisionedConfig());
    expect(config.accountIdIsPlaceholder).toBe(false);
    expect(config.d1Databases[0].databaseIdIsPlaceholder).toBe(false);

    const preflight = evaluateStagingDeployPreflight({
      configInput: makeProvisionedConfig(),
      envInput: makeValidDeployEnv(),
      mode: 'deploy',
    });
    expect(preflight.kind).toBe('ready');
    if (preflight.kind === 'ready') {
      expect(preflight.config.name).toBe('aiapp-core-staging');
      expect(preflight.env.CLOUDFLARE_ACCOUNT_ID).toBe(VALID_ACCOUNT_ID);
    }

    const withExtraSecret = makeProvisionedConfig({
      secrets: {
        required: [...REQUIRED_STAGING_SECRET_ENV_KEYS, 'DOMON_OIDC_CLIENT_SECRET'],
      },
    });
    const missingExtra = evaluateStagingDeployPreflight({
      configInput: withExtraSecret,
      envInput: makeValidDeployEnv(),
    });
    expect(missingExtra.kind).toBe('blocked');

    const withExtraPresent = evaluateStagingDeployPreflight({
      configInput: withExtraSecret,
      envInput: makeValidDeployEnv({
        DOMON_OIDC_CLIENT_SECRET: 'oidc-client-secret-0123456789',
      }),
    });
    expect(withExtraPresent.kind).toBe('ready');
    if (withExtraPresent.kind === 'ready') {
      expect(withExtraPresent.env.extraSecrets['DOMON_OIDC_CLIENT_SECRET']).toBe(
        'oidc-client-secret-0123456789',
      );
    }
  });

  test('fails closed on invalid Worker metadata, D1 bindings, R2 bindings, and vars boundaries', () => {
    expect(safeParseWranglerStagingConfig(null).ok).toBe(false);
    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ name: 'aiapp-core-prod' }))).toThrow(
      /include "staging"/i,
    );
    expect(() =>
      parseWranglerStagingConfig(makeProvisionedConfig({ compatibility_date: '2026-02-30' })),
    ).toThrow(ContractError);
    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ workers_dev: true }))).toThrow(
      ContractError,
    );
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({ observability: { enabled: true, traces: { enabled: false } } }),
      ),
    ).toThrow(ContractError);

    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ d1_databases: [] }))).toThrow(
      ContractError,
    );
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          d1_databases: [
            {
              binding: 'OTHER_DB',
              database_name: 'aiapp-other',
              database_id: VALID_D1_UUID,
              migrations_dir: 'db/migrations',
            },
          ],
        }),
      ),
    ).toThrow(/missing required D1 binding "CATALOG_DB"/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          d1_databases: [
            {
              binding: 'CATALOG_DB',
              database_name: 'aiapp-core-catalog-staging',
              database_id: '00000000-0000-0000-0000-000000000000',
              migrations_dir: 'db/migrations',
            },
          ],
        }),
      ),
    ).toThrow(/placeholder/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          d1_databases: [
            {
              binding: 'CATALOG_DB',
              database_name: 'aiapp-core-catalog-staging',
              database_id: VALID_D1_UUID,
              migrations_dir: '../outside',
            },
          ],
        }),
      ),
    ).toThrow(ContractError);

    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ r2_buckets: [] }))).toThrow(
      ContractError,
    );
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          r2_buckets: [
            {
              binding: 'WRONG_BUCKET',
              bucket_name: 'aiapp-core-artifacts-staging',
            },
          ],
        }),
      ),
    ).toThrow(/missing required R2 binding "ARTIFACTS_BUCKET"/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          r2_buckets: [
            {
              binding: 'ARTIFACTS_BUCKET',
              bucket_name: 'Bad_Bucket_Name',
            },
          ],
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          r2_buckets: [
            { binding: 'CATALOG_DB', bucket_name: 'aiapp-core-artifacts-staging' },
            { binding: 'ARTIFACTS_BUCKET', bucket_name: 'aiapp-core-artifacts-staging-2' },
          ],
        }),
      ),
    ).toThrow(/collides with a D1 binding/i);

    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          vars: {
            AIAPP_ENV: 'production',
            AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
            AIAPP_RELEASE_CATALOG_MODE: 'read-only',
            AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          },
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          vars: {
            AIAPP_ENV: 'staging',
            AIAPP_ALLOWED_ORIGINS: 'http://127.0.0.1:8787',
            AIAPP_RELEASE_CATALOG_MODE: 'read-only',
            AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          },
        }),
      ),
    ).toThrow(/non-loopback https origin/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          vars: {
            AIAPP_ENV: 'staging',
            AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
            AIAPP_RELEASE_CATALOG_MODE: 'read-only',
            AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
            STORE_PUBLISH_TOKEN: 'leaked-plaintext-secret',
          },
        }),
      ),
    ).toThrow(/secret-like key/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          secrets: { required: ['AIAPP_SESSION_SECRET'] },
        }),
      ),
    ).toThrow(/missing mandatory secret declaration/i);
  });

  test('fails closed on missing, placeholder, weak, or mismatched runtime environment variables', () => {
    expect(() => parseStagingRuntimeEnv(null)).toThrow(ContractError);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv({ CLOUDFLARE_API_TOKEN: undefined })),
    ).toThrow(/CLOUDFLARE_API_TOKEN/i);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv({ AIAPP_SESSION_SECRET: 'short' })),
    ).toThrow(/at least 16 characters/i);
    expect(() =>
      parseStagingRuntimeEnv(
        makeValidDeployEnv({ STORE_PUBLISH_TOKEN: 'REPLACE_WITH_REAL_TOKEN' }),
      ),
    ).toThrow(/placeholder/i);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv({ CLOUDFLARE_ACCOUNT_ID: 'not-a-hex-id' })),
    ).toThrow(ContractError);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv(), {
        expectedAccountId: 'fedcba9876543210fedcba9876543210',
      }),
    ).toThrow(/does not match wrangler account_id/i);
  });
});

test.describe('staging-config: 6-repo unified staging topology contract', () => {
  test('validates DEFAULT_STAGING_TOPOLOGY, deterministic digest, committed core config, and sync artifact', () => {
    expect(Object.keys(DEFAULT_STAGING_TOPOLOGY.repos)).toEqual([...STAGING_REPO_IDS]);
    expect(DEFAULT_STAGING_TOPOLOGY.baseDomain).toBe('aiapp.run');
    expect(DEFAULT_STAGING_TOPOLOGY.ssoIssuerOrigin).toBe('https://staging-auth.aiapp.run');
    expect(DEFAULT_STAGING_TOPOLOGY.ssoIssuerUrl).toBe('https://staging-auth.aiapp.run/api/auth');

    expect(isStagingDomain('staging.aiapp.run')).toBe(true);
    expect(isStagingDomain('staging-git.aiapp.run')).toBe(true);
    expect(isStagingDomain('store.aiapp.run')).toBe(false);
    expect(isStagingDomain('staging-dsh.dsh.invalid')).toBe(false);
    expect(isOAuthClientId('store_domon-store')).toBe(true);
    expect(isOAuthClientId('gitcell_domon-git')).toBe(true);
    expect(isOAuthClientId('unknown_client')).toBe(false);

    const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
    const roundTripped = parseStagingTopology(JSON.parse(JSON.stringify(artifact)));
    expect(computeStagingTopologyDigest(roundTripped)).toBe(artifact.topologyDigest);

    expect(() =>
      parseStagingTopology({
        ...artifact,
        topologyDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      }),
    ).toThrow(/topologyDigest/i);

    const domonOAuth = DEFAULT_STAGING_TOPOLOGY.repos.domon.oauth;
    expect(domonOAuth.kind).toBe('issuer');
    if (domonOAuth.kind === 'issuer') {
      expect(Object.keys(domonOAuth.registeredFamilies)).toEqual([...MANAGED_OAUTH_FAMILIES]);
      expect(domonOAuth.registeredFamilies.gitcell.redirectUris).toEqual([
        'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
      ]);
    }

    const coreRaw = parseJsonc(readFileSync(STAGING_CONFIG_PATH, 'utf8'), STAGING_CONFIG_PATH);
    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'core',
        configInput: coreRaw,
        mode: 'template',
      }),
    ).toEqual({
      kind: 'template-only',
      repoId: 'core',
      workerName: 'aiapp-core-staging',
      origin: 'https://staging.aiapp.run',
      pendingPlaceholders: [
        'account_id=REPLACE_WITH_STAGING_ACCOUNT_ID',
        'd1_databases[CATALOG_DB].database_id=REPLACE_WITH_STAGING_D1_DATABASE_ID',
      ],
    });
    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'core',
        configInput: coreRaw,
        mode: 'deploy',
      }).kind,
    ).toBe('drifted');

    expect(existsSync(path.join(REPO_ROOT, 'docs', 'STAGING_TOPOLOGY.md'))).toBe(true);

    if (existsSync(DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH)) {
      const loadedArtifact = loadStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH);
      expect(loadedArtifact.topologyDigest).toBe(artifact.topologyDigest);
    }
  });

  test('fails closed on cross-repo domain, OAuth redirect, CORS, binding, and secret drift', () => {
    expect(safeParseStagingTopology(null).ok).toBe(false);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          extra: DEFAULT_STAGING_TOPOLOGY.repos.core,
        },
      }),
    ).toThrow(/unknown repoId/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          store: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.store,
            primaryDomain: 'store.aiapp.run',
            domains: ['store.aiapp.run'],
            origins: ['https://store.aiapp.run'],
          },
        },
      }),
    ).toThrow(/expected staging domain/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          dsh: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.dsh,
            primaryDomain: 'staging.aiapp.run',
            primaryOrigin: 'https://staging.aiapp.run',
            domains: ['staging.aiapp.run'],
            origins: ['https://staging.aiapp.run'],
            workers: [
              {
                ...DEFAULT_STAGING_TOPOLOGY.repos.dsh.workers[0],
                domain: 'staging.aiapp.run',
                origin: 'https://staging.aiapp.run',
              },
            ],
            oauth: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.dsh.oauth,
              redirectUris: ['https://staging.aiapp.run/auth/callback'],
            },
            cors: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.dsh.cors,
              allowedOrigins: ['https://staging.aiapp.run'],
            },
          },
        },
      }),
    ).toThrow(/already owned by "core"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          comfyui: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.comfyui,
            workers: [
              {
                ...DEFAULT_STAGING_TOPOLOGY.repos.comfyui.workers[0],
                name: 'aiapp-core-staging',
              },
            ],
          },
        },
      }),
    ).toThrow(/worker "aiapp-core-staging" already owned by "core"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          gitcell: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell,
            oauth: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell.oauth,
              redirectUris: ['https://staging-git.aiapp.run/unregistered/callback'],
            },
          },
        },
      }),
    ).toThrow(/not registered on domon issuer/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          store: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.store,
            oauth: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.store.oauth,
              redirectUris: ['https://staging-dsh.aiapp.run/auth/callback'],
            },
          },
        },
      }),
    ).toThrow(/not owned by repo "store"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          comfyui: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.comfyui,
            cors: {
              kind: 'strict-allowlist',
              allowedOrigins: [
                'https://staging-comfyui.aiapp.run',
                'https://staging-unknown.aiapp.run',
              ],
              allowCredentials: true,
            },
          },
        },
      }),
    ).toThrow(/unknown staging origin/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          gitcell: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell,
            bindings: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell.bindings,
              r2: [
                {
                  binding: 'DB',
                  bucketName: 'gitcell-packs-staging',
                  required: true,
                },
              ],
            },
          },
        },
      }),
    ).toThrow(/duplicate binding "DB"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          store: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.store,
            requiredVars: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.store.requiredVars,
              STORE_SSO_CLIENT_SECRET: 'leaked',
            },
          },
        },
      }),
    ).toThrow(/secret or forbidden key/i);
  });

  test('audits all 6 repositories staging configs and detects missing bindings, placeholders, and leaks', () => {
    const validKvId = '0123456789abcdef0123456789abcdef';

    const alignedConfigs: readonly {
      readonly repoId: (typeof STAGING_REPO_IDS)[number];
      readonly configInput: Record<string, unknown>;
      readonly expectedWorker: string;
      readonly expectedOrigin: string;
    }[] = [
      {
        repoId: 'core',
        configInput: makeProvisionedConfig(),
        expectedWorker: 'aiapp-core-staging',
        expectedOrigin: 'https://staging.aiapp.run',
      },
      {
        repoId: 'store',
        configInput: {
          name: 'aiapp-store-worker-staging',
          d1_databases: [
            { binding: 'DATABASE', database_name: 'aiapp-store-db-staging', database_id: VALID_D1_UUID },
          ],
          vars: {
            SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
            STORE_SSO_CLIENT_ID: 'store_domon-store',
          },
        },
        expectedWorker: 'aiapp-store-worker-staging',
        expectedOrigin: 'https://staging-store.aiapp.run',
      },
      {
        repoId: 'dsh',
        configInput: {
          name: 'aiapp-dsh-staging',
          kv_namespaces: [{ binding: 'DSH_DRAFTS_KV', id: validKvId }],
          vars: {
            DSH_ENVIRONMENT: 'staging',
            DSH_APP_ID: 'aiapp-dsh',
            DSH_SSO_VERIFY_URL: 'https://staging-auth.aiapp.run/api/auth/get-session',
            DSH_ALLOWED_ORIGINS: 'https://staging-dsh.aiapp.run',
          },
        },
        expectedWorker: 'aiapp-dsh-staging',
        expectedOrigin: 'https://staging-dsh.aiapp.run',
      },
      {
        repoId: 'domon',
        configInput: {
          name: 'domon-auth-worker-staging',
          d1_databases: [
            { binding: 'DATABASE', database_name: 'domon-auth-db-staging', database_id: VALID_D1_UUID },
          ],
          kv_namespaces: [{ binding: 'KV', id: validKvId }],
          vars: {
            PUBLIC_BASE_URL: 'https://staging-auth.aiapp.run',
            APP_SSO_ENABLED: '1',
            STORE_OAUTH_CLIENT_SOURCES: 'domon-store',
            STORE_OAUTH_CALLBACKS: 'https://staging-store.aiapp.run/auth/callback',
            DSH_OAUTH_CLIENT_SOURCES: 'domon-dsh',
            DSH_OAUTH_CALLBACKS:
              'https://staging-dsh.aiapp.run/auth/callback,https://staging-domon.aiapp.run/auth/callback',
            GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
            GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
            COMFYUI_OAUTH_CLIENT_SOURCES: 'domon-comfyui',
            COMFYUI_OAUTH_CALLBACKS: 'https://staging-comfyui.aiapp.run/auth/callback',
          },
        },
        expectedWorker: 'domon-auth-worker-staging',
        expectedOrigin: 'https://staging-auth.aiapp.run',
      },
      {
        repoId: 'domon',
        configInput: {
          name: 'domon-site-staging',
          vars: {
            APP_ID: 'domon-site',
            ENVIRONMENT: 'staging',
            PUBLIC_BASE_URL: 'https://staging-domon.aiapp.run',
            DOMON_AUTH_ISSUER: 'https://staging-auth.aiapp.run',
          },
        },
        expectedWorker: 'domon-site-staging',
        expectedOrigin: 'https://staging-domon.aiapp.run',
      },
      {
        repoId: 'gitcell',
        configInput: {
          name: 'gitcell-staging',
          d1_databases: [
            { binding: 'DB', database_name: 'gitcell-db-staging', database_id: VALID_D1_UUID },
          ],
          r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs-staging' }],
          durable_objects: {
            bindings: [
              { name: 'REPO', class_name: 'RepoCell' },
              { name: 'REGISTRY', class_name: 'Registry' },
            ],
          },
          vars: {
            GITCELL_APP_URL: 'https://staging-git.aiapp.run',
            DOMON_ISSUER_ORIGIN: 'https://staging-auth.aiapp.run',
            GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
            GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
            GITCELL_LOCAL_DEV: 'false',
            OAUTH2_ENABLED: 'true',
          },
        },
        expectedWorker: 'gitcell-staging',
        expectedOrigin: 'https://staging-git.aiapp.run',
      },
      {
        repoId: 'comfyui',
        configInput: {
          name: 'aiapp-comfyui-worker-staging',
          d1_databases: [
            { binding: 'DATABASE', database_name: 'aiapp-comfyui-db-staging', database_id: VALID_D1_UUID },
          ],
          r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
          vars: {
            DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
            COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
            COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
            COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
          },
        },
        expectedWorker: 'aiapp-comfyui-worker-staging',
        expectedOrigin: 'https://staging-comfyui.aiapp.run',
      },
    ];

    for (const item of alignedConfigs) {
      expect(
        auditRepoConfigAgainstTopology({
          repoId: item.repoId,
          configInput: item.configInput,
          mode: 'deploy',
        }),
      ).toEqual({
        kind: 'aligned',
        repoId: item.repoId,
        workerName: item.expectedWorker,
        origin: item.expectedOrigin,
      });
    }

    const driftedStore = auditRepoConfigAgainstTopology({
      repoId: 'store',
      configInput: {
        name: 'aiapp-store-worker-staging',
        d1_databases: [],
        vars: {
          SSO_ISSUER: 'https://domon.ai/api/auth',
          STORE_SSO_CLIENT_ID: 'store_wrong',
          DOMON_SSO_CLIENT_SECRET: 'retired-leak',
        },
      },
      mode: 'deploy',
    });
    expect(driftedStore.kind).toBe('drifted');
    if (driftedStore.kind === 'drifted') {
      const kinds = driftedStore.issues.map((issue) => issue.kind);
      expect(kinds).toContain('missing-binding');
      expect(kinds).toContain('forbidden-plaintext-var');
      expect(kinds).toContain('oauth-mismatch');
    }

    const driftedDsh = auditRepoConfigAgainstTopology({
      repoId: 'dsh',
      configInput: {
        name: 'aiapp-dsh-staging',
        kv_namespaces: [{ binding: 'DSH_DRAFTS_KV', id: '00000000000000000000000000000000' }],
        vars: {
          DSH_SSO_VERIFY_URL: 'https://sso-staging.dsh.invalid/verify',
          DSH_ALLOWED_ORIGINS: 'https://dsh-staging.dsh.invalid',
        },
      },
      mode: 'deploy',
    });
    expect(driftedDsh.kind).toBe('drifted');
    if (driftedDsh.kind === 'drifted') {
      const kinds = driftedDsh.issues.map((issue) => issue.kind);
      expect(kinds).toContain('invalid-config');
      expect(kinds).toContain('origin-mismatch');
      expect(kinds).toContain('oauth-mismatch');
    }

    const driftedGitcell = auditRepoConfigAgainstTopology({
      repoId: 'gitcell',
      configInput: {
        name: 'gitcell-staging',
        d1_databases: [
          { binding: 'DB', database_name: 'gitcell-db-staging', database_id: VALID_D1_UUID },
        ],
        r2_buckets: [],
        durable_objects: { bindings: [] },
        vars: {
          GITCELL_APP_URL: 'http://127.0.0.1:19620',
          DOMON_ISSUER_ORIGIN: 'http://127.0.0.1:19740',
          GITCELL_OAUTH_CALLBACKS: 'http://127.0.0.1:19620/user/oauth2/domon-git/callback',
          GITCELL_LOCAL_DEV: 'true',
        },
      },
      mode: 'deploy',
    });
    expect(driftedGitcell.kind).toBe('drifted');
    if (driftedGitcell.kind === 'drifted') {
      expect(
        driftedGitcell.issues.some(
          (issue) => issue.kind === 'missing-binding' && issue.resourceType === 'r2',
        ),
      ).toBe(true);
      expect(
        driftedGitcell.issues.some(
          (issue) => issue.kind === 'missing-binding' && issue.resourceType === 'durable-object',
        ),
      ).toBe(true);
    }

    const driftedComfy = auditRepoConfigAgainstTopology({
      repoId: 'comfyui',
      configInput: {
        name: 'aiapp-comfyui-worker-staging',
        d1_databases: [
          { binding: 'DATABASE', database_name: 'aiapp-comfyui-db-staging', database_id: VALID_D1_UUID },
        ],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
        vars: {
          DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
          COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
          COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '1',
          COMFY_QUEUE_ALLOW_INSECURE_HTTP: '1',
          SYNTHETIC_AUTH_SECRET: 'forbidden-in-staging',
        },
      },
      mode: 'deploy',
    });
    expect(driftedComfy.kind).toBe('drifted');
    if (driftedComfy.kind === 'drifted') {
      const kinds = driftedComfy.issues.map((issue) => issue.kind);
      expect(kinds).toContain('forbidden-plaintext-var');
      expect(kinds).toContain('oauth-mismatch');
      expect(kinds).toContain('invalid-config');
    }
  });

  test('loadStagingTopologyArtifact and parseStagingTopologyArtifact verify required topologyDigest and schema fail-closed', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'aiapp-topology-artifact-'));
    try {
      const validArtifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
      const validPath = path.join(tmpDir, 'staging-topology.json');
      writeFileSync(validPath, JSON.stringify(validArtifact, null, 2), 'utf8');

      const loaded = loadStagingTopologyArtifact(validPath);
      expect(loaded.topologyDigest).toBe(validArtifact.topologyDigest);
      expect(loaded.ssoIssuerUrl).toBe('https://staging-auth.aiapp.run/api/auth');
      expect(safeLoadStagingTopologyArtifact(validPath).ok).toBe(true);

      const parsed = parseStagingTopologyArtifact(JSON.parse(JSON.stringify(validArtifact)));
      expect(parsed.topologyDigest).toBe(validArtifact.topologyDigest);
      expect(safeParseStagingTopologyArtifact(validArtifact).ok).toBe(true);

      const missingDigestPath = path.join(tmpDir, 'missing-digest.json');
      writeFileSync(missingDigestPath, JSON.stringify(DEFAULT_STAGING_TOPOLOGY), 'utf8');
      expect(() => loadStagingTopologyArtifact(missingDigestPath)).toThrow(/topologyDigest/i);
      expect(safeParseStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY).ok).toBe(false);

      const tamperedPath = path.join(tmpDir, 'tampered.json');
      writeFileSync(
        tamperedPath,
        JSON.stringify({
          ...validArtifact,
          topologyDigest: `sha256:${'f'.repeat(64)}`,
        }),
        'utf8',
      );
      expect(() => loadStagingTopologyArtifact(tamperedPath)).toThrow(/topologyDigest/i);
      expect(safeLoadStagingTopologyArtifact(tamperedPath).ok).toBe(false);

      const mutatedPayloadPath = path.join(tmpDir, 'mutated-payload.json');
      writeFileSync(
        mutatedPayloadPath,
        JSON.stringify({
          ...validArtifact,
          repos: {
            ...validArtifact.repos,
            dsh: {
              ...validArtifact.repos.dsh,
              repoName: 'mutated-dsh-name',
            },
          },
        }),
        'utf8',
      );
      expect(() => loadStagingTopologyArtifact(mutatedPayloadPath)).toThrow(/topologyDigest/i);

      const invalidJsonPath = path.join(tmpDir, 'bad.json');
      writeFileSync(invalidJsonPath, '{ not json', 'utf8');
      expect(() => loadStagingTopologyArtifact(invalidJsonPath)).toThrow(ContractError);

      expect(() => loadStagingTopologyArtifact(path.join(tmpDir, 'does-not-exist.json'))).toThrow(
        ContractError,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('distinguishes template-only from aligned and drifted across real 6-repo wrangler shapes including domon dual workers', () => {
    const domonAuthWorkerName = DEFAULT_STAGING_TOPOLOGY.repos.domon.workers[0].name;
    const domonSiteWorkerName = DEFAULT_STAGING_TOPOLOGY.repos.domon.workers[1]?.name;
    expect(domonSiteWorkerName).toBe('domon-site-staging');

    const dshTemplateVerdict = auditRepoConfigAgainstTopology({
      repoId: 'dsh',
      configInput: {
        name: 'aiapp-dsh-staging',
        kv_namespaces: [
          {
            binding: 'DSH_DRAFTS_KV',
            id: '00000000000000000000000000000000',
            preview_id: '00000000000000000000000000000000',
          },
        ],
        vars: {
          DSH_ENVIRONMENT: 'staging',
          DSH_APP_ID: 'aiapp-dsh',
          DSH_SSO_VERIFY_URL: 'https://staging-auth.aiapp.run/api/auth/get-session',
          DSH_ALLOWED_ORIGINS: 'https://staging-dsh.aiapp.run',
        },
      },
      mode: 'template',
    });
    expect(dshTemplateVerdict).toEqual({
      kind: 'template-only',
      repoId: 'dsh',
      workerName: 'aiapp-dsh-staging',
      origin: 'https://staging-dsh.aiapp.run',
      pendingPlaceholders: ['kv_namespaces[DSH_DRAFTS_KV].id=00000000000000000000000000000000'],
    });

    const malformedIdInTemplate = auditRepoConfigAgainstTopology({
      repoId: 'dsh',
      configInput: {
        name: 'aiapp-dsh-staging',
        kv_namespaces: [{ binding: 'DSH_DRAFTS_KV', id: 'not-a-valid-kv-id' }],
        vars: {
          DSH_ENVIRONMENT: 'staging',
          DSH_APP_ID: 'aiapp-dsh',
          DSH_SSO_VERIFY_URL: 'https://staging-auth.aiapp.run/api/auth/get-session',
          DSH_ALLOWED_ORIGINS: 'https://staging-dsh.aiapp.run',
        },
      },
      mode: 'template',
    });
    expect(malformedIdInTemplate.kind).toBe('drifted');

    const storeWithEnvMissingSecrets = auditRepoConfigAgainstTopology({
      repoId: 'store',
      configInput: {
        name: 'aiapp-store-worker-staging',
        account_id: VALID_ACCOUNT_ID,
        routes: [{ pattern: 'staging-store.aiapp.run', custom_domain: true }],
        d1_databases: [
          {
            binding: 'DATABASE',
            database_name: 'aiapp-store-db-staging',
            database_id: VALID_D1_UUID,
          },
        ],
        vars: {
          SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          STORE_SSO_CLIENT_ID: 'store_domon-store',
          STORE_SESSION_TTL_SECONDS: '604800',
        },
      },
      envInput: {},
      mode: 'template',
    });
    expect(storeWithEnvMissingSecrets.kind).toBe('template-only');
    if (storeWithEnvMissingSecrets.kind === 'template-only') {
      expect(storeWithEnvMissingSecrets.pendingPlaceholders).toEqual([
        'secret:STORE_SSO_CLIENT_SECRET',
        'secret:STORE_REPORT_IP_SALT',
      ]);
    }

    const storeWithProdRoute = auditRepoConfigAgainstTopology({
      repoId: 'store',
      configInput: {
        name: 'aiapp-store-worker-staging',
        account_id: VALID_ACCOUNT_ID,
        routes: [
          { pattern: 'store.aiapp.run', custom_domain: true },
          { pattern: 'aiapp.run', custom_domain: true },
        ],
        d1_databases: [
          {
            binding: 'DATABASE',
            database_name: 'aiapp-store-db',
            database_id: VALID_D1_UUID,
          },
        ],
        vars: {
          SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          STORE_SSO_CLIENT_ID: 'store_domon-store',
        },
      },
      mode: 'template',
    });
    expect(storeWithProdRoute.kind).toBe('drifted');
    if (storeWithProdRoute.kind === 'drifted') {
      const details = storeWithProdRoute.issues.map(formatStagingTopologyAuditIssue);
      expect(details.some((d) => d.includes('store.aiapp.run'))).toBe(true);
      expect(details.some((d) => d.includes('aiapp-store-db-staging'))).toBe(true);
    }

    const domonAuthRealLocalDrift = auditRepoConfigAgainstTopology({
      repoId: 'domon',
      workerName: domonAuthWorkerName,
      configInput: {
        name: 'domon-auth-worker',
        d1_databases: [
          {
            binding: 'DATABASE',
            database_name: 'domon-auth-db',
            database_id: '00000000-0000-0000-0000-000000000000',
          },
        ],
        kv_namespaces: [{ binding: 'KV', id: '00000000000000000000000000000000' }],
        vars: {
          PUBLIC_BASE_URL: 'http://127.0.0.1:19740',
          APP_SSO_ENABLED: '1',
          STORE_OAUTH_CLIENT_SOURCES: 'domon-store',
          DSH_OAUTH_CLIENT_SOURCES: 'domon-dsh',
          GITCELL_OAUTH_CLIENT_SOURCES: '',
          COMFYUI_OAUTH_CLIENT_SOURCES: '',
        },
      },
      mode: 'template',
    });
    expect(domonAuthRealLocalDrift.kind).toBe('drifted');
    if (domonAuthRealLocalDrift.kind === 'drifted') {
      const formatted = domonAuthRealLocalDrift.issues.map(formatStagingTopologyAuditIssue);
      expect(formatted.some((d) => d.includes('domon-auth-worker-staging'))).toBe(true);
      expect(formatted.some((d) => d.includes('domon-auth-db-staging'))).toBe(true);
      expect(formatted.some((d) => d.includes('PUBLIC_BASE_URL'))).toBe(true);
      expect(formatted.some((d) => d.includes('GITCELL_OAUTH_CLIENT_SOURCES'))).toBe(true);
      expect(formatted.some((d) => d.includes('COMFYUI_OAUTH_CLIENT_SOURCES'))).toBe(true);
      expect(formatted.some((d) => d.includes('STORE_OAUTH_CALLBACKS'))).toBe(true);
    }

    const domonSiteRealLocalDrift = auditRepoConfigAgainstTopology({
      repoId: 'domon',
      workerName: domonSiteWorkerName,
      configInput: {
        name: 'domon-site',
        vars: {
          APP_ID: 'domon-site',
          ENVIRONMENT: 'local',
          PUBLIC_BASE_URL: 'http://127.0.0.1:19750',
          DOMON_AUTH_ISSUER: 'http://127.0.0.1:19740',
        },
      },
      mode: 'template',
    });
    expect(domonSiteRealLocalDrift.kind).toBe('drifted');
    if (domonSiteRealLocalDrift.kind === 'drifted') {
      expect(
        domonSiteRealLocalDrift.issues.some((issue) => issue.kind === 'missing-binding'),
      ).toBe(false);
      const formatted = domonSiteRealLocalDrift.issues.map(formatStagingTopologyAuditIssue);
      expect(formatted.some((d) => d.includes('domon-site-staging'))).toBe(true);
      expect(formatted.some((d) => d.includes('https://staging-domon.aiapp.run'))).toBe(true);
      expect(formatted.some((d) => d.includes('ENVIRONMENT'))).toBe(true);
      expect(formatted.some((d) => d.includes('DOMON_AUTH_ISSUER'))).toBe(true);
    }

    const domonSiteInferredWithoutWorkerName = auditRepoConfigAgainstTopology({
      repoId: 'domon',
      configInput: {
        name: 'domon-site',
        vars: {
          APP_ID: 'domon-site',
          ENVIRONMENT: 'local',
          PUBLIC_BASE_URL: 'http://127.0.0.1:19750',
          DOMON_AUTH_ISSUER: 'http://127.0.0.1:19740',
        },
      },
      mode: 'template',
    });
    expect(domonSiteInferredWithoutWorkerName.kind).toBe('drifted');
    if (domonSiteInferredWithoutWorkerName.kind === 'drifted') {
      expect(
        domonSiteInferredWithoutWorkerName.issues.some((issue) => issue.kind === 'missing-binding'),
      ).toBe(false);
    }

    const gitcellBindingNameDrift = auditRepoConfigAgainstTopology({
      repoId: 'gitcell',
      configInput: {
        name: 'gitcell-staging',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'gitcell-db',
            database_id: '00000000-0000-0000-0000-000000000000',
          },
        ],
        r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs' }],
        durable_objects: {
          bindings: [
            { name: 'REPO', class_name: 'RepoCell' },
            { name: 'REGISTRY', class_name: 'Registry' },
          ],
        },
        vars: {
          GITCELL_APP_URL: 'https://staging-git.aiapp.run',
          DOMON_ISSUER_ORIGIN: 'https://staging-auth.aiapp.run',
          GITCELL_OAUTH_CLIENT_SOURCES: 'wrong-source',
          GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
          GITCELL_LOCAL_DEV: 'false',
          OAUTH2_ENABLED: 'false',
        },
      },
      mode: 'template',
    });
    expect(gitcellBindingNameDrift.kind).toBe('drifted');
    if (gitcellBindingNameDrift.kind === 'drifted') {
      const formatted = gitcellBindingNameDrift.issues.map(formatStagingTopologyAuditIssue);
      expect(formatted.some((d) => d.includes('gitcell-db-staging'))).toBe(true);
      expect(formatted.some((d) => d.includes('gitcell-packs-staging'))).toBe(true);
      expect(formatted.some((d) => d.includes('GITCELL_OAUTH_CLIENT_SOURCES'))).toBe(true);
      expect(formatted.some((d) => d.includes('OAUTH2_ENABLED'))).toBe(true);
    }

    const domonAuthWorker = DEFAULT_STAGING_TOPOLOGY.repos.domon.workers[0];
    const domonSiteWorker = DEFAULT_STAGING_TOPOLOGY.repos.domon.workers[1];
    expect(domonSiteWorker).toBeDefined();
    if (domonSiteWorker === undefined) {
      throw new Error('expected domon-site-staging worker spec');
    }
    const aggregated = aggregateRepoAuditVerdict({
      repo: DEFAULT_STAGING_TOPOLOGY.repos.domon,
      workerResults: [
        {
          repoId: 'domon',
          repoName: 'aiapp-domon',
          workerName: domonAuthWorker.name,
          role: domonAuthWorker.role,
          configPath: domonAuthWorker.configPath,
          verdict: {
            kind: 'template-only',
            repoId: 'domon',
            workerName: domonAuthWorker.name,
            origin: domonAuthWorker.origin,
            pendingPlaceholders: ['d1_databases[DATABASE].database_id=00000000-0000-0000-0000-000000000000'],
          },
        },
        {
          repoId: 'domon',
          repoName: 'aiapp-domon',
          workerName: domonSiteWorker.name,
          role: domonSiteWorker.role,
          configPath: domonSiteWorker.configPath,
          verdict: {
            kind: 'aligned',
            repoId: 'domon',
            workerName: domonSiteWorker.name,
            origin: domonSiteWorker.origin,
          },
        },
      ],
    });
    expect(aggregated.kind).toBe('template-only');
    expect(summarizeStagingAuditVerdicts([aggregated, dshTemplateVerdict, domonSiteRealLocalDrift])).toEqual({
      total: 3,
      aligned: 0,
      templateOnly: 2,
      drifted: 1,
    });
  });

  test('scripts/audit-6repo-staging.mjs audits all 6 repos read-only and separates aligned, template-only, and drifted', () => {
    test.skip(
      !existsSync(path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js')),
      'audit-6repo-staging CLI requires built dist/ build products; exercised with dist/ by check-all core-regression-suites',
    );
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'audit-6repo-staging.mjs');
    expect(existsSync(scriptPath)).toBe(true);

    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'aiapp-6repo-audit-cli-'));
    try {
      const workspaceDir = path.join(tmpRoot, 'repos');
      const writeRepoFile = (repoName: string, relPath: string, content: unknown): void => {
        const fullPath = path.join(workspaceDir, repoName, relPath);
        mkdirSync(path.dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
      };

      writeRepoFile('aiapp-core', 'config/wrangler-staging.jsonc', parseJsonc(readFileSync(STAGING_CONFIG_PATH, 'utf8'), STAGING_CONFIG_PATH));
      writeRepoFile('aiapp-store', 'packages/store-worker/wrangler.jsonc', {
        name: 'aiapp-store-worker-staging',
        account_id: VALID_ACCOUNT_ID,
        routes: [{ pattern: 'staging-store.aiapp.run', custom_domain: true }],
        d1_databases: [
          {
            binding: 'DATABASE',
            database_name: 'aiapp-store-db-staging',
            database_id: VALID_D1_UUID,
          },
        ],
        vars: {
          SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          STORE_SSO_CLIENT_ID: 'store_domon-store',
          STORE_SESSION_TTL_SECONDS: '604800',
        },
      });
      writeRepoFile('aiapp-dsh', 'apps/dsh-site/wrangler.jsonc', {
        name: 'aiapp-dsh-staging',
        kv_namespaces: [{ binding: 'DSH_DRAFTS_KV', id: '00000000000000000000000000000000' }],
        vars: {
          DSH_ENVIRONMENT: 'staging',
          DSH_APP_ID: 'aiapp-dsh',
          DSH_SSO_VERIFY_URL: 'https://staging-auth.aiapp.run/api/auth/get-session',
          DSH_ALLOWED_ORIGINS: 'https://staging-dsh.aiapp.run',
        },
      });
      writeRepoFile('aiapp-domon', 'packages/domon-auth-worker/wrangler.jsonc', {
        name: 'domon-auth-worker',
        d1_databases: [
          { binding: 'DATABASE', database_name: 'domon-auth-db', database_id: '00000000-0000-0000-0000-000000000000' },
        ],
        kv_namespaces: [{ binding: 'KV', id: '00000000000000000000000000000000' }],
        vars: { PUBLIC_BASE_URL: 'http://127.0.0.1:19740', APP_SSO_ENABLED: '1' },
      });
      writeRepoFile('aiapp-domon', 'apps/domon-site/wrangler.jsonc', {
        name: 'domon-site',
        vars: {
          APP_ID: 'domon-site',
          ENVIRONMENT: 'local',
          PUBLIC_BASE_URL: 'http://127.0.0.1:19750',
          DOMON_AUTH_ISSUER: 'http://127.0.0.1:19740',
        },
      });
      writeRepoFile('aiapp-gitcell', 'wrangler.jsonc', {
        name: 'aiapp-gitcell',
        d1_databases: [
          { binding: 'DB', database_name: 'gitcell-db', database_id: '00000000-0000-0000-0000-000000000000' },
        ],
        r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs' }],
        durable_objects: {
          bindings: [
            { name: 'REPO', class_name: 'RepoCell' },
            { name: 'REGISTRY', class_name: 'Registry' },
          ],
        },
        vars: {
          GITCELL_APP_URL: 'http://127.0.0.1:19620',
          DOMON_ISSUER_ORIGIN: 'http://127.0.0.1:19740',
          GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
          GITCELL_OAUTH_CALLBACKS: 'http://127.0.0.1:19620/user/oauth2/domon-git/callback',
          GITCELL_LOCAL_DEV: 'false',
          OAUTH2_ENABLED: 'true',
        },
      });
      writeRepoFile('aiapp-comfyui', 'wrangler.jsonc', {
        name: 'aiapp-comfyui-worker',
        d1_databases: [
          { binding: 'DATABASE', database_name: 'aiapp-comfyui-db', database_id: '00000000-0000-0000-0000-000000000000' },
        ],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage' }],
        vars: {
          DOMON_SSO_ISSUER: '',
          COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
          COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
          COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
        },
      });

      const snapshotTree = (dir: string): string => {
        const entries: string[] = [];
        const walk = (cur: string): void => {
          for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          )) {
            const abs = path.join(cur, entry.name);
            const rel = path.relative(dir, abs);
            if (entry.isDirectory()) {
              entries.push(`D:${rel}`);
              walk(abs);
            } else {
              entries.push(`F:${rel}:${readFileSync(abs, 'utf8')}`);
            }
          }
        };
        walk(dir);
        return entries.join('\n');
      };
      const beforeSnapshot = snapshotTree(workspaceDir);

      const artifactPath = path.join(tmpRoot, 'staging-topology.json');
      writeFileSync(
        artifactPath,
        JSON.stringify(buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY), null, 2),
        'utf8',
      );

      const run = spawnSync(
        process.execPath,
        [scriptPath, '--json', '--workspace-dir', workspaceDir, '--topology', artifactPath],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(run.status).toBe(0);
      const report = JSON.parse(run.stdout);
      expect(report.mode).toBe('template');
      expect(report.topologySource).toBe('artifact-file');
      expect(report.repos.core.verdict.kind).toBe('template-only');
      expect(report.repos.store.verdict.kind).toBe('aligned');
      expect(report.repos.dsh.verdict.kind).toBe('template-only');
      expect(report.repos.domon.verdict.kind).toBe('drifted');
      expect(report.repos.domon.workers).toHaveLength(2);
      expect(report.repos.gitcell.verdict.kind).toBe('drifted');
      expect(report.repos.comfyui.verdict.kind).toBe('drifted');
      expect(report.summary.repos).toEqual({
        total: 6,
        aligned: 1,
        templateOnly: 2,
        drifted: 3,
      });
      expect(report.summary.workers).toEqual({
        total: 7,
        aligned: 1,
        templateOnly: 2,
        drifted: 4,
      });

      const strictRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--json',
          '--fail-on-drift',
          '--workspace-dir',
          workspaceDir,
          '--topology',
          artifactPath,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(strictRun.status).toBe(1);

      const defaultTopoRun = spawnSync(
        process.execPath,
        [scriptPath, '--json', '--use-default-topology', '--workspace-dir', workspaceDir],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(defaultTopoRun.status).toBe(0);
      expect(JSON.parse(defaultTopoRun.stdout).topologySource).toBe('default-builtin');

      const tamperedArtifactPath = path.join(tmpRoot, 'tampered.json');
      writeFileSync(
        tamperedArtifactPath,
        JSON.stringify({
          ...buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY),
          topologyDigest: `sha256:${'0'.repeat(64)}`,
        }),
        'utf8',
      );
      const tamperedRun = spawnSync(
        process.execPath,
        [scriptPath, '--json', '--workspace-dir', workspaceDir, '--topology', tamperedArtifactPath],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(tamperedRun.status).not.toBe(0);
      expect(tamperedRun.stderr).toMatch(/topologyDigest/i);

      expect(snapshotTree(workspaceDir)).toBe(beforeSnapshot);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('audits real aiapp-gitcell and aiapp-comfyui wrangler.jsonc with env.staging blocks without false drift', () => {
    const resolveSiblingWorkspaceDir = (): string | null => {
      const directParent = path.resolve(REPO_ROOT, '..');
      if (existsSync(path.join(directParent, 'aiapp-gitcell', 'wrangler.jsonc'))) {
        return directParent;
      }
      const dotGitPath = path.join(REPO_ROOT, '.git');
      if (!existsSync(dotGitPath) || !statSync(dotGitPath).isFile()) {
        return null;
      }
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, 'utf8'));
      if (!match?.[1]) {
        return null;
      }
      const gitDir = path.resolve(REPO_ROOT, match[1].trim());
      const commonDirFile = path.join(gitDir, 'commondir');
      if (existsSync(commonDirFile)) {
        const commonDir = path.resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim());
        if (path.basename(commonDir) === '.git') {
          const mainParent = path.resolve(path.dirname(commonDir), '..');
          if (existsSync(path.join(mainParent, 'aiapp-gitcell', 'wrangler.jsonc'))) {
            return mainParent;
          }
        }
      }
      return null;
    };

    const siblingWorkspace = resolveSiblingWorkspaceDir();
    const gitcellPath =
      siblingWorkspace !== null
        ? path.join(siblingWorkspace, 'aiapp-gitcell', 'wrangler.jsonc')
        : null;
    const comfyuiPath =
      siblingWorkspace !== null
        ? path.join(siblingWorkspace, 'aiapp-comfyui', 'wrangler.jsonc')
        : null;

    const gitcellRaw =
      gitcellPath !== null && existsSync(gitcellPath)
        ? parseJsonc(readFileSync(gitcellPath, 'utf8'), gitcellPath)
        : {
            name: 'aiapp-gitcell',
            main: 'src/backend/worker.ts',
            compatibility_date: '2026-10-23',
            compatibility_flags: ['nodejs_compat'],
            vars: {
              GITCELL_APP_URL: 'http://127.0.0.1:19620',
              CF_GITEA_PINNED_COMMIT: '36069209b551c287900c0c3d4cf19c766af14c57',
              DOMON_ISSUER_ORIGIN: 'http://127.0.0.1:19740',
              GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
              GITCELL_OAUTH_CALLBACKS: 'http://127.0.0.1:19620/user/oauth2/domon-git/callback',
              GITCELL_LOCAL_DEV: 'false',
              REQUIRE_SIGNIN_VIEW: 'false',
              OAUTH2_ENABLED: 'true',
            },
            d1_databases: [
              {
                binding: 'DB',
                database_name: 'gitcell-db',
                database_id: '00000000-0000-0000-0000-000000000000',
              },
            ],
            r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs' }],
            durable_objects: {
              bindings: [
                { name: 'REPO', class_name: 'RepoCell' },
                { name: 'REGISTRY', class_name: 'Registry' },
              ],
            },
            migrations: [{ tag: 'v1', new_sqlite_classes: ['RepoCell', 'Registry'] }],
            env: {
              staging: {
                name: 'gitcell-staging',
                workers_dev: false,
                routes: [{ pattern: 'staging-git.aiapp.run', custom_domain: true }],
                vars: {
                  GITCELL_APP_URL: 'https://staging-git.aiapp.run',
                  CF_GITEA_PINNED_COMMIT: '36069209b551c287900c0c3d4cf19c766af14c57',
                  DOMON_ISSUER_ORIGIN: 'https://staging-auth.aiapp.run',
                  GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
                  GITCELL_OAUTH_CALLBACKS:
                    'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
                  GITCELL_LOCAL_DEV: 'false',
                  REQUIRE_SIGNIN_VIEW: 'false',
                  OAUTH2_ENABLED: 'true',
                },
                d1_databases: [
                  {
                    binding: 'DB',
                    database_name: 'gitcell-db-staging',
                    database_id: '00000000-0000-0000-0000-000000000000',
                  },
                ],
                r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs-staging' }],
                durable_objects: {
                  bindings: [
                    { name: 'REPO', class_name: 'RepoCell' },
                    { name: 'REGISTRY', class_name: 'Registry' },
                  ],
                },
                secrets: {
                  required: ['GITCELL_OAUTH_CLIENT_SECRET', 'GITCELL_SESSION_SECRET'],
                },
              },
            },
          };

    const comfyuiRaw =
      comfyuiPath !== null && existsSync(comfyuiPath)
        ? parseJsonc(readFileSync(comfyuiPath, 'utf8'), comfyuiPath)
        : {
            name: 'aiapp-comfyui-worker',
            main: 'src/backend/worker.ts',
            compatibility_date: '2026-07-12',
            compatibility_flags: ['nodejs_compat'],
            observability: { enabled: true },
            d1_databases: [
              {
                binding: 'DATABASE',
                database_name: 'aiapp-comfyui-db',
                database_id: '00000000-0000-0000-0000-000000000000',
              },
            ],
            r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage' }],
            vars: {
              DOMON_SSO_ISSUER: '',
              COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
              COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
              COMFYUI_SSO_TIMEOUT_MS: '5000',
              COMFY_QUEUE_ENDPOINT: '',
              COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
              COMFY_QUEUE_TIMEOUT_MS: '15000',
            },
            env: {
              staging: {
                name: 'aiapp-comfyui-worker-staging',
                workers_dev: false,
                routes: [{ pattern: 'staging-comfyui.aiapp.run', custom_domain: true }],
                d1_databases: [
                  {
                    binding: 'DATABASE',
                    database_name: 'aiapp-comfyui-db-staging',
                    database_id: '00000000-0000-0000-0000-000000000000',
                  },
                ],
                r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
                vars: {
                  DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
                  COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
                  COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
                  COMFYUI_SSO_TIMEOUT_MS: '5000',
                  COMFY_QUEUE_ENDPOINT: '',
                  COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
                  COMFY_QUEUE_TIMEOUT_MS: '15000',
                },
              },
            },
          };

    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'gitcell',
        configInput: gitcellRaw,
        mode: 'template',
      }),
    ).toEqual({
      kind: 'template-only',
      repoId: 'gitcell',
      workerName: 'gitcell-staging',
      origin: 'https://staging-git.aiapp.run',
      pendingPlaceholders: ['d1_databases[DB].database_id=00000000-0000-0000-0000-000000000000'],
    });

    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'comfyui',
        configInput: comfyuiRaw,
        mode: 'template',
      }),
    ).toEqual({
      kind: 'template-only',
      repoId: 'comfyui',
      workerName: 'aiapp-comfyui-worker-staging',
      origin: 'https://staging-comfyui.aiapp.run',
      pendingPlaceholders: [
        'd1_databases[DATABASE].database_id=00000000-0000-0000-0000-000000000000',
      ],
    });

    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'gitcell',
        configInput: gitcellRaw,
        mode: 'deploy',
      }).kind,
    ).toBe('drifted');

    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'gitcell',
        configInput: gitcellRaw,
        mode: 'template',
        wranglerEnv: null,
      }).kind,
    ).toBe('drifted');

    const resolvedGitcell = resolveWranglerEnvironmentConfig(gitcellRaw);
    expect(resolvedGitcell['name']).toBe('gitcell-staging');
    expect(resolvedGitcell['main']).toBe('src/backend/worker.ts');
    expect(resolvedGitcell['compatibility_date']).toBe('2026-10-23');
    expect(resolvedGitcell['compatibility_flags']).toEqual(['nodejs_compat']);
    expect(resolvedGitcell['migrations']).toEqual([
      { tag: 'v1', new_sqlite_classes: ['RepoCell', 'Registry'] },
    ]);
    expect(Object.hasOwn(resolvedGitcell, 'env')).toBe(false);

    const resolvedComfyui = resolveWranglerEnvironmentConfig(comfyuiRaw);
    expect(resolvedComfyui['name']).toBe('aiapp-comfyui-worker-staging');
    expect(resolvedComfyui['main']).toBe('src/backend/worker.ts');
    expect(resolvedComfyui['compatibility_date']).toBe('2026-07-12');
    expect(resolvedComfyui['compatibility_flags']).toEqual(['nodejs_compat']);
    expect(resolvedComfyui['observability']).toEqual({ enabled: true });
    expect(Object.hasOwn(resolvedComfyui, 'env')).toBe(false);
  });

  test('resolveWranglerEnvironmentConfig enforces Cloudflare Wrangler inheritance, overrides, fallback, and fail-closed validation', () => {
    const baseConfig: Record<string, unknown> = {
      $schema: 'node_modules/wrangler/config-schema.json',
      name: 'sample-worker',
      account_id: VALID_ACCOUNT_ID,
      main: 'src/worker.ts',
      compatibility_date: '2026-12-03',
      compatibility_flags: ['nodejs_compat'],
      workers_dev: true,
      route: 'sample.aiapp.run/*',
      observability: { enabled: true },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['RepoCell'] }],
      d1_databases: [{ binding: 'DB', database_name: 'local-db', database_id: VALID_D1_UUID }],
      r2_buckets: [{ binding: 'PACKS', bucket_name: 'local-packs' }],
      kv_namespaces: [{ binding: 'KV', id: VALID_ACCOUNT_ID }],
      durable_objects: { bindings: [{ name: 'REPO', class_name: 'RepoCell' }] },
      vars: {
        LOCAL_ONLY_VAR: '1',
        SYNTHETIC_AUTH_SECRET: 'local-only-secret',
      },
      secrets: { required: ['LOCAL_SECRET'] },
      env: {
        staging: {
          name: 'sample-worker-staging',
          workers_dev: false,
          routes: [{ pattern: 'staging-sample.aiapp.run', custom_domain: true }],
          migrations: [{ tag: 'v2', new_sqlite_classes: ['RepoCell', 'Registry'] }],
          d1_databases: [
            { binding: 'DB', database_name: 'staging-db', database_id: VALID_D1_UUID },
          ],
          r2_buckets: [{ binding: 'PACKS', bucket_name: 'staging-packs' }],
          kv_namespaces: [{ binding: 'KV', id: VALID_ACCOUNT_ID }],
          durable_objects: { bindings: [{ name: 'REGISTRY', class_name: 'Registry' }] },
          vars: { APP_ENV: 'staging' },
          secrets: { required: ['STAGING_SECRET'] },
        },
        preview: {
          name: 'sample-worker-preview',
          vars: { APP_ENV: 'preview' },
        },
      },
    };
    const inputBefore = JSON.stringify(baseConfig);

    const staging = resolveWranglerEnvironmentConfig(baseConfig);
    expect(staging).toEqual({
      $schema: 'node_modules/wrangler/config-schema.json',
      name: 'sample-worker-staging',
      account_id: VALID_ACCOUNT_ID,
      main: 'src/worker.ts',
      compatibility_date: '2026-12-03',
      compatibility_flags: ['nodejs_compat'],
      workers_dev: false,
      routes: [{ pattern: 'staging-sample.aiapp.run', custom_domain: true }],
      observability: { enabled: true },
      migrations: [{ tag: 'v2', new_sqlite_classes: ['RepoCell', 'Registry'] }],
      d1_databases: [{ binding: 'DB', database_name: 'staging-db', database_id: VALID_D1_UUID }],
      r2_buckets: [{ binding: 'PACKS', bucket_name: 'staging-packs' }],
      kv_namespaces: [{ binding: 'KV', id: VALID_ACCOUNT_ID }],
      durable_objects: { bindings: [{ name: 'REGISTRY', class_name: 'Registry' }] },
      vars: { APP_ENV: 'staging' },
      secrets: { required: ['STAGING_SECRET'] },
    });
    expect(Object.hasOwn(staging, 'route')).toBe(false);
    expect(Object.hasOwn(staging, 'env')).toBe(false);
    expect(resolveWranglerEnvironmentConfig(staging)).toEqual(staging);
    expect(JSON.stringify(baseConfig)).toBe(inputBefore);

    const preview = resolveWranglerEnvironmentConfig(baseConfig, 'preview');
    expect(preview['name']).toBe('sample-worker-preview');
    expect(preview['main']).toBe('src/worker.ts');
    expect(preview['migrations']).toEqual([{ tag: 'v1', new_sqlite_classes: ['RepoCell'] }]);
    expect(preview['vars']).toEqual({ APP_ENV: 'preview' });
    expect(Object.hasOwn(preview, 'd1_databases')).toBe(false);
    expect(Object.hasOwn(preview, 'r2_buckets')).toBe(false);
    expect(Object.hasOwn(preview, 'kv_namespaces')).toBe(false);
    expect(Object.hasOwn(preview, 'durable_objects')).toBe(false);
    expect(Object.hasOwn(preview, 'secrets')).toBe(false);

    const fallbackToTopLevel = resolveWranglerEnvironmentConfig(baseConfig, 'production');
    expect(fallbackToTopLevel['name']).toBe('sample-worker');
    expect(fallbackToTopLevel['d1_databases']).toEqual(baseConfig['d1_databases']);
    expect(fallbackToTopLevel['vars']).toEqual(baseConfig['vars']);
    expect(Object.hasOwn(fallbackToTopLevel, 'env')).toBe(false);

    const coreRaw = parseJsonc(readFileSync(STAGING_CONFIG_PATH, 'utf8'), STAGING_CONFIG_PATH);
    expect(resolveWranglerEnvironmentConfig(coreRaw)).toEqual(coreRaw);

    const missingD1InStaging = auditRepoConfigAgainstTopology({
      repoId: 'comfyui',
      configInput: {
        name: 'aiapp-comfyui-worker',
        main: 'src/backend/worker.ts',
        compatibility_date: '2026-07-12',
        d1_databases: [
          {
            binding: 'DATABASE',
            database_name: 'aiapp-comfyui-db-staging',
            database_id: VALID_D1_UUID,
          },
        ],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
        vars: {
          SYNTHETIC_AUTH_SECRET: 'local-only-secret',
        },
        env: {
          staging: {
            name: 'aiapp-comfyui-worker-staging',
            workers_dev: false,
            routes: [{ pattern: 'staging-comfyui.aiapp.run', custom_domain: true }],
            r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
            vars: {
              DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
              COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
              COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
              COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
            },
          },
        },
      },
      mode: 'deploy',
    });
    expect(missingD1InStaging.kind).toBe('drifted');
    if (missingD1InStaging.kind === 'drifted') {
      expect(
        missingD1InStaging.issues.some(
          (issue) => issue.kind === 'missing-binding' && issue.resourceType === 'd1',
        ),
      ).toBe(true);
      expect(
        missingD1InStaging.issues.some((issue) => issue.kind === 'forbidden-plaintext-var'),
      ).toBe(false);
    }

    const customWranglerEnvAligned = auditRepoConfigAgainstTopology({
      repoId: 'comfyui',
      wranglerEnv: 'custom_staging',
      configInput: {
        name: 'aiapp-comfyui-worker',
        main: 'src/backend/worker.ts',
        env: {
          custom_staging: {
            name: 'aiapp-comfyui-worker-staging',
            workers_dev: false,
            routes: [{ pattern: 'staging-comfyui.aiapp.run', custom_domain: true }],
            d1_databases: [
              {
                binding: 'DATABASE',
                database_name: 'aiapp-comfyui-db-staging',
                database_id: VALID_D1_UUID,
              },
            ],
            r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
            vars: {
              DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
              COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
              COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
              COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
            },
          },
        },
      },
      mode: 'deploy',
    });
    expect(customWranglerEnvAligned).toEqual({
      kind: 'aligned',
      repoId: 'comfyui',
      workerName: 'aiapp-comfyui-worker-staging',
      origin: 'https://staging-comfyui.aiapp.run',
    });

    expect(resolveWranglerEnvironmentConfig({ name: 'ok', env: {} }, 'constructor')).toEqual({
      name: 'ok',
    });

    expect(() => resolveWranglerEnvironmentConfig(null)).toThrow(ContractError);
    expect(() => resolveWranglerEnvironmentConfig([])).toThrow(ContractError);
    expect(() => resolveWranglerEnvironmentConfig({ name: 'ok' }, '')).toThrow(ContractError);
    expect(() => resolveWranglerEnvironmentConfig({ name: 'ok' }, '__proto__')).toThrow(
      ContractError,
    );
    expect(() => resolveWranglerEnvironmentConfig({ name: 'ok', env: 'bad' })).toThrow(
      ContractError,
    );
    expect(() =>
      resolveWranglerEnvironmentConfig({ name: 'ok', env: { staging: null } }),
    ).toThrow(ContractError);
    expect(() =>
      resolveWranglerEnvironmentConfig({ name: 'ok', env: { staging: { env: {} } } }),
    ).toThrow(ContractError);

    const malformedEnvAudit = auditRepoConfigAgainstTopology({
      repoId: 'gitcell',
      configInput: { name: 'aiapp-gitcell', env: { staging: 'invalid' } },
      mode: 'template',
    });
    expect(malformedEnvAudit.kind).toBe('drifted');
    if (malformedEnvAudit.kind === 'drifted') {
      expect(malformedEnvAudit.issues[0].kind).toBe('invalid-config');
    }

    const emptyWranglerEnvAudit = auditRepoConfigAgainstTopology({
      repoId: 'gitcell',
      configInput: { name: 'gitcell-staging' },
      wranglerEnv: '',
      mode: 'template',
    });
    expect(emptyWranglerEnvAudit.kind).toBe('drifted');
    if (emptyWranglerEnvAudit.kind === 'drifted') {
      expect(emptyWranglerEnvAudit.issues[0].kind).toBe('invalid-config');
    }

    const singleRouteOverride = resolveWranglerEnvironmentConfig({
      name: 'sample',
      routes: [{ pattern: 'sample.aiapp.run', custom_domain: true }],
      env: { staging: { route: 'staging-sample.aiapp.run/*' } },
    });
    expect(singleRouteOverride['route']).toBe('staging-sample.aiapp.run/*');
    expect(Object.hasOwn(singleRouteOverride, 'routes')).toBe(false);
  });
});
