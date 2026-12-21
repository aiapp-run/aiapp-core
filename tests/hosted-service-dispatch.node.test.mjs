import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { canonicalJson, digestOfJson } from '../dist/contracts/hash.js';
import { createAppScopedCapabilityBridge, InMemoryAppScopedKvStore } from '../dist/runtime/app-capability-bridge.js';
import { D1HostedCatalogFace } from '../dist/runtime/d1-catalog.js';
import { handleHostedServiceDispatchRequest } from '../dist/runtime/hosted-dispatch.js';
import { createHostedWorkerHandler } from '../dist/runtime/hosted-worker.js';
import { createR2ArtifactFace, r2ArtifactKey } from '../dist/runtime/r2-artifacts.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

function createSqliteD1Adapter() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(join(REPO_ROOT, 'db', 'd1', 'migrations', '0001_hosted_catalog.sql'), 'utf8'));
  db.exec(readFileSync(join(REPO_ROOT, 'db', 'd1', 'migrations', '0002_managed_services_and_appdata.sql'), 'utf8'));
  return {
    db,
    prepare(query) {
      let bound = [];
      const stmt = {
        bind(...values) {
          bound = values;
          return stmt;
        },
        async first() {
          const row = db.prepare(query).get(...bound);
          return row === undefined ? null : { ...row };
        },
        async all() {
          const rows = db.prepare(query).all(...bound);
          return { results: rows.map((r) => ({ ...r })) };
        },
        async run() {
          const res = db.prepare(query).run(...bound);
          return { meta: { changes: Number(res.changes ?? 0) } };
        },
      };
      return stmt;
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
    async exec(query) {
      db.exec(query);
    },
  };
}

function makeLock({ appId, environment, origin, hostDigest, hostByteSize, serviceRefs }) {
  const artifacts = [
    { role: 'index-html', digest: `sha256:${'a'.repeat(64)}`, mediaType: 'text/html', byteSize: 10 },
    ...(hostDigest
      ? [{ role: 'host-module', digest: hostDigest, mediaType: 'text/javascript', byteSize: hostByteSize }]
      : []),
  ];
  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: {
      id: appId,
      environment,
      domains: [origin],
    },
    plugins: [],
    hostInterfaceVersion: 1,
    artifacts,
    ...(serviceRefs ? { serviceRefs } : {}),
  };
}

