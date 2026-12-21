import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import {
  ContractError,
  canonicalJson,
  digestOfJson,
  parseCompositionLock,
  parsePluginManifest,
  resolveComposableMountPolicy,
} from '../src/contracts/index.js';
import { D1HostedCatalogFace, type D1DatabaseLike, type D1PreparedStatementLike } from '../src/runtime/d1-catalog.js';
import {
  handleHostedServiceDispatchRequest,
  type HostedLoaderBinding,
} from '../src/runtime/hosted-dispatch.js';
import type { HostedArtifactFace, HostedCatalogFace } from '../src/runtime/hosted-entry.js';
import hostedWorker, { createHostedWorkerHandler } from '../src/runtime/hosted-worker.js';
import { mintWebSessionToken, verifyWebSessionToken } from '../src/runtime/web-session-token.js';

function sha256Digest(text: string): `sha256:${string}` {
  const hex = createHash('sha256').update(text, 'utf8').digest('hex');
  return `sha256:${hex}`;
}

function wrapSqliteD1(db: DatabaseSync): D1DatabaseLike {
  return {
    prepare(sql: string): D1PreparedStatementLike {
      const stmt = db.prepare(sql);
      let bound: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          bound = values;
          return this;
        },
        async first<T = Record<string, unknown>>() {
          const row = stmt.get(...(bound as never[])) as T | undefined;
          return row ?? null;
        },
        async all<T = Record<string, unknown>>() {
          const rows = stmt.all(...(bound as never[])) as T[];
          return { results: rows };
        },
        async run() {
          const info = stmt.run(...(bound as never[]));
          return { meta: { changes: Number(info.changes) } };
        },
      };
    },
    async batch(statements: D1PreparedStatementLike[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
    async exec(sql: string) {
      db.exec(sql);
      return {};
    },
  };
}

test('composable mount policy allows inline only for verified-composable with verified digest', () => {
  expect(
    resolveComposableMountPolicy({
      packageId: '@gitcell-dev/ui-widgets',
      trustTier: 'verified-composable',
      digestVerified: true,
    }),
  ).toEqual({
    mode: 'inline-error-boundary',
    trustTier: 'verified-composable',
    requireErrorBoundary: true,
    storagePrefix: 'aiapp:pkg:@gitcell-dev/ui-widgets:',
    cssScopePrefix: 'aiapp-pkg-gitcell-dev-ui-widgets',
  });

  expect(
    resolveComposableMountPolicy({
      packageId: '@gitcell-dev/ui-widgets',
      trustTier: 'verified-composable',
      digestVerified: false,
    }),
  ).toEqual({
    mode: 'iframe-sandbox',
    trustTier: 'sandboxed-only',
    sandboxFlags: ['allow-scripts'],
    reason: 'digest_unverified',
  });

  expect(
    resolveComposableMountPolicy({
      packageId: '@gitcell-dev/ui-widgets',
      trustTier: 'sandboxed-only',
      digestVerified: true,
    }),
  ).toEqual({
    mode: 'iframe-sandbox',
    trustTier: 'sandboxed-only',
    sandboxFlags: ['allow-scripts'],
    reason: 'trust_tier_not_verified_composable',
  });

  expect(
    resolveComposableMountPolicy({
      packageId: '@gitcell-dev/ui-widgets',
      digestVerified: true,
    }),
  ).toEqual({
    mode: 'iframe-sandbox',
    trustTier: 'sandboxed-only',
    sandboxFlags: ['allow-scripts'],
    reason: 'trust_tier_not_verified_composable',
  });

  expect(
    resolveComposableMountPolicy({
      packageId: '../bad/pkg',
      trustTier: 'verified-composable',
      digestVerified: true,
    }),
  ).toEqual({
    mode: 'iframe-sandbox',
    trustTier: 'sandboxed-only',
    sandboxFlags: ['allow-scripts'],
    reason: 'invalid_package_id',
  });
});

