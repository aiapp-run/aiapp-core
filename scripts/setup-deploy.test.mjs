import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseD1TableCount,
  patchWranglerPlaceholderIds,
  planWorkerDeploy,
  verifyViteRedirectedConfig,
} from './setup-deploy.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = path.resolve(REPO_ROOT, '..');

const ALL_WORKER_DIRS = [
  { id: 'auth', dir: path.join(WORKSPACE_ROOT, 'aiapp-auth', 'packages', 'auth-worker') },
  { id: 'core', dir: REPO_ROOT },
  { id: 'store', dir: path.join(WORKSPACE_ROOT, 'aiapp-store', 'packages', 'store-worker') },
  { id: 'dsh', dir: path.join(WORKSPACE_ROOT, 'aiapp-dsh', 'apps', 'dsh-site') },
  { id: 'domon', dir: path.join(WORKSPACE_ROOT, 'aiapp-domon', 'apps', 'domon-site') },
  { id: 'comfyui', dir: path.join(WORKSPACE_ROOT, 'aiapp-comfyui') },
  { id: 'vivari', dir: path.join(WORKSPACE_ROOT, 'aiapp-vivari') },
  { id: 'gitcell', dir: path.join(WORKSPACE_ROOT, 'aiapp-gitcell', 'apps', 'worker') },
];

test('planWorkerDeploy plans all 8 worker repos for staging and production', () => {
  for (const env of ['staging', 'production']) {
    for (const worker of ALL_WORKER_DIRS) {
      const plan = planWorkerDeploy({
        workerDir: worker.dir,
        env,
        preset: 'official',
      });
      assert.equal(plan.env, env);
      assert.ok(plan.workerName.length > 0, `${worker.id} missing workerName`);
      assert.ok(plan.buildAndDeploySteps.length > 0, `${worker.id} missing deploy steps`);
      if (plan.hasVitePlugin) {
        assert.ok(
          plan.buildAndDeploySteps[0].includes(`CLOUDFLARE_ENV=${env}`),
          `${worker.id} Vite build must set CLOUDFLARE_ENV=${env}`,
        );
      }
      const varsSerialized = JSON.stringify(plan.vars);
      assert.equal(varsSerialized.includes('example.com'), false, `${worker.id} (${env}) leaked example.com: ${varsSerialized}`);
    }
  }

  const storeProd = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'store').dir,
    env: 'production',
    preset: 'official',
  });
  assert.equal(storeProd.hasVitePlugin, true);
  assert.ok(storeProd.resources.r2.some((r) => r.binding === 'BUNDLE_ARTIFACTS'));
  assert.equal(storeProd.resources.d1[0].migrationStrategy, 'schema-sql-execute');

  const coreProd = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'core').dir,
    env: 'production',
    preset: 'official',
  });
  assert.equal(coreProd.resources.d1[0].migrationStrategy, 'wrangler-migrations');

  const domonProd = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'domon').dir,
    env: 'production',
    preset: 'official',
  });
  assert.equal(domonProd.hasVitePlugin, true);
  assert.ok(domonProd.resources.d1.some((d) => d.binding === 'SESSION_DB'));
  assert.equal(domonProd.resources.d1[0].migrationStrategy, 'runtime-auto');
  assert.equal(domonProd.vars.AIAPP_AUTH_ISSUER, 'https://auth.domon.ai');

  const gitcellProd = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'gitcell').dir,
    env: 'production',
    preset: 'official',
  });
  assert.equal(gitcellProd.vars.AIAPP_AUTH_ISSUER, 'https://auth.domon.ai');

  const dshProd = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'dsh').dir,
    env: 'production',
    preset: 'official',
  });
  assert.equal(dshProd.vars.DSH_SSO_VERIFY_URL, 'https://auth.domon.ai/api/auth/get-session');
  assert.equal(
    dshProd.buildAndDeploySteps[0],
    'pnpm exec wrangler deploy --config wrangler.jsonc --env production',
  );

  const dshCustomIssuer = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'dsh').dir,
    env: 'production',
    preset: 'official',
    authIssuer: 'https://auth-custom.domon.ai',
  });
  assert.ok(
    dshCustomIssuer.buildAndDeploySteps[0].includes('--var DSH_SSO_VERIFY_URL:https://auth-custom.domon.ai/api/auth/get-session'),
    `dsh deploy step must override DSH_SSO_VERIFY_URL when authIssuer differs: ${dshCustomIssuer.buildAndDeploySteps[0]}`,
  );
});