function seedRelease(adapter, { appId, environment, origin, lock }) {
  const lockJson = canonicalJson(lock);
  const releaseId = digestOfJson(lock);
  const now = '2026-12-13T00:00:00.000Z';
  adapter.db.prepare('INSERT OR IGNORE INTO apps(id, name, created_at) VALUES (?, ?, ?)').run(appId, appId, now);
  adapter.db
    .prepare(
      `INSERT OR REPLACE INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at)
       VALUES (?, ?, ?, 0, 1, 1, ?)`,
    )
    .run(origin, appId, environment, now);
  adapter.db
    .prepare(
      `INSERT OR REPLACE INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(releaseId, appId, environment, lock.kernel.version, releaseId, lockJson, now);
  adapter.db
    .prepare(
      `INSERT OR REPLACE INTO app_environments(app_id, environment, active_release_id, release_generation)
       VALUES (?, ?, ?, 1)`,
    )
    .run(appId, environment, releaseId);
  return releaseId;
}

function createEvalLoader() {
  const cache = new Map();
  return {
    async get(key, factory) {
      let entry = cache.get(key);
      if (!entry) {
        const config = await factory({});
        const js = config.modules[config.mainModule].js;
        const mod = { exports: {} };
        const fn = new Function('module', 'exports', `${js.replace(/^export default\s+/, 'module.exports = ')}`);
        fn(mod, mod.exports);
        entry = {
          getEntrypoint() {
            return mod.exports;
          },
        };
        cache.set(key, entry);
      }
      return entry;
    },
  };
}

function createR2Bucket() {
  const blobs = new Map();
  return {
    putCode(codeText) {
      const bytes = new TextEncoder().encode(codeText);
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      blobs.set(r2ArtifactKey(digest), bytes);
      return { digest, byteSize: bytes.byteLength };
    },
    async get(key) {
      const bytes = blobs.get(key);
      if (!bytes) return null;
      return {
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
      };
    },
    async put(key, val) {
      blobs.set(key, val instanceof Uint8Array ? val : new TextEncoder().encode(String(val)));
    },
    async head(key) {
      const bytes = blobs.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
  };
}

test('POST /service/<alias> resolves managed provider, upgrades seamlessly, enforces revocation & strips raw cookies', async () => {
  const d1 = createSqliteD1Adapter();
  const r2 = createR2Bucket();
  const loader = createEvalLoader();

  const providerV1 = r2.putCode(
    `export default {
      async fetch(request) {
        const body = await request.json();
        return Response.json({
          version: 'v1',
          echo: body.input,
          context: body.context,
          service: body.service,
          hasCookieHeader: request.headers.has('cookie'),
          hasAuthHeader: request.headers.has('authorization'),
          callIdHeader: request.headers.get('x-aiapp-call-id'),
          rootCallIdHeader: request.headers.get('x-aiapp-root-call-id'),
          billingPayerHeader: request.headers.get('x-aiapp-billing-payer'),
        });
      }
    };`,
  );

  const callerReleaseId = seedRelease(d1, {
    appId: 'caller-app',
    environment: 'local',
    origin: 'https://caller.aiapp.run',
    lock: makeLock({
      appId: 'caller-app',
      environment: 'local',
      origin: 'https://caller.aiapp.run',
      serviceRefs: [
        {
          alias: 'comfyui',
          providerAppId: 'provider-comfyui',
          exportName: 'workflow-runner',
          interfaceVersion: 1,
        },
      ],
    }),
  });

  const providerV1ReleaseId = seedRelease(d1, {
    appId: 'provider-comfyui',
    environment: 'local',
    origin: 'https://comfyui.aiapp.run',
    lock: makeLock({
      appId: 'provider-comfyui',
      environment: 'local',
      origin: 'https://comfyui.aiapp.run',
      hostDigest: providerV1.digest,
      hostByteSize: providerV1.byteSize,
    }),
  });

  const handler = createHostedWorkerHandler({
    verifySession: (req) => {
      const user = req.headers.get('x-test-verified-user');
      return user ? { id: user } : null;
    },
  });
  const env = { CATALOG_DB: d1, ARTIFACTS_BUCKET: r2, LOADER: loader };

  // 1. Authenticated call -> v1 succeeds with trusted context & zero raw Cookie/Auth headers
  const res1 = await handler(
    new Request('https://caller.aiapp.run/service/comfyui', {
      method: 'POST',
      headers: {
        host: 'caller.aiapp.run',
        'content-type': 'application/json',
        cookie: 'domon_session=secret-raw-cookie',
        authorization: 'Bearer raw-secret-token',
        'x-test-verified-user': 'user-42',
      },
      body: JSON.stringify({ operation: 'comfyListWorkflows' }),
    }),
    env,
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('x-aiapp-provider-release'), providerV1ReleaseId);
  assert.ok(res1.headers.get('x-aiapp-call-id'));
  const json1 = await res1.json();
  assert.equal(json1.version, 'v1');
  assert.deepEqual(json1.echo, { operation: 'comfyListWorkflows' });
  assert.equal(json1.context.userId, 'user-42');
  assert.equal(json1.context.callerAppId, 'caller-app');
  assert.equal(json1.context.callerReleaseId, callerReleaseId);
  assert.ok(json1.context.callId);
  assert.equal(json1.hasCookieHeader, false);
  assert.equal(json1.hasAuthHeader, false);
  assert.equal(json1.callIdHeader, res1.headers.get('x-aiapp-call-id'));
  assert.equal(json1.rootCallIdHeader, res1.headers.get('x-aiapp-root-call-id'));
  assert.equal(json1.billingPayerHeader, res1.headers.get('x-aiapp-billing-payer'));
  assert.equal(json1.billingPayerHeader, 'user');

  // 2. Unauthenticated request -> 401; spoofed x-aiapp-user -> 403
  const guestRes = await handler(
    new Request('https://caller.aiapp.run/service/comfyui', {
      method: 'POST',
      headers: { host: 'caller.aiapp.run', 'content-type': 'application/json' },
      body: '{}',
    }),
    env,
  );
  assert.equal(guestRes.status, 401);

  const spoofRes = await handler(
    new Request('https://caller.aiapp.run/service/comfyui', {
      method: 'POST',
      headers: {
        host: 'caller.aiapp.run',
        'content-type': 'application/json',
        'x-test-verified-user': 'user-42',
        'x-aiapp-user': 'attacker-99',
      },
      body: '{}',
    }),
    env,
  );
  assert.equal(spoofRes.status, 403);

  // 3. Provider upgrades to v2 (same interfaceVersion=1) -> caller gets v2 without republishing caller
  const providerV2 = r2.putCode(
    `export default {
      async fetch(request) {
        const body = await request.json();
        return Response.json({ version: 'v2', context: body.context });
      }
    };`,
  );
  const providerV2ReleaseId = seedRelease(d1, {
    appId: 'provider-comfyui',
    environment: 'local',
    origin: 'https://comfyui.aiapp.run',
    lock: makeLock({
      appId: 'provider-comfyui',
      environment: 'local',
      origin: 'https://comfyui.aiapp.run',
      hostDigest: providerV2.digest,
      hostByteSize: providerV2.byteSize,
    }),
  });
  const res2 = await handler(
    new Request('https://caller.aiapp.run/service/comfyui', {
      method: 'POST',
      headers: {
        host: 'caller.aiapp.run',
        'content-type': 'application/json',
        'x-test-verified-user': 'user-42',
      },
      body: JSON.stringify({ operation: 'comfyListWorkflows' }),
    }),
    env,
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('x-aiapp-provider-release'), providerV2ReleaseId);
  const json2 = await res2.json();
  assert.equal(json2.version, 'v2');

  // 4. Revoke provider service in revoked_app_services -> immediate 410
  d1.db
    .prepare(
      `INSERT INTO revoked_app_services(app_id, environment, export_name, interface_version, revoked_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run('provider-comfyui', 'local', 'workflow-runner', 1, '2026-12-13T01:00:00.000Z');
  const revokedRes = await handler(
    new Request('https://caller.aiapp.run/service/comfyui', {
      method: 'POST',
      headers: {
        host: 'caller.aiapp.run',
        'content-type': 'application/json',
        'x-test-verified-user': 'user-42',
      },
      body: '{}',
    }),
    env,
  );
  assert.equal(revokedRes.status, 410);
});

test('devProfile zero-leak gate blocks devOnly managed service outside dev and allows in dev', async () => {
  const r2 = createR2Bucket();
  const loader = createEvalLoader();
  const devArtifact = r2.putCode(`export default { async fetch() { return Response.json({ ok: true }); } };`);

  const catalogForEnv = (environment) => ({
    async resolveEntry(origin) {
      if (origin !== 'https://caller.aiapp.run') return { status: 'not-found' };
      return {
        status: 'ok',
        appId: 'caller-app',
        environment,
        releaseId: `sha256:${'b'.repeat(64)}`,
        canonicalOrigin: origin,
        publicOrigins: [origin],
        hostDepsRevoked: false,
        artifacts: [],
        serviceRefs: [{ alias: 'devsvc', providerAppId: 'dev-provider', exportName: 'preview', interfaceVersion: 1 }],
      };
    },
    async resolveManagedService() {
      return {
        status: 'ok',
        providerAppId: 'dev-provider',
        environment,
        releaseId: `sha256:${'c'.repeat(64)}`,
        exportName: 'preview',
        interfaceVersion: 1,
        hostModuleDigest: devArtifact.digest,
        devOnly: true,
      };
    },
  });

  const artifacts = createR2ArtifactFace(r2);
  const prodRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/devsvc',
    alias: 'devsvc',
    bodyText: '{}',
    verifiedUser: { id: 'u1' },
    catalog: catalogForEnv('production'),
    artifacts,
    loader,
  });
  assert.equal(prodRes.status, 403);
  const prodJson = JSON.parse(new TextDecoder().decode(prodRes.body));
  assert.equal(prodJson.code, 'dev-only-artifact-outside-dev');

  const devRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/devsvc',
    alias: 'devsvc',
    bodyText: '{}',
    verifiedUser: { id: 'u1' },
    catalog: catalogForEnv('dev'),
    artifacts,
    loader,
  });
  assert.equal(devRes.status, 200);
});

