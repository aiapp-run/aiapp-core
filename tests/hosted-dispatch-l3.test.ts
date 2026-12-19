// Hosted dispatch face: POST /host on the hosted entry worker dispatches a
// release-pinned host module through the isolate-dispatcher judgment sequence
// (parse -> consent -> capabilities -> loader.get -> digest pin -> fetch) with
// the real `env.LOADER` Dynamic Worker Loader binding in workerd. Every refusal
// stays fail-closed: the dispatch target must be the active release's
// `host-module` artifact, a revoked host-scope export dependency answers 410,
// and everything else refuses through the dispatcher's own verdict channel.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { pickPort } from './helpers/pickPort.js';

import { canonicalJson, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import { parseSafeJson } from '../src/contracts/safe-json.js';
import type { CompositionLock } from '../src/contracts/types.js';
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import type { D1DatabaseLike } from '../src/runtime/d1-catalog.js';
import { D1HostedCatalogFace } from '../src/runtime/d1-catalog.js';
import type { HostedArtifactRef, HostedEntryResolution, HostedResponse } from '../src/runtime/hosted-entry.js';
import { handleHostedDispatchRequest } from '../src/runtime/hosted-dispatch.js';
import type { HostedLoaderBinding, HostedLoaderWorkerConfig } from '../src/runtime/hosted-dispatch.js';
import { createHostedWorkerHandler } from '../src/runtime/hosted-worker.js';
import { BASELINE_SECURITY_HEADERS } from '../src/runtime/security-headers.js';
import { putVerifiedR2Artifact } from '../src/runtime/r2-artifacts.js';
import type { R2BucketLike } from '../src/runtime/r2-artifacts.js';
import { CatalogUnavailableError } from '../src/runtime/catalog-contract.js';

const ORIGIN = 'https://demo.aiapp.run';
const APP_ID = 'demo';
const ENVIRONMENT = 'local';
const PLUGIN_ID = 'demo-host';
const HANDLE_KEY = 'aiapp-isolate:demo-host';
const COMPATIBILITY_DATE = '2026-07-12';

const CHILD_MODULE_JS =
  'export default { async fetch(request) { const input = await request.json(); return Response.json({ echo: input, service: new URL(request.url).pathname }); } };\n';

function versionedChildModuleJs(version: string): string {
  return `export default { async fetch() { return Response.json({ version: ${JSON.stringify(version)} }); } };\n`;
}

const TOKEN_CHILD_MODULE_JS =
  'let myToken = null; export default { async fetch() { if (myToken === null) myToken = crypto.randomUUID(); return Response.json({ token: myToken }); } };\n';

interface CandidateArtifact {
  readonly role: string;
  readonly digest: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

interface HostCandidate {
  readonly lock: CompositionLock;
  readonly releaseId: string;
  readonly artifacts: readonly CandidateArtifact[];
}

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function makeHostCandidate(hostModuleJs: string = CHILD_MODULE_JS): HostCandidate {
  const encoder = new TextEncoder();
  const indexBytes = encoder.encode(
    '<!doctype html><html><body><h1>host-call-release</h1></body></html>\n',
  );
  const hostBytes = encoder.encode(hostModuleJs);
  const artifacts: CandidateArtifact[] = [
    { role: 'index-html', digest: sha256Digest(indexBytes), mediaType: 'text/html', bytes: indexBytes },
    {
      role: 'host-module',
      digest: sha256Digest(hostBytes),
      mediaType: 'text/javascript',
      bytes: hostBytes,
    },
  ];
  const lock = parseCompositionLock(
    {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: APP_ID, environment: ENVIRONMENT, domains: [ORIGIN] },
      plugins: [
        {
          id: PLUGIN_ID,
          version: '1.0.0',
          source: { kind: 'local' },
          selectedExports: ['host'],
        },
      ],
      hostInterfaceVersion: 1,
      artifacts: artifacts.map((artifact) => ({
        role: artifact.role,
        digest: artifact.digest,
        mediaType: artifact.mediaType,
        byteSize: artifact.bytes.byteLength,
      })),
    },
    { admitPublishedHostedOrigins: true },
  );
  return { lock, releaseId: digestOfJson(lock), artifacts };
}

function hostArtifactOf(candidate: HostCandidate): CandidateArtifact {
  const artifact = candidate.artifacts.find((item) => item.role === 'host-module');
  if (artifact === undefined) throw new Error('Missing host-module artifact');
  return artifact;
}

function expectOkResolution(
  resolution: HostedEntryResolution,
): Extract<HostedEntryResolution, { status: 'ok' }> {
  if (resolution.status !== 'ok') throw new Error(`Expected ok resolution, got ${resolution.status}`);
  return resolution;
}

function dispatchDocument(
  hostDigest: string,
  overrides: Record<string, unknown> = {},
  handleKey: string = HANDLE_KEY,
): Record<string, unknown> {
  return {
    pluginId: PLUGIN_ID,
    environment: 'production',
    handle: { key: handleKey, artifactDigest: hostDigest },
    consent: {
      pluginId: PLUGIN_ID,
      artifactDigest: hostDigest,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: hostDigest }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 100, subRequests: 5 },
    service: 'echo',
    input: { ping: 1 },
    ...overrides,
  };
}