test('PluginManifest, buildApp, and CompositionLock round-trip trustTier and reject invalid values', async () => {
  const manifest = parsePluginManifest({
    schemaVersion: 1,
    id: 'widget-pack',
    version: '1.0.0',
    trustTier: 'verified-composable',
    exports: {
      panel: { kind: 'client', entry: './panel.js' },
    },
  });
  expect(manifest.trustTier).toBe('verified-composable');

  expect(() =>
    parsePluginManifest({
      schemaVersion: 1,
      id: 'widget-pack',
      version: '1.0.0',
      trustTier: 'privileged',
      exports: { panel: { kind: 'client', entry: './panel.js' } },
    }),
  ).toThrow(ContractError);

  const workDir = mkdtempSync(join(tmpdir(), 'aiapp-trust-tier-'));
  try {
    const pluginDir = join(workDir, 'plugins', 'widget-pack');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'widget-pack',
        version: '1.0.0',
        trustTier: 'verified-composable',
        exports: {
          shell: { kind: 'shell', entry: './index.html' },
          panel: { kind: 'client', entry: './panel.js' },
        },
      }),
    );
    writeFileSync(join(pluginDir, 'index.html'), '<!doctype html><html><body>host</body></html>\n');
    writeFileSync(join(pluginDir, 'panel.js'), 'export const panel = 1;\n');
    writeFileSync(
      join(workDir, 'app.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'host-app',
        name: 'Host App',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        plugins: [{ id: 'widget-pack', version: '1.0.0', exports: ['shell', 'panel'] }],
      }),
    );
    const outDir = join(workDir, 'dist');
    const result = await buildApp({
      appJsonPath: join(workDir, 'app.json'),
      workDir: outDir,
      pluginDirs: { 'widget-pack': pluginDir },
    });
    expect(result.lock.plugins[0]?.trustTier).toBe('verified-composable');

    const reparsed = parseCompositionLock(result.lock);
    expect(reparsed.plugins[0]?.trustTier).toBe('verified-composable');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('web-session-token signs and verifies callerKind, agentConfirmed, and agentAutoGrantSideEffects', async () => {
  const secret = 'test-secret-0123456789abcdef';
  const token = await mintWebSessionToken(
    {
      id: 'user-1',
      scopes: ['service:billing:use'],
      origin: 'https://domon.example',
      callerKind: 'agent',
      agentConfirmed: false,
      agentAutoGrantSideEffects: ['write', 'read', 'write'],
    },
    secret,
  );
  const verified = await verifyWebSessionToken(token, secret);
  expect(verified).toEqual({
    id: 'user-1',
    scopes: ['service:billing:use'],
    origin: 'https://domon.example',
    callerKind: 'agent',
    agentConfirmed: false,
    agentAutoGrantSideEffects: ['read', 'write'],
  });

  // Invalid/corrupt agent fields in payload fail closed on verify
  const [payloadB64] = token.split('.');
  const badPayloadB64 = Buffer.from(
    JSON.stringify({ id: 'user-1', scopes: [], callerKind: 'superagent' }),
    'utf8',
  ).toString('base64url');
  expect(await verifyWebSessionToken(`${badPayloadB64}.${token.split('.')[1]}`, secret)).toBeNull();
  expect(payloadB64).toBeTruthy();

  await expect(mintWebSessionToken({ id: 'user\r\n1', scopes: [] }, secret)).rejects.toThrow(/control chars/);
  await expect(mintWebSessionToken({ id: 'user-1', scopes: ['read\x00'] }, secret)).rejects.toThrow(/scope/);
});

test('handleHostedServiceDispatchRequest enforces agent sideEffect confirmation gate before loader', async () => {
  const moduleCode = 'export default { async fetch(req) { return Response.json(await req.json()); } };';
  const moduleDigest = sha256Digest(moduleCode);
  let loaderCalls = 0;

  const loader: HostedLoaderBinding = {
    async get() {
      loaderCalls += 1;
      return {
        getEntrypoint() {
          return {
            async fetch(req: Request) {
              return new Response(await req.text(), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          };
        },
      };
    },
  };

  const artifacts: HostedArtifactFace = {
    async loadArtifact(digest) {
      return digest === moduleDigest ? new TextEncoder().encode(moduleCode) : null;
    },
  };

  const catalog: HostedCatalogFace = {
    async resolveEntry() {
      return {
        status: 'ok',
        appId: 'caller-app',
        environment: 'local',
        releaseId: 'rel-1',
        canonicalOrigin: 'https://caller.example',
        publicOrigins: ['https://caller.example'],
        hostDepsRevoked: false,
        artifacts: [],
        serviceRefs: [
          { alias: 'svc-read', providerAppId: 'prov', exportName: 'api', interfaceVersion: 1, sideEffect: 'read' },
          { alias: 'svc-write', providerAppId: 'prov', exportName: 'api', interfaceVersion: 1, sideEffect: 'write' },
          { alias: 'svc-billing', providerAppId: 'prov', exportName: 'api', interfaceVersion: 1, sideEffect: 'billing' },
          { alias: 'svc-undeclared', providerAppId: 'prov', exportName: 'api', interfaceVersion: 1 },
        ],
      };
    },
    async resolveManagedService(q) {
      return {
        status: 'ok',
        providerAppId: q.providerAppId,
        environment: q.environment,
        releaseId: 'prov-rel-1',
        exportName: q.exportName,
        interfaceVersion: q.interfaceVersion,
        hostModuleDigest: moduleDigest,
        devOnly: false,
      };
    },
  };

  // 1. Agent read -> 200
  const readRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/svc-read',
    alias: 'svc-read',
    bodyText: '{"ok":true}',
    verifiedUser: { id: 'u1', scopes: [], callerKind: 'agent' },
    catalog,
    artifacts,
    loader,
  });
  expect(readRes.status).toBe(200);
  expect(readRes.headers['x-aiapp-side-effect']).toBe('read');
  expect(loaderCalls).toBe(1);

  // 2. Agent write/billing/undeclared without confirmation -> 403 agent_confirmation_required, 0 loader calls
  for (const alias of ['svc-write', 'svc-billing', 'svc-undeclared']) {
    const blocked = await handleHostedServiceDispatchRequest({
      method: 'POST',
      url: `https://caller.example/service/${alias}`,
      alias,
      bodyText: '{}',
      verifiedUser: { id: 'u1', scopes: [], callerKind: 'agent' },
      catalog,
      artifacts,
      loader,
    });
    expect(blocked.status).toBe(403);
    const body = JSON.parse(new TextDecoder().decode(blocked.body ?? new Uint8Array()));
    expect(body.code).toBe('agent_confirmation_required');
  }
  expect(loaderCalls).toBe(1);

  // 3. Scoped auto-grant allows write, still blocks billing
  const autoWrite = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/svc-write',
    alias: 'svc-write',
    bodyText: '{}',
    verifiedUser: { id: 'u1', scopes: [], callerKind: 'agent', agentAutoGrantSideEffects: ['write'] },
    catalog,
    artifacts,
    loader,
  });
  expect(autoWrite.status).toBe(200);
  expect(loaderCalls).toBe(2);

  const autoBlockedBilling = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/svc-billing',
    alias: 'svc-billing',
    bodyText: '{}',
    verifiedUser: { id: 'u1', scopes: [], callerKind: 'agent', agentAutoGrantSideEffects: ['write'] },
    catalog,
    artifacts,
    loader,
  });
  expect(autoBlockedBilling.status).toBe(403);
  expect(loaderCalls).toBe(2);

  // 4. Signed agentConfirmed: true allows billing and forwards callerKind + sideEffect to isolate envelope
  const confirmedBilling = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/svc-billing',
    alias: 'svc-billing',
    bodyText: '{"amount":10}',
    verifiedUser: { id: 'u1', scopes: [], callerKind: 'agent', agentConfirmed: true },
    catalog,
    artifacts,
    loader,
  });
  expect(confirmedBilling.status).toBe(200);
  const envelope = JSON.parse(new TextDecoder().decode(confirmedBilling.body ?? new Uint8Array()));
  expect(envelope.context.callerKind).toBe('agent');
  expect(envelope.service.sideEffect).toBe('billing');
});