test('appId-scoped capability bridge isolates storage between apps and rejects traversal keys', async () => {
  const store = new InMemoryAppScopedKvStore();
  const appA = createAppScopedCapabilityBridge({ appId: 'app-a', store });
  const appB = createAppScopedCapabilityBridge({ appId: 'app-b', store });

  await appA.put('prefs/theme', { dark: true });
  assert.deepEqual(await appA.get('prefs/theme'), { dark: true });
  assert.equal(await appB.get('prefs/theme'), undefined);
  assert.deepEqual(await appB.list(), []);

  await assert.rejects(() => appA.put('../escape', 'x'), /invalid capability bridge storage key/);
  await assert.rejects(() => appA.put('/leading', 'x'), /invalid capability bridge storage key/);
});

test('appId-scoped capability bridge fetch bounds PUT body to 64 KiB and rejects malformed JSON', async () => {
  const store = new InMemoryAppScopedKvStore();
  const appA = createAppScopedCapabilityBridge({ appId: 'app-a', store });

  const okPut = await appA.fetch(
    new Request('https://bridge.internal/kv/test', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }),
  );
  assert.equal(okPut.status, 200);
  const okGet = await appA.fetch(new Request('https://bridge.internal/kv/test', { method: 'GET' }));
  assert.equal(okGet.status, 200);
  const getJson = await okGet.json();
  assert.deepEqual(getJson.value, { ok: true });

  const oversizedPut = await appA.fetch(
    new Request('https://bridge.internal/kv/test', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(70 * 1024) }),
    }),
  );
  assert.equal(oversizedPut.status, 413);
  const oversizedJson = await oversizedPut.json();
  assert.equal(oversizedJson.error, 'value_too_large');

  const badPut = await appA.fetch(
    new Request('https://bridge.internal/kv/test', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    }),
  );
  assert.equal(badPut.status, 400);
  const badJson = await badPut.json();
  assert.equal(badJson.error, 'invalid_value');
});