function expectBaselineSecurityHeaders(headers: Headers): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    expect(headers.get(name)).toBe(value);
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface FakeLoaderCall {
  readonly key: string;
  readonly mainModuleText: string;
}

function makeFakeLoader(calls: FakeLoaderCall[]): HostedLoaderBinding {
  return {
    async get(key, factory) {
      const config: HostedLoaderWorkerConfig = await factory({});
      const module = config.modules[config.mainModule];
      const text = typeof module === 'string' ? module : (module?.js ?? '');
      calls.push({ key, mainModuleText: text });
      return {
        getEntrypoint: () => ({
          fetch: async (request: Request) => {
            const body = await request.text();
            return new Response(JSON.stringify({ loaded: key, saw: body }), { status: 200 });
          },
        }),
      };
    },
  };
}

async function requestHosted(
  miniflare: Miniflare,
  hostHeader: string,
  pathname: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    void miniflare.ready.then((bound) => {
      const outgoing = httpRequest(
        {
          hostname: '127.0.0.1',
          port: Number(bound.port),
          path: pathname,
          method: options.method ?? 'GET',
          headers: { ...options.headers, host: hostHeader },
        },
        (incoming) => {
          const chunks: Uint8Array[] = [];
          incoming.on('data', (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)));
          incoming.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(incoming.headers)) {
              if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
            }
            resolve(
              new Response(Buffer.concat(chunks), {
                status: incoming.statusCode ?? 500,
                headers,
              }),
            );
          });
        },
      );
      outgoing.on('error', reject);
      if (options.body !== undefined) outgoing.write(options.body);
      outgoing.end();
    }, reject);
  });
}

function parseRefusalBody(body: string): {
  readonly outcome: string;
  readonly code: string;
  readonly detail: string;
} {
  const parsed: unknown = parseSafeJson(body);
  if (!isRecordValue(parsed)) {
    throw new TypeError(`Refusal body is not an object: ${body}`);
  }
  if (
    typeof parsed['outcome'] !== 'string' ||
    typeof parsed['code'] !== 'string' ||
    typeof parsed['detail'] !== 'string'
  ) {
    throw new TypeError(`Refusal body lacks outcome/code/detail: ${body}`);
  }
  expect(Object.keys(parsed).sort()).toEqual(['code', 'detail', 'outcome']);
  return { outcome: parsed['outcome'], code: parsed['code'], detail: parsed['detail'] };
}

function parseTestR2Bucket(value: unknown): R2BucketLike {
  if (!isRecordValue(value)) throw new TypeError('Miniflare R2 binding is unavailable');
  const get = value['get'];
  const put = value['put'];
  const head = value['head'];
  if (typeof get !== 'function' || typeof put !== 'function' || typeof head !== 'function') {
    throw new TypeError('Miniflare R2 binding has an invalid shape');
  }
  return {
    async get(key) {
      const object: unknown = await Reflect.apply(get, value, [key]);
      if (object === null) return null;
      if (!isRecordValue(object) || typeof object['arrayBuffer'] !== 'function') {
        throw new TypeError('Miniflare R2 object has an invalid shape');
      }
      const arrayBuffer = object['arrayBuffer'];
      return {
        async arrayBuffer(): Promise<ArrayBuffer> {
          const result: unknown = await Reflect.apply(arrayBuffer, object, []);
          if (!(result instanceof ArrayBuffer)) throw new TypeError('Miniflare R2 body is not an ArrayBuffer');
          return result;
        },
      };
    },
    async put(key, bytes, options) {
      await Reflect.apply(put, value, [key, bytes, options]);
    },
    async head(key): Promise<unknown | null> {
      const result: unknown = await Reflect.apply(head, value, [key]);
      return result === null ? null : result;
    },
  };
}

function stubCatalogDb(): D1DatabaseLike {
  return {
    prepare() {
      throw new CatalogUnavailableError('probe outage');
    },
    async batch() {
      return [];
    },
    async exec() {},
  };
}

function stubBucket(): R2BucketLike {
  return {
    async get() {
      return null;
    },
    async put() {},
    async head() {
      return null;
    },
  };
}