test('self-host preset rewrites official origins cleanly across all 8 repos', () => {
  for (const worker of ALL_WORKER_DIRS) {
    const plan = planWorkerDeploy({
      workerDir: worker.dir,
      env: 'production',
      preset: 'self-host',
      domain: 'acme.example',
    });
    assert.equal(plan.authIssuer, 'https://auth.acme.example');
    const serialized = JSON.stringify(plan.vars);
    assert.equal(serialized.includes('domon.ai'), false, `${worker.id} leaked domon.ai: ${serialized}`);
    assert.equal(serialized.includes('aiapp.run'), false, `${worker.id} leaked aiapp.run: ${serialized}`);
    assert.equal(serialized.includes('example.com'), false, `${worker.id} leaked example.com: ${serialized}`);
  }

  const authSelfHost = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'auth').dir,
    env: 'production',
    preset: 'self-host',
    domain: 'acme.example',
  });
  assert.equal(authSelfHost.vars.STORE_OAUTH_CALLBACKS, 'https://store.acme.example/auth/callback');
  assert.equal(
    authSelfHost.vars.DSH_OAUTH_CALLBACKS,
    'https://app.acme.example/auth/callback,https://dsh.acme.example/auth/callback',
  );
  assert.equal(authSelfHost.vars.GITCELL_OAUTH_CALLBACKS, 'https://git.acme.example/user/oauth2/app-git/callback');
  assert.equal(authSelfHost.vars.COMFYUI_OAUTH_CALLBACKS, 'https://comfyui.acme.example/auth/callback');

  const dshSelfHost = planWorkerDeploy({
    workerDir: ALL_WORKER_DIRS.find((w) => w.id === 'dsh').dir,
    env: 'production',
    preset: 'self-host',
    domain: 'acme.example',
  });
  assert.ok(
    dshSelfHost.buildAndDeploySteps[0].includes('--var DSH_SSO_VERIFY_URL:https://auth.acme.example/api/auth/get-session'),
  );
});

test('parseD1TableCount parses empty/populated D1 counts and fails closed on malformed output', () => {
  assert.equal(parseD1TableCount([{ results: [{ cnt: 0 }] }]), 0);
  assert.equal(parseD1TableCount([{ results: [{ cnt: 18 }] }]), 18);
  assert.throws(() => parseD1TableCount([]), /expected non-empty array/);
  assert.throws(() => parseD1TableCount([{ results: [{ cnt: -1 }] }]), /table count/);
});