test('handleHostedServiceDispatchRequest enforces incremental byte cap and post-header body deadline', async () => {
  const adapter = createSqliteD1Adapter();
  const catalog = new D1HostedCatalogFace(adapter);
  const serviceRef = {
    alias: 'gitcell',
    providerAppId: 'gitcell-app',
    exportName: 'gitcell',
    interfaceVersion: 1,
    scopes: ['gitcell:read'],
  };
  const callerLock = makeLock({
    appId: 'caller-app',
    environment: 'local',
    origin: 'https://caller.aiapp.run',
    hostDigest: `sha256:${'b'.repeat(64)}`,
    hostByteSize: 10,
    serviceRefs: [serviceRef],
  });
  seedRelease(adapter, {
    appId: 'caller-app',
    environment: 'local',
    origin: 'https://caller.aiapp.run',
    lock: callerLock,
  });

  // 1. Streaming body exceeding maxResponseBytes cancels stream and returns 502
  let streamCancelled = false;
  const oversizeRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/gitcell',
    alias: 'gitcell',
    bodyText: '{}',
    catalog,
    loader: null,
    verifiedUser: { id: 'u1', scopes: ['gitcell:read'] },
    maxResponseBytes: 64,
    resolveStatefulWorker: () => ({
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new Uint8Array(40));
            },
            cancel() {
              streamCancelled = true;
            },
          }),
          { status: 200 },
        ),
    }),
  });
  assert.equal(oversizeRes.status, 502);
  assert.equal(streamCancelled, true);

  // 2. Slow body exceeding timeoutMs after headers arrive cancels stream and returns 504
  let slowCancelled = false;
  const slowRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/gitcell',
    alias: 'gitcell',
    bodyText: '{}',
    catalog,
    loader: null,
    verifiedUser: { id: 'u1', scopes: ['gitcell:read'] },
    timeoutMs: 30,
    resolveStatefulWorker: () => ({
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
            },
            cancel() {
              slowCancelled = true;
            },
          }),
          { status: 200 },
        ),
    }),
  });
  assert.equal(slowRes.status, 504);
  assert.equal(slowCancelled, true);
});