async function installHostRelease(
  db: D1DatabaseLike,
  bucket: R2BucketLike,
  candidate: HostCandidate,
  generation = 1,
): Promise<void> {
  const migrationSql = readFileSync(join(process.cwd(), 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8');
  const statements = migrationSql
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((sql) => sql.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await db.prepare(statement).run();
  }
  await db
    .prepare('INSERT OR IGNORE INTO apps(id, name, created_at) VALUES (?, ?, ?)')
    .bind(APP_ID, 'Hosted dispatch test', '2026-12-11T00:00:00.000Z')
    .run();
  await db
    .prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    )
    .bind(
      candidate.releaseId,
      APP_ID,
      ENVIRONMENT,
      candidate.lock.kernel.version,
      candidate.releaseId,
      canonicalJson(candidate.lock),
      '2026-12-11T00:00:01.000Z',
    )
    .run();
  for (const artifact of candidate.lock.artifacts) {
    await db
      .prepare('INSERT INTO release_artifacts(release_id, role, digest, media_type, byte_size) VALUES (?, ?, ?, ?, ?)')
      .bind(candidate.releaseId, artifact.role, artifact.digest, artifact.mediaType, artifact.byteSize)
      .run();
  }
  await db
    .prepare(
      'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, ?) ON CONFLICT(app_id, environment) DO UPDATE SET active_release_id = excluded.active_release_id, release_generation = excluded.release_generation',
    )
    .bind(APP_ID, ENVIRONMENT, candidate.releaseId, generation)
    .run();
  await db
    .prepare('INSERT OR IGNORE INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at) VALUES (?, ?, ?, 0, 1, 1, ?)')
    .bind(ORIGIN, APP_ID, ENVIRONMENT, '2026-12-11T00:00:02.000Z')
    .run();
  for (const artifact of candidate.artifacts) {
    await putVerifiedR2Artifact(bucket, artifact.digest, artifact.bytes, {
      expectedByteSize: artifact.bytes.byteLength,
      contentType: artifact.mediaType,
    });
  }
}

async function revokeHostScopeExportDep(db: D1DatabaseLike, candidate: HostCandidate): Promise<void> {
  const host = hostArtifactOf(candidate);
  await db
    .prepare(
      "INSERT INTO published_exports(source_kind, package_id, package_version, export_name, export_kind, interface_version, artifact_digest, media_type, byte_size, dependencies_json, provider_app_id, revoked, created_at) VALUES ('local', ?, ?, 'host', 'host', NULL, ?, 'text/javascript', ?, '[]', NULL, 1, ?)",
    )
    .bind(PLUGIN_ID, '1.0.0', host.digest, host.bytes.byteLength, '2026-12-11T00:00:03.000Z')
    .run();
  await db
    .prepare(
      "INSERT INTO release_export_deps(release_id, source_kind, package_id, package_version, export_name, export_kind, scope, artifact_digest, direct) VALUES (?, 'local', ?, ?, 'host', 'host', 'host', ?, 1)",
    )
    .bind(candidate.releaseId, PLUGIN_ID, '1.0.0', host.digest)
    .run();
}

interface DispatchMiniflare {
  readonly miniflare: Miniflare;
  readonly db: D1DatabaseLike;
  readonly bucket: R2BucketLike;
}

async function startDispatchMiniflare(
  root: string,
  label: string,
  candidate: HostCandidate,
): Promise<DispatchMiniflare> {
  const bundle = await bundleHostedWorker(join(root, 'bundle'));
  expect(bundle.nodeSpecifiers).toEqual([]);
  const miniflare = new Miniflare({
    modules: true,
    modulesRoot: dirname(bundle.workerPath),
    scriptPath: bundle.workerPath,
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: ['nodejs_compat', 'experimental'],
    host: '127.0.0.1',
    port: await pickPort(),
    d1Databases: { CATALOG_DB: `hosted-dispatch-${label}-catalog` },
    r2Buckets: { ARTIFACTS_BUCKET: `hosted-dispatch-${label}-artifacts` },
    workerLoaders: { LOADER: {} },
  });
  const db = await miniflare.getD1Database('CATALOG_DB');
  const bindings = await miniflare.getBindings();
  const bucket = parseTestR2Bucket(bindings['ARTIFACTS_BUCKET']);
  await installHostRelease(db, bucket, candidate);
  return { miniflare, db, bucket };
}

async function bundleHostedWorker(outDir: string): Promise<{ workerPath: string; nodeSpecifiers: string[] }> {
  const repoRoot = process.cwd();
  const result = await build({
    entryPoints: { worker: join(repoRoot, 'src/runtime/hosted-worker.ts') },
    bundle: true,
    entryNames: '[name]',
    format: 'esm',
    metafile: true,
    outdir: outDir,
    platform: 'neutral',
    external: ['node:*'],
    target: 'es2022',
    logLevel: 'silent',
  });
  const nodeSpecifiers = Object.values(result.metafile.inputs).flatMap((input) =>
    input.imports.map((dependency) => dependency.path).filter((specifier) => specifier.startsWith('node:')),
  );
  return { workerPath: join(outDir, 'worker.js'), nodeSpecifiers };
}

test('hosted worker dispatches a release-pinned host module through env.LOADER in workerd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const candidate = makeHostCandidate();
    stack = await startDispatchMiniflare(root, 'primary', candidate);
    expect((await new D1HostedCatalogFace(stack.db).resolveEntry(ORIGIN)).status).toBe('ok');

    const host = hostArtifactOf(candidate);
    const response = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(dispatchDocument(host.digest)),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('x-aiapp-release')).toBe(candidate.releaseId);
    expectBaselineSecurityHeaders(response.headers);
    const served: unknown = parseSafeJson(await response.text());
    expect(served).toEqual({ echo: { ping: 1 }, service: '/echo' });

    const staticResponse = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/');
    expect(staticResponse.status).toBe(200);

    const protoResponse = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...dispatchDocument(host.digest),
        input: JSON.parse('{"__proto__":{"polluted":true}}') as unknown,
      }),
    });
    expect(protoResponse.status).toBe(400);
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('hosted dispatch refuses consent, release-pin, and capability failures through the dispatcher verdicts in workerd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-refusals-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const candidate = makeHostCandidate();
    stack = await startDispatchMiniflare(root, 'refusals', candidate);
    const host = hostArtifactOf(candidate);

    const postDispatch = async (bodyText: string): Promise<Response> =>
      requestHosted(stack!.miniflare, 'demo.aiapp.run', '/host', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodyText,
      });

    const consentMismatch = await postDispatch(
      JSON.stringify(
        dispatchDocument(host.digest, {
          consent: {
            pluginId: PLUGIN_ID,
            artifactDigest: host.digest,
            decision: 'granted',
            token: deriveIsolateConsentToken({
              pluginId: PLUGIN_ID,
              artifactDigest: `sha256:${'ab'.repeat(32)}`,
            }),
          },
        }),
      ),
    );
    expect(consentMismatch.status).toBe(403);
    expectBaselineSecurityHeaders(consentMismatch.headers);
    expect(parseRefusalBody(await consentMismatch.text())).toEqual({
      outcome: 'refuse',
      code: 'isolate-consent-token-mismatch',
      detail: `consent token does not reproduce the domain-separated binding for (${PLUGIN_ID}, ${host.digest})`,
    });

    const unpinnedDigest = sha256Digest(new TextEncoder().encode('not-the-release-host-module\n'));
    const unpinned = await postDispatch(JSON.stringify(dispatchDocument(unpinnedDigest)));
    expect(unpinned.status).toBe(403);
    expect(parseRefusalBody(await unpinned.text())).toEqual({
      outcome: 'refuse',
      code: 'artifact-digest-pin-mismatch',
      detail: `attested artifact digest ${host.digest} does not match the pinned digest ${unpinnedDigest} — the loaded isolate is not the consented artifact`,
    });

    const capability = await postDispatch(
      JSON.stringify(dispatchDocument(host.digest, { declaredCapabilities: ['secrets'] })),
    );
    expect(capability.status).toBe(403);
    expect(parseRefusalBody(await capability.text())).toEqual({
      outcome: 'refuse',
      code: 'capability-not-declared',
      detail: 'requested capability "appdata" is outside the declared set ["secrets"]',
    });

    const malformed = await postDispatch('{"handle": broken');
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).toBe('aiapp-core: dispatch request rejected\n');

    const getResponse = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/host');
    expect(getResponse.status).toBe(405);
    expect(getResponse.headers.get('allow')).toBe('POST');
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('hosted dispatch answers 410 while a host-scope export dependency is revoked and recovers when it lifts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-revoke-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const candidate = makeHostCandidate();
    stack = await startDispatchMiniflare(root, 'revoke', candidate);
    const host = hostArtifactOf(candidate);
    const document = JSON.stringify(dispatchDocument(host.digest));

    await revokeHostScopeExportDep(stack.db, candidate);
    const revokedResolution = await new D1HostedCatalogFace(stack.db).resolveEntry(ORIGIN);
    expect(revokedResolution.status).toBe('ok');
    expect(expectOkResolution(revokedResolution).hostDepsRevoked).toBe(true);

    const revokedResponse = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: document,
    });
    expect(revokedResponse.status).toBe(410);
    expectBaselineSecurityHeaders(revokedResponse.headers);
    expect(await revokedResponse.text()).toBe('aiapp-core: dispatch revoked\n');

    await stack.db.prepare('DELETE FROM release_export_deps WHERE release_id = ?').bind(candidate.releaseId).run();
    const recoveredResponse = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: document,
    });
    expect(recoveredResponse.status).toBe(200);
    const recoveredResolution = await new D1HostedCatalogFace(stack.db).resolveEntry(ORIGIN);
    expect(expectOkResolution(recoveredResolution).hostDepsRevoked).toBe(false);
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispatch face fails closed on bad documents, unknown origins, catalog outages, and missing artifacts', async () => {
  const candidate = makeHostCandidate();
  const host = hostArtifactOf(candidate);
  const loaderCalls: FakeLoaderCall[] = [];
  const outageCatalog = new D1HostedCatalogFace(stubCatalogDb());

  const unavailable = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: outageCatalog,
    artifacts: { async loadArtifact() { return null; } },
    loader: makeFakeLoader(loaderCalls),
  });
  expect(unavailable.status).toBe(503);
  expect(new TextDecoder().decode(unavailable.body ?? new Uint8Array())).toBe(
    'aiapp-core: dispatch unavailable\n',
  );

  const hostileCatalog = {
    resolveEntry(): never {
      throw new TypeError('probe plain error outside the unavailable envelope');
    },
  };
  const plainErrorOutcome = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: hostileCatalog,
    artifacts: { async loadArtifact() { return null; } },
    loader: makeFakeLoader(loaderCalls),
  });
  expect(plainErrorOutcome.status).toBe(503);
  expect(new TextDecoder().decode(plainErrorOutcome.body ?? new Uint8Array())).toBe(
    'aiapp-core: dispatch unavailable\n',
  );

  const notFound = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://other.aiapp.run/host',
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: { resolveEntry: () => ({ status: 'not-found' }) },
    artifacts: { async loadArtifact() { return null; } },
    loader: makeFakeLoader(loaderCalls),
  });
  expect(notFound.status).toBe(404);
  expect(notFound.body).toBeNull();

  const revoked = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: { resolveEntry: () => ({ status: 'revoked' }) },
    artifacts: { async loadArtifact() { return null; } },
    loader: makeFakeLoader(loaderCalls),
  });
  expect(revoked.status).toBe(404);
  expect(revoked.body).toBeNull();

  const unprovisioned = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: '{}',
    catalog: { resolveEntry: () => ({ status: 'not-found' }) },
    artifacts: { async loadArtifact() { return null; } },
    loader: null,
  });
  expect(unprovisioned.status).toBe(404);

  const handler = createHostedWorkerHandler();
  const noLoaderRoute = await handler(
    new Request(`${ORIGIN}/host`, { method: 'POST', headers: { host: 'demo.aiapp.run' } }),
    { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket() },
  );
  expect(noLoaderRoute.status).toBe(404);
  expect(noLoaderRoute.headers.get('cache-control')).toBe('no-store');

  const fakeCatalog = {
    resolveEntry: () => ({
      status: 'ok' as const,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidate.releaseId,
      canonicalOrigin: ORIGIN,
      publicOrigins: [ORIGIN],
      hostDepsRevoked: false,
      artifacts: candidate.lock.artifacts,
    }),
  };
  const fakeArtifacts = {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      return digest === host.digest ? host.bytes : null;
    },
  };

  const methodGate = await handleHostedDispatchRequest({
    method: 'GET',
    url: `${ORIGIN}/host`,
    bodyText: null,
    catalog: fakeCatalog,
    artifacts: fakeArtifacts,
    loader: makeFakeLoader(loaderCalls),
  });
  expect(methodGate.status).toBe(405);
  expect(methodGate.headers['allow']).toBe('POST');

  for (const badBody of ['not-json', '[]', '42', JSON.stringify({ only: 'one-key' })]) {
    const badDocument = await handleHostedDispatchRequest({
      method: 'POST',
      url: `${ORIGIN}/host`,
      bodyText: badBody,
      catalog: fakeCatalog,
      artifacts: fakeArtifacts,
      loader: makeFakeLoader(loaderCalls),
    });
    expect(badDocument.status, badBody).toBe(400);
    expect(new TextDecoder().decode(badDocument.body ?? new Uint8Array())).toBe(
      'aiapp-core: dispatch request rejected\n',
    );
  }

  const missingArtifact = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: fakeCatalog,
    artifacts: { async loadArtifact() { return null; } },
    loader: makeFakeLoader(loaderCalls),
  });
  expect(missingArtifact.status).toBe(503);
  expect(loaderCalls).toHaveLength(0);

  const driftedModuleText = 'export default { async fetch() { return new Response("drifted"); } };\n';
  const driftedArtifacts = {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      return digest === host.digest ? new TextEncoder().encode(driftedModuleText) : null;
    },
  };
  const drifted = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: fakeCatalog,
    artifacts: driftedArtifacts,
    loader: makeFakeLoader(loaderCalls),
  });
  expect(drifted.status).toBe(403);
  const driftedRefusal = parseRefusalBody(new TextDecoder().decode(drifted.body ?? new Uint8Array()));
  expect(driftedRefusal).toEqual({
    outcome: 'refuse',
    code: 'artifact-digest-pin-mismatch',
    detail: `attested artifact digest sha256:${createHash('sha256').update(driftedModuleText).digest('hex')} does not match the pinned digest ${host.digest} — the loaded isolate is not the consented artifact`,
  });

  loaderCalls.length = 0;
  const dispatched = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: fakeCatalog,
    artifacts: fakeArtifacts,
    loader: makeFakeLoader(loaderCalls),
  });
  expect(dispatched.status).toBe(200);
  expect(dispatched.headers['content-type']).toBe('application/json');
  expect(dispatched.headers['x-aiapp-release']).toBe(candidate.releaseId);
  expectBaselineSecurityHeaders(
    new Headers(Object.entries(dispatched.headers)),
  );
  const dispatchLimits = { cpuMs: 100, subRequests: 5 };
  const expectedCacheKey = `aiapp-hosted-dispatch:${createHash('sha256')
    .update(
      canonicalJson({
        schemaVersion: 1,
        releaseId: candidate.releaseId,
        moduleDigest: host.digest,
        compatibilityDate: '2026-07-12',
        compatibilityFlags: ['nodejs_compat'],
        mainModule: 'main.js',
        limits: dispatchLimits,
        globalOutbound: null,
      }),
    )
    .digest('hex')}`;
  expect(new TextDecoder().decode(dispatched.body ?? new Uint8Array())).toBe(
    JSON.stringify({ loaded: expectedCacheKey, saw: canonicalJson({ ping: 1 }) }),
  );
  expect(loaderCalls).toHaveLength(1);
  expect(loaderCalls[0]?.key).not.toBe(HANDLE_KEY);
  expect(loaderCalls[0]?.key).toBe(expectedCacheKey);
  expect(loaderCalls[0]?.mainModuleText).toBe(CHILD_MODULE_JS);
});