test('D1HostedCatalogFace + createHostedWorkerHandler propagates lock serviceRefs[].sideEffect and enforces signed token', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE releases (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      lock_json TEXT NOT NULL,
      lock_digest TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE entries (
      origin TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      is_canonical INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE release_artifacts (
      release_id TEXT NOT NULL,
      role TEXT NOT NULL,
      digest TEXT NOT NULL,
      media_type TEXT
    );
    CREATE TABLE release_export_deps (
      release_id TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'local',
      package_id TEXT NOT NULL,
      package_version TEXT NOT NULL,
      export_name TEXT NOT NULL,
      scope TEXT NOT NULL,
      artifact_digest TEXT NOT NULL
    );
    CREATE TABLE published_exports (
      source_kind TEXT NOT NULL DEFAULT 'local',
      package_id TEXT NOT NULL,
      package_version TEXT NOT NULL,
      export_name TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE app_environments (
      app_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      active_release_id TEXT
    );
    CREATE TABLE release_services (
      release_id TEXT NOT NULL,
      export_name TEXT NOT NULL,
      interface_version INTEGER NOT NULL,
      host_module_digest TEXT NOT NULL
    );
    CREATE TABLE revoked_app_services (
      app_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      export_name TEXT NOT NULL,
      interface_version INTEGER NOT NULL
    );
  `);

  const moduleCode = 'export default { async fetch() { return Response.json({ ok: true }); } };';
  const moduleDigest = sha256Digest(moduleCode);
  const callerLock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'caller-app', environment: 'local', domains: ['https://caller.example'] },
    plugins: [{ id: 'ui-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['client'] }],
    hostInterfaceVersion: null,
    artifacts: [],
    serviceRefs: [
      {
        alias: 'prov-write',
        providerAppId: 'prov-app',
        exportName: 'api',
        interfaceVersion: 1,
        sideEffect: 'write',
      },
    ],
  };
  const provLock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'prov-app', environment: 'local', domains: ['https://prov.example'] },
    plugins: [{ id: 'prov-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['api'] }],
    hostInterfaceVersion: 1,
    artifacts: [{ role: 'host-module', digest: moduleDigest, mediaType: 'application/javascript', byteSize: moduleCode.length }],
  };

  const callerLockJson = canonicalJson(callerLock);
  const callerReleaseId = digestOfJson(callerLock);
  const provLockJson = canonicalJson(provLock);
  const provReleaseId = digestOfJson(provLock);
  db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?, 0)').run(
    callerReleaseId,
    'caller-app',
    'local',
    callerLockJson,
    callerReleaseId,
  );
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, 1, 0)').run(
    'https://caller.example',
    'caller-app',
    'local',
  );
  db.prepare('INSERT INTO app_environments VALUES (?, ?, ?)').run('caller-app', 'local', callerReleaseId);
  db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?, 0)').run(
    provReleaseId,
    'prov-app',
    'local',
    provLockJson,
    provReleaseId,
  );
  db.prepare('INSERT INTO app_environments VALUES (?, ?, ?)').run('prov-app', 'local', provReleaseId);
  db.prepare('INSERT INTO entries VALUES (?, ?, ?, 1, 0)').run(
    'https://prov.example',
    'prov-app',
    'local',
  );
  db.prepare('INSERT INTO release_services VALUES (?, ?, ?, ?)').run(provReleaseId, 'api', 1, moduleDigest);

  const secret = 'worker-session-secret-0123456789';
  const handler = createHostedWorkerHandler();
  const env = {
    CATALOG_DB: wrapSqliteD1(db),
    ARTIFACTS_BUCKET: {
      async get(key: string) {
        if (key !== `artifacts/${moduleDigest.slice('sha256:'.length)}`) return null;
        return {
          async arrayBuffer() {
            return new TextEncoder().encode(moduleCode).buffer;
          },
        };
      },
      async put() {},
      async head() {
        return null;
      },
    },
    LOADER: {
      async get() {
        return {
          getEntrypoint() {
            return {
              async fetch() {
                return Response.json({ ok: true });
              },
            };
          },
        };
      },
    },
    AIAPP_SESSION_SECRET: secret,
  };

  const catalogFace = new D1HostedCatalogFace(wrapSqliteD1(db));
  const resolved = await catalogFace.resolveEntry('https://caller.example');
  expect(resolved.status).toBe('ok');
  if (resolved.status === 'ok') {
    expect(resolved.serviceRefs?.[0]?.sideEffect).toBe('write');
  }

  const unconfirmedToken = await mintWebSessionToken(
    { id: 'u1', scopes: [], origin: 'https://caller.example', callerKind: 'agent' },
    secret,
  );
  const blockedRes = await handler(
    new Request('https://caller.example/service/prov-write', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aiapp-session': unconfirmedToken },
      body: '{}',
    }),
    env,
  );
  expect(blockedRes.status).toBe(403);
  expect(blockedRes.headers.get('x-aiapp-side-effect')).toBe('write');

  const confirmedToken = await mintWebSessionToken(
    { id: 'u1', scopes: [], origin: 'https://caller.example', callerKind: 'agent', agentConfirmed: true },
    secret,
  );
  const okRes = await handler(
    new Request('https://caller.example/service/prov-write', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aiapp-session': confirmedToken },
      body: '{}',
    }),
    env,
  );
  expect(okRes.status).toBe(200);
});

test('stateful-worker Service Binding dispatch forwards online envelope + narrowed x-aiapp-session and enforces 410/agent gates', async () => {
  const callerSecret = 'caller-session-secret';
  const gitcellSecret = 'gitcell-service-binding-secret';
  const recorded: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  let managedStatus: 'ok' | 'revoked' | 'not-found' = 'not-found';

  const catalog: HostedCatalogFace = {
    resolveEntry(origin) {
      if (origin !== 'https://caller.example') return { status: 'not-found' };
      return {
        status: 'ok',
        appId: 'app-caller',
        environment: 'prod',
        releaseId: 'rel_caller_1',
        canonicalOrigin: 'https://caller.example',
        publicOrigins: ['https://caller.example'],
        hostDepsRevoked: false,
        artifacts: [],
        serviceRefs: [
          {
            alias: 'gitcell',
            providerAppId: 'gitcell',
            exportName: 'gitcell',
            interfaceVersion: 1,
            scopes: ['gitcell:read'],
            sideEffect: 'read',
          },
          {
            alias: 'gitcell-write',
            providerAppId: 'gitcell',
            exportName: 'gitcell',
            interfaceVersion: 1,
            scopes: ['gitcell:write'],
            sideEffect: 'write',
          },
        ],
      };
    },
    resolveManagedService() {
      if (managedStatus === 'revoked') return { status: 'revoked' };
      if (managedStatus === 'ok') {
        return {
          status: 'ok',
          providerAppId: 'gitcell',
          environment: 'prod',
          releaseId: 'rel_gitcell_1',
          exportName: 'gitcell',
          interfaceVersion: 1,
          hostModuleDigest: `sha256:${'0'.repeat(64)}`,
          devOnly: false,
        };
      }
      return { status: 'not-found' };
    },
  };
  const artifacts: HostedArtifactFace = {
    async loadArtifact() {
      return null;
    },
  };

  // 1. Happy path: user with broad scopes -> narrowed to ["gitcell:read"] in minted x-aiapp-session
  const okOutcome = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/gitcell',
    alias: 'gitcell',
    bodyText: JSON.stringify({ operation: 'gitcellGetHead', owner: 'alice', repo: 'demo' }),
    verifiedUser: { id: 'usr_alice', tenantId: 't_1', scopes: ['gitcell:read', 'gitcell:write', 'extra:scope'] },
    catalog,
    artifacts,
    loader: null,
    resolveStatefulWorker: (providerAppId) =>
      providerAppId === 'gitcell'
        ? {
            sessionSecret: gitcellSecret,
            async fetch(req) {
              const body = JSON.parse(await req.text()) as Record<string, unknown>;
              recorded.push({ url: req.url, headers: req.headers, body });
              return Response.json(
                { ok: true, head: 'a'.repeat(40) },
                { status: 200, headers: { 'x-aiapp-side-effect': 'read' } },
              );
            },
          }
        : null,
    statefulWorkerSessionSecret: callerSecret,
  });

  expect(okOutcome.status).toBe(200);
  expect(okOutcome.headers['x-aiapp-provider-app']).toBe('gitcell');
  expect(okOutcome.headers['x-aiapp-side-effect']).toBe('read');
  expect(recorded).toHaveLength(1);
  expect(recorded[0]?.url).toBe('https://stateful-worker.internal/service/gitcell');
  expect(recorded[0]?.body).toMatchObject({
    input: { operation: 'gitcellGetHead', owner: 'alice', repo: 'demo' },
    context: {
      userId: 'usr_alice',
      tenantId: 't_1',
      callerAppId: 'app-caller',
      callerReleaseId: 'rel_caller_1',
      grantedScopes: ['gitcell:read', 'gitcell:write'],
    },
    service: {
      alias: 'gitcell',
      providerAppId: 'gitcell',
      exportName: 'gitcell',
      interfaceVersion: 1,
      sideEffect: 'read',
    },
  });
  const forwardedToken = recorded[0]?.headers.get('x-aiapp-session');
  expect(forwardedToken).toBeTruthy();
  const verifiedForwarded = await verifyWebSessionToken(forwardedToken!, gitcellSecret);
  expect(verifiedForwarded?.id).toBe('usr_alice');
  expect(verifiedForwarded?.tenantId).toBe('t_1');
  expect(verifiedForwarded?.scopes).toEqual(['gitcell:read', 'gitcell:write']);

  // 2. Agent without confirmation is blocked BEFORE hitting stateful-worker
  const blockedAgent = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/gitcell-write',
    alias: 'gitcell-write',
    bodyText: JSON.stringify({ operation: 'gitcellWriteFile' }),
    verifiedUser: { id: 'usr_alice', scopes: ['gitcell:write'], callerKind: 'agent' },
    catalog,
    artifacts,
    loader: null,
    resolveStatefulWorker: () => ({
      sessionSecret: gitcellSecret,
      async fetch() {
        throw new Error('must not reach stateful worker when agent is unconfirmed');
      },
    }),
  });
  expect(blockedAgent.status).toBe(403);
  expect(blockedAgent.headers['x-aiapp-side-effect']).toBe('write');

  // 3. Revoked provider service returns 410 BEFORE hitting stateful-worker
  managedStatus = 'revoked';
  const revokedOutcome = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/gitcell',
    alias: 'gitcell',
    bodyText: '{}',
    verifiedUser: { id: 'usr_alice', scopes: ['gitcell:read'] },
    catalog,
    artifacts,
    loader: null,
    resolveStatefulWorker: () => ({
      sessionSecret: gitcellSecret,
      async fetch() {
        throw new Error('must not reach stateful worker when revoked');
      },
    }),
  });
  expect(revokedOutcome.status).toBe(410);

  // 4. Provider's exact x-aiapp-side-effect header wins over coarse serviceRef.sideEffect
  managedStatus = 'not-found';
  const overrideOutcome = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.example/service/gitcell-write',
    alias: 'gitcell-write',
    bodyText: JSON.stringify({ operation: 'gitcellDeleteFile' }),
    verifiedUser: { id: 'usr_alice', scopes: ['gitcell:write'] },
    catalog,
    artifacts,
    loader: null,
    resolveStatefulWorker: () => ({
      sessionSecret: gitcellSecret,
      async fetch() {
        return Response.json({ ok: true }, { status: 200, headers: { 'x-aiapp-side-effect': 'destructive' } });
      },
    }),
  });
  expect(overrideOutcome.status).toBe(200);
  expect(overrideOutcome.headers['x-aiapp-side-effect']).toBe('destructive');
});

test('default hostedWorker resolves STATEFUL_WORKER_* Service Bindings from env and fails closed 404 when unbound', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(process.cwd(), 'db', 'd1', 'migrations', '0001_hosted_catalog.sql'), 'utf8'));
  db.exec(readFileSync(join(process.cwd(), 'db', 'd1', 'migrations', '0002_managed_services_and_appdata.sql'), 'utf8'));
  try {
    const d1 = {
      prepare(query: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            bound = values;
            return stmt;
          },
          async first() {
            const row = db.prepare(query).get(...(bound as never[]));
            return row === undefined ? null : { ...(row as Record<string, unknown>) };
          },
          async all() {
            const rows = db.prepare(query).all(...(bound as never[]));
            return { results: rows.map((r) => ({ ...(r as Record<string, unknown>) })) };
          },
          async run() {
            const res = db.prepare(query).run(...(bound as never[]));
            return { meta: { changes: Number(res.changes ?? 0) } };
          },
        };
        return stmt;
      },
      async batch(statements: Array<{ run(): Promise<{ meta: { changes: number } }> }>) {
        const out: Array<{ meta: { changes: number } }> = [];
        for (const s of statements) out.push(await s.run());
        return out;
      },
      async exec(query: string) {
        db.exec(query);
      },
    };
    const r2 = {
      async get() { return null; },
      async put() {},
      async head() { return null; },
    };

    const seed = (appId: string, origin: string, serviceRefs?: unknown[]) => {
      const lock = {
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: appId, environment: 'local', domains: [origin] },
        plugins: [],
        hostInterfaceVersion: 1,
        artifacts: [{ role: 'index-html', digest: `sha256:${'a'.repeat(64)}`, mediaType: 'text/html', byteSize: 10 }],
        ...(serviceRefs ? { serviceRefs } : {}),
      };
      const lockJson = canonicalJson(lock);
      const releaseId = digestOfJson(lock);
      const now = '2026-12-13T00:00:00.000Z';
      db.prepare('INSERT OR IGNORE INTO apps(id, name, created_at) VALUES (?, ?, ?)').run(appId, appId, now);
      db.prepare("INSERT OR REPLACE INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, 'local', 0, 1, 1, ?)").run(origin, appId, now);
      db.prepare("INSERT OR REPLACE INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at) VALUES (?, ?, 'local', '0.1.0', ?, ?, 0, ?)").run(releaseId, appId, releaseId, lockJson, now);
      db.prepare("INSERT OR REPLACE INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, 'local', ?, 1)").run(appId, releaseId);
    };

    seed('caller-app', 'https://caller.example', [
      {
        alias: 'svc',
        providerAppId: 'custom-stateful-app',
        exportName: 'svc-l3',
        interfaceVersion: 1,
        sideEffect: 'write',
      },
    ]);
    seed('custom-stateful-app', 'https://provider.example');

    const secret = 'env-stateful-secret-0123456789abcdef';
    const sessionToken = await mintWebSessionToken(
      { id: 'usr_env_1', origin: 'https://caller.example', scopes: ['svc:read'], callerKind: 'user' },
      secret,
    );

    const fail404 = await hostedWorker.fetch(
      new Request('https://caller.example/service/svc', {
        method: 'POST',
        headers: { host: 'caller.example', 'x-aiapp-session': sessionToken },
        body: JSON.stringify({ op: 'ping' }),
      }),
      { CATALOG_DB: d1, ARTIFACTS_BUCKET: r2, AIAPP_SESSION_SECRET: secret },
    );
    expect(fail404.status).toBe(404);

    const fail404UnboundProvider = await hostedWorker.fetch(
      new Request('https://caller.example/service/svc', {
        method: 'POST',
        headers: { host: 'caller.example', 'x-aiapp-session': sessionToken },
        body: JSON.stringify({ op: 'ping' }),
      }),
      {
        CATALOG_DB: d1,
        ARTIFACTS_BUCKET: r2,
        AIAPP_SESSION_SECRET: secret,
        STATEFUL_WORKER_OTHER_APP: {
          async fetch() {
            throw new Error('must not call unrelated stateful worker');
          },
        },
      },
    );
    expect(fail404UnboundProvider.status).toBe(404);

    const ok200 = await hostedWorker.fetch(
      new Request('https://caller.example/service/svc', {
        method: 'POST',
        headers: { host: 'caller.example', 'x-aiapp-session': sessionToken },
        body: JSON.stringify({ op: 'ping' }),
      }),
      {
        CATALOG_DB: d1,
        ARTIFACTS_BUCKET: r2,
        AIAPP_SESSION_SECRET: secret,
        STATEFUL_WORKER_CUSTOM_STATEFUL_APP: {
          async fetch(req: Request) {
            const forwardedToken = req.headers.get('x-aiapp-session');
            expect(forwardedToken).toBeTruthy();
            const verified = await verifyWebSessionToken(forwardedToken!, secret);
            expect(verified?.id).toBe('usr_env_1');
            return Response.json({ ok: true }, { status: 200, headers: { 'x-aiapp-side-effect': 'read' } });
          },
        },
      },
    );
    expect(ok200.status).toBe(200);
    expect(ok200.headers.get('x-aiapp-side-effect')).toBe('read');

    const providerSecret = 'provider-specific-secret-0123456789';
    const overrideSecret200 = await hostedWorker.fetch(
      new Request('https://caller.example/service/svc', {
        method: 'POST',
        headers: { host: 'caller.example', 'x-aiapp-session': sessionToken },
        body: JSON.stringify({ op: 'ping' }),
      }),
      {
        CATALOG_DB: d1,
        ARTIFACTS_BUCKET: r2,
        AIAPP_SESSION_SECRET: secret,
        STATEFUL_WORKER_CUSTOM_STATEFUL_APP_SESSION_SECRET: providerSecret,
        STATEFUL_WORKER_CUSTOM_STATEFUL_APP: {
          async fetch(req: Request) {
            const forwardedToken = req.headers.get('x-aiapp-session');
            expect(forwardedToken).toBeTruthy();
            expect(await verifyWebSessionToken(forwardedToken!, secret)).toBeNull();
            const verified = await verifyWebSessionToken(forwardedToken!, providerSecret);
            expect(verified?.id).toBe('usr_env_1');
            return Response.json({ ok: true }, { status: 200, headers: { 'x-aiapp-side-effect': 'read' } });
          },
        },
      },
    );
    expect(overrideSecret200.status).toBe(200);
    expect(overrideSecret200.headers.get('x-aiapp-side-effect')).toBe('read');

    // Verify rootCallId, billingPolicy -> billingPayer, and maxBudgetMilliCredits propagation
    let seenEnvelope: Record<string, unknown> | null = null;
    const propagated = await handleHostedServiceDispatchRequest({
      url: 'https://caller.example/service/svc',
      method: 'POST',
      alias: 'svc',
      bodyText: JSON.stringify({ op: 'ping' }),
      verifiedUser: { id: 'usr_env_1', scopes: ['svc:read'], callerKind: 'user' },
      rootCallId: 'root_chain_42',
      maxBudgetMilliCredits: 15_000,
      catalog: {
        async resolveEntry() {
          return {
            status: 'ok',
            appId: 'caller-app',
            releaseId: 'rel_caller',
            environment: 'production',
            canonicalOrigin: 'https://caller.example',
            publicOrigins: ['https://caller.example'],
            hostDepsRevoked: false,
            artifacts: [],
            serviceRefs: [
              {
                alias: 'svc',
                providerAppId: 'custom-stateful-app',
                exportName: 'run',
                interfaceVersion: 1,
                scopes: ['svc:read'],
                sideEffect: 'read',
                billingPolicy: 'app_sponsor_pool',
              },
            ],
          };
        },
        async resolveManagedService() {
          return { status: 'not-found' };
        },
      },
      artifacts: { async loadArtifact() { return null; } },
      loader: null,
      resolveStatefulWorker(appId) {
        if (appId !== 'custom-stateful-app') return null;
        return {
          sessionSecret: secret,
          async fetch(req: Request) {
            expect(req.headers.get('x-aiapp-root-call-id')).toBe('root_chain_42');
            expect(req.headers.get('x-aiapp-billing-payer')).toBe('app_sponsor_pool');
            const parsed: unknown = JSON.parse(await req.text());
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              seenEnvelope = Object.fromEntries(Object.entries(parsed));
            }
            return Response.json({ ok: true }, { status: 200 });
          },
        };
      },
    });
    expect(propagated.status).toBe(200);
    expect(propagated.headers['x-aiapp-root-call-id']).toBe('root_chain_42');
    expect(propagated.headers['x-aiapp-billing-payer']).toBe('app_sponsor_pool');
    const seenContext =
      seenEnvelope && typeof seenEnvelope['context'] === 'object' && seenEnvelope['context'] !== null
        ? Object.fromEntries(Object.entries(seenEnvelope['context']))
        : null;
    expect(seenContext?.['rootCallId']).toBe('root_chain_42');
    expect(seenContext?.['billingPayer']).toBe('app_sponsor_pool');
    expect(seenContext?.['maxBudgetMilliCredits']).toBe(15_000);

    // Reject invalid rootCallId (CRLF injection) and negative maxBudgetMilliCredits with 400
    const badRootRes = await handleHostedServiceDispatchRequest({
      url: 'https://caller.example/service/svc',
      method: 'POST',
      alias: 'svc',
      bodyText: JSON.stringify({ op: 'ping' }),
      verifiedUser: { id: 'usr_env_1', scopes: ['svc:read'], callerKind: 'user' },
      rootCallId: 'bad\r\nid',
      catalog: {
        async resolveEntry() {
          return {
            status: 'ok',
            appId: 'caller-app',
            releaseId: 'rel_caller',
            environment: 'production',
            canonicalOrigin: 'https://caller.example',
            publicOrigins: ['https://caller.example'],
            hostDepsRevoked: false,
            artifacts: [],
            serviceRefs: [
              {
                alias: 'svc',
                providerAppId: 'custom-stateful-app',
                exportName: 'run',
                interfaceVersion: 1,
                scopes: ['svc:read'],
              },
            ],
          };
        },
        async resolveManagedService() {
          return { status: 'not-found' };
        },
      },
      artifacts: { async loadArtifact() { return null; } },
      loader: null,
      resolveStatefulWorker: () => null,
    });
    expect(badRootRes.status).toBe(400);

    const badBudgetRes = await handleHostedServiceDispatchRequest({
      url: 'https://caller.example/service/svc',
      method: 'POST',
      alias: 'svc',
      bodyText: JSON.stringify({ op: 'ping' }),
      verifiedUser: { id: 'usr_env_1', scopes: ['svc:read'], callerKind: 'user' },
      rootCallId: 'root_ok_1',
      maxBudgetMilliCredits: -5,
      catalog: {
        async resolveEntry() {
          return {
            status: 'ok',
            appId: 'caller-app',
            releaseId: 'rel_caller',
            environment: 'production',
            canonicalOrigin: 'https://caller.example',
            publicOrigins: ['https://caller.example'],
            hostDepsRevoked: false,
            artifacts: [],
            serviceRefs: [
              {
                alias: 'svc',
                providerAppId: 'custom-stateful-app',
                exportName: 'run',
                interfaceVersion: 1,
                scopes: ['svc:read'],
              },
            ],
          };
        },
        async resolveManagedService() {
          return { status: 'not-found' };
        },
      },
      artifacts: { async loadArtifact() { return null; } },
      loader: null,
      resolveStatefulWorker: () => null,
    });
    expect(badBudgetRes.status).toBe(400);

    // parseCompositionLock + D1HostedCatalogFace round-trip serviceRefs[].billingPolicy
    const billingServiceRefs = [
      {
        alias: 'llm',
        providerAppId: 'domon-llm-relay',
        exportName: 'dispatch',
        interfaceVersion: 1,
        scopes: ['llm:call'],
        sideEffect: 'write',
        billingPolicy: 'app_sponsor_pool',
      },
    ];
    const parsedLock = parseCompositionLock({
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: 'billing-roundtrip-app', environment: 'local', domains: ['http://localhost:19999'] },
      plugins: [],
      hostInterfaceVersion: 1,
      artifacts: [{ role: 'index-html', digest: `sha256:${'a'.repeat(64)}`, mediaType: 'text/html', byteSize: 10 }],
      serviceRefs: billingServiceRefs,
    });
    expect(parsedLock.serviceRefs?.[0]?.billingPolicy).toBe('app_sponsor_pool');

    seed('billing-roundtrip-app', 'http://localhost:19999', billingServiceRefs);
    const resolvedFromD1 = await new D1HostedCatalogFace(d1).resolveEntry('http://localhost:19999');
    expect(resolvedFromD1.status).toBe('ok');
    if (resolvedFromD1.status === 'ok') {
      expect(resolvedFromD1.serviceRefs?.[0]?.billingPolicy).toBe('app_sponsor_pool');
    }

    // web-session-token round-trips rootCallId and maxBudgetMilliCredits and rejects invalid values
    const signedChainToken = await mintWebSessionToken(
      {
        id: 'usr_env_1',
        scopes: ['svc:read'],
        callerKind: 'user',
        rootCallId: 'root_signed_99',
        maxBudgetMilliCredits: 20_000,
      },
      secret,
    );
    const verifiedChain = await verifyWebSessionToken(signedChainToken, secret);
    expect(verifiedChain?.rootCallId).toBe('root_signed_99');
    expect(verifiedChain?.maxBudgetMilliCredits).toBe(20_000);

    await expect(
      mintWebSessionToken(
        { id: 'usr_env_1', scopes: ['svc:read'], rootCallId: 'bad\r\nroot' },
        secret,
      ),
    ).rejects.toThrow(/rootCallId/);
    await expect(
      mintWebSessionToken(
        { id: 'usr_env_1', scopes: ['svc:read'], maxBudgetMilliCredits: -1 },
        secret,
      ),
    ).rejects.toThrow(/maxBudgetMilliCredits/);
    await expect(
      mintWebSessionToken(
        { id: 'usr_env_1', scopes: ['svc:read'], maxBudgetMilliCredits: 12.5 },
        secret,
      ),
    ).rejects.toThrow(/maxBudgetMilliCredits/);

    // hostedWorker.fetch propagates signed rootCallId + maxBudgetMilliCredits and ignores spoofed headers
    let forwardedContext: Record<string, unknown> | null = null;
    let forwardedRootCallId: string | undefined;
    let forwardedMaxBudget: number | undefined;
    const workerChainRes = await hostedWorker.fetch(
      new Request('https://caller.example/service/svc', {
        method: 'POST',
        headers: {
          host: 'caller.example',
          'x-aiapp-session': signedChainToken,
          'x-aiapp-root-call-id': 'spoofed_root',
          'x-aiapp-max-budget-mc': '999999999',
        },
        body: JSON.stringify({ op: 'ping' }),
      }),
      {
        CATALOG_DB: d1,
        ARTIFACTS_BUCKET: r2,
        AIAPP_SESSION_SECRET: secret,
        STATEFUL_WORKER_CUSTOM_STATEFUL_APP: {
          async fetch(req: Request) {
            const fwdToken = req.headers.get('x-aiapp-session');
            expect(fwdToken).toBeTruthy();
            const verifiedFwd = await verifyWebSessionToken(fwdToken!, secret);
            forwardedRootCallId = verifiedFwd?.rootCallId;
            forwardedMaxBudget = verifiedFwd?.maxBudgetMilliCredits;
            const parsed: unknown = JSON.parse(await req.text());
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              const ctxVal = Reflect.get(parsed, 'context');
              if (typeof ctxVal === 'object' && ctxVal !== null && !Array.isArray(ctxVal)) {
                forwardedContext = Object.fromEntries(Object.entries(ctxVal));
              }
            }
            return Response.json({ ok: true }, { status: 200 });
          },
        },
      },
    );
    expect(workerChainRes.status).toBe(200);
    expect(workerChainRes.headers.get('x-aiapp-root-call-id')).toBe('root_signed_99');
    expect(forwardedContext?.['rootCallId']).toBe('root_signed_99');
    expect(forwardedContext?.['maxBudgetMilliCredits']).toBe(20_000);
    expect(forwardedRootCallId).toBe('root_signed_99');
    expect(forwardedMaxBudget).toBe(20_000);
  } finally {
    db.close();
  }
});