test('handleHostedServiceDispatchRequest routes stateful-worker by exportName while preserving caller alias in envelope', async () => {
  const adapter = createSqliteD1Adapter();
  const catalog = new D1HostedCatalogFace(adapter);
  const serviceRef = {
    alias: 'repo-alias',
    providerAppId: 'gitcell',
    exportName: 'gitcell',
    interfaceVersion: 1,
    scopes: ['gitcell:read'],
  };
  const callerLock = makeLock({
    appId: 'caller-app',
    environment: 'local',
    origin: 'https://caller.aiapp.run',
    hostDigest: `sha256:${'b'.repeat(64)}`,
    hostByteSize: 10,
    serviceRefs: [serviceRef],
  });
  seedRelease(adapter, {
    appId: 'caller-app',
    environment: 'local',
    origin: 'https://caller.aiapp.run',
    lock: callerLock,
  });

  let capturedUrl = null;
  let capturedBody = null;
  const res = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/repo-alias',
    alias: 'repo-alias',
    bodyText: JSON.stringify({ operation: 'gitcellWhoami' }),
    catalog,
    loader: null,
    verifiedUser: { id: 'u1', scopes: ['gitcell:read', 'gitcell:write', 'unrelated:admin'] },
    resolveStatefulWorker: () => ({
      fetch: async (req) => {
        capturedUrl = req.url;
        capturedBody = JSON.parse(await req.text());
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(capturedUrl, 'https://stateful-worker.internal/service/gitcell');
  assert.equal(capturedBody?.service?.alias, 'repo-alias');
  assert.equal(capturedBody?.service?.exportName, 'gitcell');
  assert.deepEqual(capturedBody?.context?.grantedScopes, ['gitcell:read', 'gitcell:write']);

  // Also verify shared-isolate Worker Loader routes by exportName and forwards exportName scopes
  const r2 = createR2Bucket();
  const providerHost = r2.putCode('export default { async fetch() { return new Response("ok"); } };');
  const providerLock = makeLock({
    appId: 'comfy-provider',
    environment: 'local',
    origin: 'https://comfy-provider.aiapp.run',
    hostDigest: providerHost.digest,
    hostByteSize: providerHost.byteSize,
  });
  seedRelease(adapter, {
    appId: 'comfy-provider',
    environment: 'local',
    origin: 'https://comfy-provider.aiapp.run',
    lock: providerLock,
  });
  const callerIsolateLock = makeLock({
    appId: 'caller-isolate-app',
    environment: 'local',
    origin: 'https://caller-isolate.aiapp.run',
    hostDigest: `sha256:${'c'.repeat(64)}`,
    hostByteSize: 10,
    serviceRefs: [
      {
        alias: 'studio-comfy',
        providerAppId: 'comfy-provider',
        exportName: 'comfyui-l3',
        interfaceVersion: 1,
        scopes: ['comfyui-l3:read'],
      },
    ],
  });
  seedRelease(adapter, {
    appId: 'caller-isolate-app',
    environment: 'local',
    origin: 'https://caller-isolate.aiapp.run',
    lock: callerIsolateLock,
  });

  let capturedIsolateUrl = null;
  let capturedIsolateBody = null;
  const isolateRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller-isolate.aiapp.run/service/studio-comfy',
    alias: 'studio-comfy',
    bodyText: JSON.stringify({ operation: 'comfyObjectInfo' }),
    catalog,
    artifacts: createR2ArtifactFace(r2),
    loader: {
      async get() {
        return {
          getEntrypoint() {
            return {
              async fetch(req) {
                capturedIsolateUrl = req.url;
                capturedIsolateBody = JSON.parse(await req.text());
                return new Response(JSON.stringify({ ok: true }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            };
          },
        };
      },
    },
    verifiedUser: { id: 'u1', scopes: ['comfyui-l3:read', 'comfyui-l3:write', 'unrelated:admin'] },
  });
  assert.equal(isolateRes.status, 200);
  assert.equal(capturedIsolateUrl, 'https://isolate.internal/service/comfyui-l3');
  assert.equal(capturedIsolateBody?.service?.alias, 'studio-comfy');
  assert.equal(capturedIsolateBody?.service?.exportName, 'comfyui-l3');
  assert.deepEqual(capturedIsolateBody?.context?.grantedScopes, ['comfyui-l3:read', 'comfyui-l3:write']);
});

test('P2-07: handleHostedServiceDispatchRequest fails closed with 504 before invoking loader/fetch when catalog resolution exceeds deadline', async () => {
  let loaderInvoked = false;
  let swInvoked = false;
  const res = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/slow',
    alias: 'slow',
    bodyText: JSON.stringify({ op: 'ping' }),
    timeoutMs: 15,
    catalog: {
      resolveEntry: () => ({
        status: 'ok',
        appId: 'caller-app',
        environment: 'local',
        releaseId: 'rel-1',
        canonicalOrigin: 'https://caller.aiapp.run',
        publicOrigins: ['https://caller.aiapp.run'],
        hostDepsRevoked: false,
        artifacts: [],
        serviceRefs: [
          {
            alias: 'slow',
            providerAppId: 'provider-app',
            exportName: 'slow-svc',
            interfaceVersion: 1,
          },
        ],
      }),
      async resolveManagedService() {
        await new Promise((r) => setTimeout(r, 40));
        return {
          status: 'ok',
          providerAppId: 'provider-app',
          releaseId: 'rel-svc-1',
          hostModuleDigest: `sha256:${'a'.repeat(64)}`,
          devOnly: false,
        };
      },
    },
    artifacts: { async loadArtifact() { return null; } },
    loader: {
      async get() {
        loaderInvoked = true;
        throw new Error('should not be called');
      },
    },
    resolveStatefulWorker: () => ({
      async fetch() {
        swInvoked = true;
        return new Response('should not be called');
      },
    }),
    verifiedUser: { id: 'u1', scopes: [] },
  });
  assert.equal(res.status, 504);
  assert.equal(loaderInvoked, false);
  assert.equal(swInvoked, false);
});

test('P2-07b: handleHostedServiceDispatchRequest fails closed with 504 when loadArtifact exceeds deadline', async () => {
  let loaderInvoked = false;
  const res = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/slow-art',
    alias: 'slow-art',
    bodyText: JSON.stringify({ op: 'ping' }),
    timeoutMs: 15,
    catalog: {
      resolveEntry: () => ({
        status: 'ok',
        appId: 'caller-app',
        environment: 'local',
        releaseId: 'rel-1',
        canonicalOrigin: 'https://caller.aiapp.run',
        publicOrigins: ['https://caller.aiapp.run'],
        hostDepsRevoked: false,
        artifacts: [],
        serviceRefs: [
          {
            alias: 'slow-art',
            providerAppId: 'provider-app',
            exportName: 'slow-svc',
            interfaceVersion: 1,
          },
        ],
      }),
      async resolveManagedService() {
        return {
          status: 'ok',
          providerAppId: 'provider-app',
          releaseId: 'rel-svc-1',
          hostModuleDigest: `sha256:${'a'.repeat(64)}`,
          devOnly: false,
        };
      },
    },
    artifacts: {
      async loadArtifact() {
        await new Promise((r) => setTimeout(r, 40));
        return new Uint8Array();
      },
    },
    loader: {
      async get() {
        loaderInvoked = true;
        throw new Error('should not be called');
      },
    },
    verifiedUser: { id: 'u1', scopes: [] },
  });
  assert.equal(res.status, 504);
  assert.equal(loaderInvoked, false);
});