test('catalog entry shapes stay fail-closed: duplicate host-module answers 503, missing or non-sha256 host-module digest answers 404', async () => {
  const candidate = makeHostCandidate();
  const host = hostArtifactOf(candidate);
  const loaderCalls: FakeLoaderCall[] = [];
  const catalogWithArtifacts = (artifacts: readonly HostedArtifactRef[]) => ({
    resolveEntry: () => ({
      status: 'ok' as const,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidate.releaseId,
      canonicalOrigin: ORIGIN,
      publicOrigins: [ORIGIN],
      hostDepsRevoked: false,
      artifacts,
    }),
  });
  const artifactsFace = {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      return digest === host.digest ? host.bytes : null;
    },
  };
  const dispatch = (artifacts: readonly HostedArtifactRef[]): Promise<HostedResponse> =>
    handleHostedDispatchRequest({
      method: 'POST',
      url: `${ORIGIN}/host`,
      bodyText: JSON.stringify(dispatchDocument(host.digest)),
      catalog: catalogWithArtifacts(artifacts),
      artifacts: artifactsFace,
      loader: makeFakeLoader(loaderCalls),
    });

  const duplicatedHostModule: HostedArtifactRef[] = [
    ...candidate.lock.artifacts,
    { role: 'host-module', digest: `sha256:${'cd'.repeat(32)}`, mediaType: 'text/javascript' },
  ];
  const duplicate = await dispatch(duplicatedHostModule);
  expect(duplicate.status).toBe(503);
  expectBaselineSecurityHeaders(new Headers(Object.entries(duplicate.headers)));
  expect(new TextDecoder().decode(duplicate.body ?? new Uint8Array())).toBe(
    'aiapp-core: dispatch unavailable\n',
  );

  const withoutHostModule = candidate.lock.artifacts.filter(
    (artifact) => artifact.role !== 'host-module',
  );
  expect(withoutHostModule.length).toBeGreaterThan(0);
  const missing = await dispatch(withoutHostModule);
  expect(missing.status).toBe(404);
  expect(missing.body).toBeNull();
  expect(missing.headers['content-length']).toBe('0');

  const malformedDigestShapes = [`sha256:${'zz'.repeat(32)}`, `sha256:${'ab'.repeat(31)}`];
  for (const malformedDigest of malformedDigestShapes) {
    const malformedArtifacts = candidate.lock.artifacts.map((artifact) =>
      artifact.role === 'host-module' ? { ...artifact, digest: malformedDigest } : artifact,
    );
    const invalid = await dispatch(malformedArtifacts);
    expect(invalid.status, malformedDigest).toBe(404);
    expect(invalid.body).toBeNull();
  }

  expect(loaderCalls).toHaveLength(0);
});