test('patchWranglerPlaceholderIds is scoped per database_name/binding and strictly idempotent', () => {
  const sample = JSON.stringify(
    {
      d1_databases: [{ binding: 'DB', database_name: 'db-staging', database_id: '00000000-0000-0000-0000-000000000000' }],
      kv_namespaces: [{ binding: 'KV', id: '00000000000000000000000000000000' }],
      env: {
        production: {
          d1_databases: [{ binding: 'DB', database_name: 'db-prod', database_id: 'REPLACE_WITH_D1_DATABASE_ID' }],
          kv_namespaces: [{ binding: 'KV', id: 'REPLACE_WITH_KV_NAMESPACE_ID' }],
        },
      },
    },
    null,
    2,
  );
  const first = patchWranglerPlaceholderIds(sample, {
    d1ByDatabaseName: { 'db-staging': '11111111-2222-3333-4444-555555555555' },
    kvByBinding: { KV: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  });
  assert.equal(first.changed, true);
  assert.ok(first.text.includes('11111111-2222-3333-4444-555555555555'));
  assert.ok(first.text.includes('REPLACE_WITH_D1_DATABASE_ID'), 'prod D1 placeholder must remain untouched');
  assert.ok(first.text.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));

  const second = patchWranglerPlaceholderIds(first.text, {
    d1ByDatabaseName: { 'db-staging': '99999999-9999-9999-9999-999999999999' },
  });
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);

  const topPatched = patchWranglerPlaceholderIds(sample, {
    hasNamedEnv: false,
    kvByBinding: { KV: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  });
  assert.equal(topPatched.changed, true);
  assert.ok(topPatched.text.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
  assert.ok(topPatched.text.includes('REPLACE_WITH_KV_NAMESPACE_ID'), 'env.production KV must remain untouched');

  const prodPatched = patchWranglerPlaceholderIds(topPatched.text, {
    env: 'production',
    hasNamedEnv: true,
    kvByBinding: { KV: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
  });
  assert.equal(prodPatched.changed, true);
  assert.ok(prodPatched.text.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
  assert.ok(prodPatched.text.includes('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'));

  const nestedTrap = JSON.stringify(
    {
      vars: { nested: { env: { production: { kv_namespaces: [{ binding: 'KV', id: '00000000000000000000000000000000' }] } } } },
      env: {
        staging: {
          vars: { production: { kv_namespaces: [{ binding: 'KV', id: '00000000000000000000000000000000' }] } },
        },
        production: {
          kv_namespaces: [{ binding: 'KV', id: 'REPLACE_WITH_KV_NAMESPACE_ID' }],
        },
      },
    },
    null,
    2,
  );
  const trapPatched = patchWranglerPlaceholderIds(nestedTrap, {
    env: 'production',
    hasNamedEnv: true,
    kvByBinding: { KV: 'cccccccccccccccccccccccccccccccc' },
  });
  assert.equal(trapPatched.changed, true);
  const parsedTrap = JSON.parse(trapPatched.text);
  assert.equal(parsedTrap.vars.nested.env.production.kv_namespaces[0].id, '00000000000000000000000000000000');
  assert.equal(parsedTrap.env.staging.vars.production.kv_namespaces[0].id, '00000000000000000000000000000000');
  assert.equal(parsedTrap.env.production.kv_namespaces[0].id, 'cccccccccccccccccccccccccccccccc');
});

test('verifyViteRedirectedConfig catches stale staging redirect and passes on matching production config', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'aiapp-vite-redirect-'));
  try {
    const deployDir = path.join(scratch, '.wrangler', 'deploy');
    const distDir = path.join(scratch, 'dist-worker', 'aiapp_store_worker_staging');
    mkdirSync(deployDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    writeFileSync(
      path.join(deployDir, 'config.json'),
      JSON.stringify({ configPath: '../../dist-worker/aiapp_store_worker_staging/wrangler.json' }),
      'utf8',
    );
    writeFileSync(
      path.join(distDir, 'wrangler.json'),
      JSON.stringify({
        name: 'aiapp-store-worker-staging',
        d1_databases: [{ binding: 'DATABASE' }],
        r2_buckets: [],
      }),
      'utf8',
    );

    assert.throws(
      () => verifyViteRedirectedConfig(scratch, 'aiapp-store-worker', { d1: ['DATABASE'], r2: ['BUNDLE_ARTIFACTS'] }),
      /worker name mismatch/,
    );

    writeFileSync(
      path.join(distDir, 'wrangler.json'),
      JSON.stringify({
        name: 'aiapp-store-worker',
        d1_databases: [{ binding: 'DATABASE' }],
        r2_buckets: [{ binding: 'BUNDLE_ARTIFACTS' }],
      }),
      'utf8',
    );
    const ok = verifyViteRedirectedConfig(scratch, 'aiapp-store-worker', {
      d1: ['DATABASE'],
      r2: ['BUNDLE_ARTIFACTS'],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.workerName, 'aiapp-store-worker');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('verifyViteRedirectedConfig validates real aiapp-store production build on disk', () => {
  const storeDir = ALL_WORKER_DIRS.find((w) => w.id === 'store').dir;
  const redirectPath = path.join(storeDir, '.wrangler', 'deploy', 'config.json');
  if (!readFileSync(redirectPath, 'utf8')) return;
  const result = verifyViteRedirectedConfig(storeDir, 'aiapp-store-worker', {
    d1: ['DATABASE'],
    r2: ['BUNDLE_ARTIFACTS'],
  });
  assert.equal(result.ok, true);
});