test('Wave 17: createR2ArtifactFace.loadArtifact refuses corrupted blobs and capability bridge rejects invalid UTF-8', async () => {
  const r2 = createR2Bucket();
  const valid = r2.putCode('export default {}');
  // Tamper the stored blob under the same SHA-256 key
  const tamperedR2 = {
    async get(key) {
      if (key === r2ArtifactKey(valid.digest)) {
        const badBytes = new TextEncoder().encode('tampered-payload');
        return {
          async arrayBuffer() {
            return badBytes.buffer.slice(badBytes.byteOffset, badBytes.byteOffset + badBytes.byteLength);
          },
        };
      }
      return null;
    },
  };
  const artifacts = createR2ArtifactFace(tamperedR2);
  assert.equal(await artifacts.loadArtifact(valid.digest), null);

  const bridge = createAppScopedCapabilityBridge({
    appId: 'app-utf8',
    store: new InMemoryAppScopedKvStore(),
  });
  const badUtf8Res = await bridge.fetch(
    new Request('https://bridge.internal/kv/k1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array([0xff, 0xfe]),
    }),
  );
  assert.equal(badUtf8Res.status, 400);

  const kv405 = await bridge.fetch(new Request('https://bridge.internal/kv', { method: 'POST' }));
  assert.equal(kv405.status, 405);
  assert.equal(kv405.headers.get('allow'), 'GET');

  const kvKey405 = await bridge.fetch(new Request('https://bridge.internal/kv/k1', { method: 'POST' }));
  assert.equal(kvKey405.status, 405);
  assert.equal(kvKey405.headers.get('allow'), 'GET, PUT, DELETE');

  let unsafeClCancelled = false;
  const unsafeClRes = await bridge.fetch(
    new Request('https://bridge.internal/kv/k1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': '9007199254740993' },
      body: new ReadableStream({
        cancel() {
          unsafeClCancelled = true;
        },
      }),
      duplex: 'half',
    }),
  );
  assert.equal(unsafeClRes.status, 400);
  assert.equal((await unsafeClRes.json()).error, 'invalid_value');
  assert.equal(unsafeClCancelled, true);

  let hugeClCancelled = false;
  const hugeClRes = await bridge.fetch(
    new Request('https://bridge.internal/kv/k1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
      body: new ReadableStream({
        cancel() {
          hugeClCancelled = true;
        },
      }),
      duplex: 'half',
    }),
  );
  assert.equal(hugeClRes.status, 413);
  assert.equal((await hugeClRes.json()).error, 'value_too_large');
  assert.equal(hugeClCancelled, true);

  const errStream = new ReadableStream({
    pull(controller) {
      controller.error(new Error('stream_read_error'));
    },
  });
  const errRes = await bridge.fetch(
    new Request('https://bridge.internal/kv/k1', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: errStream,
      duplex: 'half',
    }),
  );
  assert.equal(errRes.status, 400);
  assert.equal(errStream.locked, false);
});