test('hosted worker without a LOADER binding keeps /host dark while the static face stays served', async () => {
  const handler = createHostedWorkerHandler();
  const env = { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket() };
  const hostRoute = await handler(
    new Request(`${ORIGIN}/host`, { method: 'POST', headers: { host: 'demo.aiapp.run' } }),
    env,
  );
  expect(hostRoute.status).toBe(404);

  const staticRoute = await handler(new Request(`${ORIGIN}/`, { headers: { host: 'demo.aiapp.run' } }), env);
  expect(staticRoute.status).toBe(503);
  expect(await staticRoute.text()).toBe('aiapp-core: catalog unavailable\n');

  const missingBucket = await handler(new Request(`${ORIGIN}/`, { headers: { host: 'demo.aiapp.run' } }), {
    CATALOG_DB: stubCatalogDb(),
  });
  expect(missingBucket.status).toBe(503);
  expect(await missingBucket.text()).toBe('aiapp-core: hosted service unavailable\n');
});

test('dispatch judgments run before any isolate load when the catalog flags revoked host dependencies', async () => {
  const candidate = makeHostCandidate();
  const host = hostArtifactOf(candidate);
  const loaderCalls: FakeLoaderCall[] = [];
  const hostRevokedCatalog = {
    resolveEntry: () => ({
      status: 'ok' as const,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidate.releaseId,
      canonicalOrigin: ORIGIN,
      publicOrigins: [ORIGIN],
      hostDepsRevoked: true,
      artifacts: candidate.lock.artifacts,
    }),
  };
  const response = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest)),
    catalog: hostRevokedCatalog,
    artifacts: { async loadArtifact() { return host.bytes; } },
    loader: makeFakeLoader(loaderCalls),
  });
  expect(response.status).toBe(410);
  expect(new TextDecoder().decode(response.body ?? new Uint8Array())).toBe('aiapp-core: dispatch revoked\n');
  expect(loaderCalls).toHaveLength(0);
});

test('the loader seam confines the dispatched isolate to an empty env, no outbound, the requested limits, and the pinned module', async () => {
  const candidate = makeHostCandidate();
  const host = hostArtifactOf(candidate);
  const requestedLimits = { cpuMs: 100, subRequests: 5 };
  const workerConfigs: HostedLoaderWorkerConfig[] = [];
  const recordingLoader: HostedLoaderBinding = {
    async get(key, factory) {
      workerConfigs.push(await factory({}));
      return {
        getEntrypoint: () => ({
          fetch: async () => new Response(JSON.stringify({ loaded: key }), { status: 200 }),
        }),
      };
    },
  };

  const response = await handleHostedDispatchRequest({
    method: 'POST',
    url: `${ORIGIN}/host`,
    bodyText: JSON.stringify(dispatchDocument(host.digest, { limits: requestedLimits })),
    catalog: {
      resolveEntry: () => ({
        status: 'ok' as const,
        appId: APP_ID,
        environment: ENVIRONMENT,
        releaseId: candidate.releaseId,
        canonicalOrigin: ORIGIN,
        publicOrigins: [ORIGIN],
        hostDepsRevoked: false,
        artifacts: candidate.lock.artifacts,
      }),
    },
    artifacts: { async loadArtifact() { return host.bytes; } },
    loader: recordingLoader,
  });

  expect(response.status).toBe(200);
  expect(workerConfigs).toHaveLength(1);
  const [config] = workerConfigs;
  if (config === undefined) throw new Error('the loader seam was never asked for a worker config');
  expect(config.env).toEqual({});
  expect(config.globalOutbound).toBeNull();
  expect(config.limits).toEqual(requestedLimits);
  expect(config.compatibilityDate).toBe('2026-07-12');
  expect(config.compatibilityFlags).toEqual(['nodejs_compat']);
  expect(config.mainModule).toBe('main.js');
  expect(Object.keys(config.modules)).toEqual(['main.js']);
  const mainModule = config.modules['main.js'];
  expect(typeof mainModule === 'string' ? mainModule : mainModule?.js).toBe(new TextDecoder().decode(host.bytes));
});