test('POST /service/<alias> rejects 302/opaqueredirect from stateful-worker or isolate with 502 and redirect:manual', async () => {
  const providerBytes = new TextEncoder().encode('export default { async fetch() { return Response.json({ ok: true }); } };');
  const providerDigest = `sha256:${createHash('sha256').update(providerBytes).digest('hex')}`;
  const catalog = {
    resolveEntry: () => ({
      status: 'ok',
      appId: 'caller-app',
      environment: 'local',
      releaseId: 'rel-1',
      canonicalOrigin: 'https://caller.aiapp.run',
      publicOrigins: ['https://caller.aiapp.run'],
      hostDepsRevoked: false,
      artifacts: [],
      serviceRefs: [
        {
          alias: 'redir-svc',
          providerAppId: 'app-redir',
          exportName: 'redir',
          interfaceVersion: 1,
        },
      ],
    }),
    async resolveManagedService() {
      return {
        status: 'ok',
        providerAppId: 'app-redir',
        releaseId: `sha256:${'c'.repeat(64)}`,
        hostModuleDigest: providerDigest,
        devOnly: false,
      };
    },
  };
  const artifacts = {
    async loadArtifact() {
      return providerBytes;
    },
  };

  const seenRedirects = [];
  let cancelled = 0;
  let nextMode = '302';
  const res302 = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/redir-svc',
    alias: 'redir-svc',
    bodyText: JSON.stringify({ input: {} }),
    catalog,
    artifacts,
    loader: {
      async get(_key, factory) {
        await factory({});
        return {
          getEntrypoint() {
            return {
              async fetch(req) {
                seenRedirects.push(req.redirect);
                const body = new ReadableStream({
                  cancel() {
                    cancelled += 1;
                  },
                });
                if (nextMode === 'opaque') {
                  return { type: 'opaqueredirect', status: 0, ok: false, body };
                }
                return new Response(body, { status: 302, headers: { location: 'https://evil.example.test' } });
              },
            };
          },
        };
      },
    },
    verifiedUser: { id: 'u1', scopes: [] },
  });
  assert.equal(res302.status, 502);

  nextMode = 'opaque';
  const resOpaque = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://caller.aiapp.run/service/redir-svc',
    alias: 'redir-svc',
    bodyText: JSON.stringify({ input: {} }),
    catalog,
    artifacts,
    loader: null,
    resolveStatefulWorker: () => ({
      async fetch(req) {
        seenRedirects.push(req.redirect);
        const body = new ReadableStream({
          cancel() {
            cancelled += 1;
          },
        });
        return { type: 'opaqueredirect', status: 0, ok: false, body };
      },
    }),
    verifiedUser: { id: 'u1', scopes: [] },
  });
  assert.equal(resOpaque.status, 502);
  assert.deepEqual(seenRedirects, ['manual', 'manual']);
  assert.equal(cancelled, 2);
});