test('the same caller handle key across releases executes the new release code in workerd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-cache-release-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const release1 = makeHostCandidate(versionedChildModuleJs('first'));
    stack = await startDispatchMiniflare(root, 'cache-release', release1);
    const sharedKey = 'aiapp-isolate:shared-caller-key';
    const postDispatch = async (candidate: HostCandidate): Promise<Response> =>
      requestHosted(stack!.miniflare, 'demo.aiapp.run', '/host', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(dispatchDocument(hostArtifactOf(candidate).digest, {}, sharedKey)),
      });

    const first = await postDispatch(release1);
    expect(first.status).toBe(200);
    expect(parseSafeJson(await first.text())).toEqual({ version: 'first' });

    const release2 = makeHostCandidate(versionedChildModuleJs('second'));
    await installHostRelease(stack.db, stack.bucket, release2, 2);
    expect((await new D1HostedCatalogFace(stack.db).resolveEntry(ORIGIN)).status).toBe('ok');

    const second = await postDispatch(release2);
    expect(second.status).toBe(200);
    expect(second.headers.get('x-aiapp-release')).toBe(release2.releaseId);
    expect(parseSafeJson(await second.text())).toEqual({ version: 'second' });
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the same release and digest under different limits does not reuse the cached isolate in workerd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-cache-limits-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const candidate = makeHostCandidate(TOKEN_CHILD_MODULE_JS);
    stack = await startDispatchMiniflare(root, 'cache-limits', candidate);
    const host = hostArtifactOf(candidate);
    const dispatchWithLimits = async (limits: { cpuMs: number; subRequests: number }): Promise<string> => {
      const response = await requestHosted(stack!.miniflare, 'demo.aiapp.run', '/host', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(dispatchDocument(host.digest, { limits })),
      });
      expect(response.status).toBe(200);
      const served: unknown = parseSafeJson(await response.text());
      if (!isRecordValue(served)) {
        throw new TypeError(`Dispatch answer is not an object: ${JSON.stringify(served)}`);
      }
      const token = served['token'];
      if (typeof token !== 'string') throw new TypeError('Dispatch answer carries no creation token');
      return token;
    };

    const relaxedToken = await dispatchWithLimits({ cpuMs: 100, subRequests: 0 });
    const tighterToken = await dispatchWithLimits({ cpuMs: 200, subRequests: 5 });
    expect(tighterToken).not.toBe(relaxedToken);

    const repeatToken = await dispatchWithLimits({ cpuMs: 100, subRequests: 0 });
    expect(repeatToken).toBe(relaxedToken);
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the worker shell does not buffer the request body when dispatch cannot proceed', async () => {
  const handler = createHostedWorkerHandler();
  const encoder = new TextEncoder();
  const request = new Request(`${ORIGIN}/host`, {
    method: 'POST',
    headers: { host: 'demo.aiapp.run', 'content-type': 'application/json' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"ping":1}'));
        controller.close();
      },
    }),
    duplex: 'half',
  });
  const response = await handler(request, { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket() });
  expect(response.status).toBe(404);
  await expect(request.text()).resolves.toBe('{"ping":1}');
});

test('a dispatch body over the worker shell byte budget is refused without dispatching in workerd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-bodycap-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const candidate = makeHostCandidate(versionedChildModuleJs('never'));
    stack = await startDispatchMiniflare(root, 'bodycap', candidate);
    const host = hostArtifactOf(candidate);
    const oversized = JSON.stringify(
      dispatchDocument(host.digest, { input: { ping: 1, pad: 'x'.repeat(1024 * 1024) } }),
    );
    const response = await requestHosted(stack.miniflare, 'demo.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(oversized.length) },
      body: oversized,
    });
    expect(response.status).toBe(413);
    expectBaselineSecurityHeaders(response.headers);
    expect(await response.text()).toBe('aiapp-core: dispatch request too large\n');
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dispatch body with no declared length is measured by its accumulated bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-hosted-dispatch-bodystream-'));
  let stack: DispatchMiniflare | undefined;
  try {
    const candidate = makeHostCandidate();
    stack = await startDispatchMiniflare(root, 'bodystream', candidate);
    const host = hostArtifactOf(candidate);
    const budget = 1024 * 1024;
    const documentWithPad = (padLength: number): string =>
      JSON.stringify(dispatchDocument(host.digest, { input: { ping: 1, pad: 'x'.repeat(padLength) } }));
    const post = (body: string): Promise<Response> =>
      requestHosted(stack!.miniflare, 'demo.aiapp.run', '/host', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    const paddedLength = budget - documentWithPad(0).length;
    expect(documentWithPad(paddedLength).length).toBe(budget);

    const atBudget = await post(documentWithPad(paddedLength));
    expect(atBudget.status).toBe(200);
    expect(parseSafeJson(await atBudget.text())).toEqual({
      echo: { ping: 1, pad: 'x'.repeat(paddedLength) },
      service: '/echo',
    });

    const oneOver = await post(documentWithPad(paddedLength + 1));
    expect(oneOver.status).toBe(413);
    expectBaselineSecurityHeaders(oneOver.headers);
    expect(await oneOver.text()).toBe('aiapp-core: dispatch request too large\n');
  } finally {
    await stack?.miniflare.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('declared dispatch body length accepts the byte budget and rejects one byte over', async () => {
  const handler = createHostedWorkerHandler();
  const budget = 1024 * 1024;
  const post = (body: string, declaredLength: number): Promise<Response> =>
    handler(
      new Request(`${ORIGIN}/host`, {
        method: 'POST',
        headers: {
          host: 'demo.aiapp.run',
          'content-type': 'application/json',
          'content-length': String(declaredLength),
        },
        body,
      }),
      { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket(), LOADER: makeFakeLoader([]) },
    );

  const atBudgetBody = JSON.stringify({ pad: 'x'.repeat(budget - 10) });
  expect(new TextEncoder().encode(atBudgetBody).byteLength).toBe(budget);
  const atBudget = await post(atBudgetBody, budget);
  expect(atBudget.status).toBe(503);

  const oneOverBody = JSON.stringify({ pad: 'x'.repeat(budget - 9) });
  expect(new TextEncoder().encode(oneOverBody).byteLength).toBe(budget + 1);
  const oneOver = await post(oneOverBody, budget + 1);
  expect(oneOver.status).toBe(413);
  expectBaselineSecurityHeaders(oneOver.headers);
  expect(await oneOver.text()).toBe('aiapp-core: dispatch request too large\n');
});

test('a declared dispatch body length one over the budget is rejected before the body is read', async () => {
  test.setTimeout(10_000);
  const handler = createHostedWorkerHandler();
  const response = await handler(
    new Request(`${ORIGIN}/host`, {
      method: 'POST',
      headers: {
        host: 'demo.aiapp.run',
        'content-type': 'application/json',
        'content-length': String(1024 * 1024 + 1),
      },
      body: new ReadableStream<Uint8Array>({ start() {} }),
      duplex: 'half',
    }),
    { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket(), LOADER: makeFakeLoader([]) },
  );

  expect(response.status).toBe(413);
  expectBaselineSecurityHeaders(response.headers);
  expect(await response.text()).toBe('aiapp-core: dispatch request too large\n');
});

test('a small declared dispatch body length does not bypass the accumulated byte budget', async () => {
  const handler = createHostedWorkerHandler();
  const oversized = new Uint8Array(1024 * 1024 + 1);
  const response = await handler(
    new Request(`${ORIGIN}/host`, {
      method: 'POST',
      headers: {
        host: 'demo.aiapp.run',
        'content-type': 'application/json',
        'content-length': '10',
      },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(oversized);
          controller.close();
        },
      }),
      duplex: 'half',
    }),
    { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket(), LOADER: makeFakeLoader([]) },
  );

  expect(response.status).toBe(413);
  expectBaselineSecurityHeaders(response.headers);
  expect(await response.text()).toBe('aiapp-core: dispatch request too large\n');
});

test('the dispatch body is decoded as strict UTF-8 across chunk boundaries', async () => {
  const handler = createHostedWorkerHandler();
  const encoder = new TextEncoder();
  const post = (chunks: readonly Uint8Array[]): Promise<Response> =>
    handler(
      new Request(`${ORIGIN}/host`, {
        method: 'POST',
        headers: { host: 'demo.aiapp.run', 'content-type': 'application/json' },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        duplex: 'half',
      }),
      { CATALOG_DB: stubCatalogDb(), ARTIFACTS_BUCKET: stubBucket(), LOADER: makeFakeLoader([]) },
    );
  const rejected = await post([encoder.encode('{"pad":"'), new Uint8Array([0xc3, 0x28]), encoder.encode('"}')]);
  expect(rejected.status).toBe(400);
  expectBaselineSecurityHeaders(rejected.headers);
  expect(await rejected.text()).toBe('aiapp-core: dispatch request rejected\n');

  const split = await post([
    encoder.encode('{"pad":"'),
    new Uint8Array([0xc3]),
    new Uint8Array([0xa9, 0x22, 0x7d]),
  ]);
  expect(split.status).toBe(503);

  const truncated = await post([encoder.encode('{"pad":"'), new Uint8Array([0xc3])]);
  expect(truncated.status).toBe(400);
  expectBaselineSecurityHeaders(truncated.headers);
  expect(await truncated.text()).toBe('aiapp-core: dispatch request rejected\n');
});
