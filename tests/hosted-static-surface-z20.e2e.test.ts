import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  canonicalJson,
  type ArtifactRecord,
  type CompositionLock,
  type Digest,
} from '../src/contracts/index.js';
import { parseSafeJson } from '../src/contracts/safe-json.js';
import { initHello, prepareActivation, activateRelease, revokeEntry, runMigrations } from '../src/control/index.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import { pickPort, testPortBand } from './helpers/pickPort.js';

const APP_ID = 'z20-static-surface';
const ENVIRONMENT = 'local';
const GUIDE_PATH = '/guide/start';
const GUIDE_ROLE = `public-page:${GUIDE_PATH}`;
const FALLBACK_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'";
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const NOSNIFF = 'nosniff';
const FRAME_DENY = 'DENY';
const NO_REFERRER = 'no-referrer';

interface ProbeResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
}

interface ArtifactPart {
  readonly digest: Digest;
  readonly bytes: Buffer;
}

interface ReleaseBuild {
  readonly dir: string;
  readonly releaseId: string;
  readonly artifacts: readonly ArtifactRecord[];
}

function probe(
  port: number,
  method: string,
  reqPath: string,
  hostHeader: string,
  extraHeaders?: Record<string, string>,
): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: { host: hostHeader, ...(extraHeaders ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function artifactPart(content: string): ArtifactPart {
  const bytes = Buffer.from(content, 'utf8');
  const hex = createHash('sha256').update(bytes).digest('hex');
  return { digest: `sha256:${hex}`, bytes };
}

function hostOf(origin: string): string {
  return new URL(origin).host;
}

function etagOver(releaseId: string, body: Buffer): string {
  return `"${createHash('sha256').update(releaseId, 'utf8').update(body).digest('hex')}"`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectBaselineHeaders(label: string, headers: http.IncomingHttpHeaders): void {
  expect(headers['x-content-type-options'], `${label}: x-content-type-options`).toBe(NOSNIFF);
  expect(headers['x-frame-options'], `${label}: x-frame-options`).toBe(FRAME_DENY);
  expect(headers['referrer-policy'], `${label}: referrer-policy`).toBe(NO_REFERRER);
}

function expectExactJsonBody(label: string, raw: Buffer, expected: Record<string, string>): void {
  const parsed: unknown = parseSafeJson(raw.toString('utf8'));
  if (!isRecord(parsed)) {
    throw new Error(`${label}: refusal body is not a JSON object`);
  }
  expect(Object.getOwnPropertyNames(parsed).sort(), `${label}: keys`).toEqual(
    Object.getOwnPropertyNames(expected).sort(),
  );
  expect(parsed, `${label}: value`).toEqual(expected);
}

function expectNotFoundShape(label: string, res: ProbeResult): void {
  expect(res.statusCode, `${label}: status`).toBe(404);
  expect(res.rawBody.byteLength, `${label}: empty body`).toBe(0);
  expect(res.headers['content-length'], `${label}: content-length`).toBe('0');
  expect(res.headers['cache-control'], `${label}: no-store`).toBe('no-store');
  expect(res.headers['etag'], `${label}: no etag`).toBeUndefined();
  expect(res.headers['x-aiapp-release'], `${label}: no release header`).toBeUndefined();
  expect(res.headers['content-type'], `${label}: no content-type`).toBeUndefined();
  expectBaselineHeaders(label, res.headers);
}

function makeStubGateway(): LoaderGateway {
  return {
    async dispatch(_req: LoaderDispatchRequest) {
      throw new Error('z20 static-surface fixture never dispatches');
    },
    stats() {
      return {
        loaderGets: 0,
        loaderBinds: 0,
        codeFetches: 0,
        boundKeys: [],
        businessDispatches: 0,
        unregisteredRejects: 0,
        contractViolations: 0,
        digestFailures: 0,
        lastDispatchAudit: null,
      };
    },
    lastDispatchModuleSample() {
      return null;
    },
    async dispose() {},
  };
}

const indexHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Z20 Home</title></head>' +
  '<body><main><h1>z20 home</h1></main></body></html>\n';
const detailHtml =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Z20 Detail</title></head>' +
  '<body><main><h1>z20 detail</h1></main></body></html>\n';
const guideHtmlR1 =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Z20 Guide</title></head>' +
  '<body><main><h1>z20 guide r1</h1></main></body></html>\n';
const guideHtmlR2 = guideHtmlR1.replace('r1', 'r2');
const clientScript = 'export const z20Client = "static-surface";\n';
const hostModuleSource = 'export default { services: { greet: () => ({ ok: true }) } };\n';

const index = artifactPart(indexHtml);
const detail = artifactPart(detailHtml);
const guideR1 = artifactPart(guideHtmlR1);
const guideR2 = artifactPart(guideHtmlR2);
const client = artifactPart(clientScript);
const host = artifactPart(hostModuleSource);

function artifactRecords(guide: ArtifactPart): ArtifactRecord[] {
  return [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
    { role: 'public-detail', digest: detail.digest, mediaType: 'text/html', byteSize: detail.bytes.byteLength },
    { role: 'client-script', digest: client.digest, mediaType: 'text/javascript', byteSize: client.bytes.byteLength },
    { role: GUIDE_ROLE, digest: guide.digest, mediaType: 'text/html', byteSize: guide.bytes.byteLength },
    { role: 'host-module', digest: host.digest, mediaType: 'text/javascript', byteSize: host.bytes.byteLength },
  ];
}

function indexOnlyArtifactRecords(): ArtifactRecord[] {
  return [
    { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
    { role: 'public-detail', digest: detail.digest, mediaType: 'text/html', byteSize: detail.bytes.byteLength },
    { role: 'client-script', digest: client.digest, mediaType: 'text/javascript', byteSize: client.bytes.byteLength },
    { role: 'host-module', digest: host.digest, mediaType: 'text/javascript', byteSize: host.bytes.byteLength },
  ];
}

function buildRelease(
  root: string,
  name: string,
  domains: readonly string[],
  pages: readonly { readonly path: string; readonly artifactDigest: Digest }[],
  artifacts: readonly ArtifactRecord[],
  dbPath: string,
  allowedOrigins?: readonly string[],
): ReleaseBuild {
  const dir = join(root, name);
  const artifactsDir = join(dir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const bytesByHex = new Map<string, Buffer>();
  for (const record of artifacts) {
    const bytes = artifactBytesByDigest.get(record.digest);
    if (bytes === undefined) throw new Error(`buildRelease: missing artifact bytes for ${record.digest}`);
    bytesByHex.set(record.digest.slice('sha256:'.length), bytes);
  }
  for (const [hex, bytes] of bytesByHex) {
    writeFileSync(join(artifactsDir, hex), bytes);
  }
  const lock: CompositionLock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: APP_ID, environment: ENVIRONMENT, domains: [...domains] },
    plugins: [
      {
        id: 'z20-static-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'detail', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: [...artifacts],
    ...(pages.length > 0 ? { publicPages: [...pages] } : {}),
  };
  writeFileSync(join(dir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  const allowlist = allowedOrigins ?? domains;
  return { dir, releaseId: initHello({ dbPath, workDir: dir, allowedOrigins: [...allowlist] }).releaseId, artifacts };
}

const artifactBytesByDigest: ReadonlyMap<Digest, Buffer> = new Map<Digest, Buffer>([
  [index.digest, index.bytes],
  [detail.digest, detail.bytes],
  [guideR1.digest, guideR1.bytes],
  [guideR2.digest, guideR2.bytes],
  [client.digest, client.bytes],
  [host.digest, host.bytes],
]);

let dbPath = '';
let fixtureRoot = '';
let server: DevServer | undefined;
let originA = '';
let releaseR1 = '';
let releaseR2 = '';
let guideR1Etag = '';
let activateR2: (() => void) | undefined;
let activateR3: (() => void) | undefined;
let activateR5: (() => void) | undefined;
let orphanLockDir = '';
let sitemapServer: DevServer | undefined;
let sitemapRevokedOriginalCanonical = '';
let sitemapFirstPublicOrigin = '';
let sitemapCanonicalOrigin = '';

test.describe('Z20 hosted static surface', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    const port = await pickPort(testPortBand({ min: 19910, max: 19919 }));
    originA = `http://127.0.0.1:${String(port)}`;
    fixtureRoot = mkdtempSync(join(tmpdir(), 'aiapp-z20-static-surface-'));
    dbPath = join(fixtureRoot, 'catalog.sqlite');
    runMigrations(dbPath);

    const r1 = buildRelease(
      fixtureRoot,
      'r1',
      [originA],
      [{ path: GUIDE_PATH, artifactDigest: guideR1.digest }],
      artifactRecords(guideR1),
      dbPath,
    );
    releaseR1 = r1.releaseId;
    guideR1Etag = etagOver(releaseR1, guideR1.bytes);

    const r2 = buildRelease(
      fixtureRoot,
      'r2',
      [originA],
      [{ path: GUIDE_PATH, artifactDigest: guideR2.digest }],
      artifactRecords(guideR2),
      dbPath,
    );
    releaseR2 = r2.releaseId;
    for (const record of r2.artifacts) {
      copyFileSync(
        join(r2.dir, 'artifacts', record.digest.slice('sha256:'.length)),
        join(r1.dir, 'artifacts', record.digest.slice('sha256:'.length)),
      );
    }
    activateR2 = (): void => {
      const prep = prepareActivation({
        dbPath,
        workDir: r1.dir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r2.releaseId,
      });
      activateRelease({
        dbPath,
        workDir: r1.dir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });
    };

    const r3 = buildRelease(
      fixtureRoot,
      'r3',
      [originA],
      [],
      indexOnlyArtifactRecords(),
      dbPath,
    );
    activateR3 = (): void => {
      const prep = prepareActivation({
        dbPath,
        workDir: r1.dir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r3.releaseId,
      });
      activateRelease({
        dbPath,
        workDir: r1.dir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });
    };

    const r5 = buildRelease(
      fixtureRoot,
      'r5',
      [originA],
      [],
      [
        { role: 'index-html', digest: index.digest, mediaType: 'text/html', byteSize: index.bytes.byteLength },
        { role: 'client-script', digest: client.digest, mediaType: 'text/javascript', byteSize: client.bytes.byteLength },
        { role: 'host-module', digest: host.digest, mediaType: 'text/javascript', byteSize: host.bytes.byteLength },
      ],
      dbPath,
    );
    activateR5 = (): void => {
      const prep = prepareActivation({
        dbPath,
        workDir: r1.dir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r5.releaseId,
      });
      activateRelease({
        dbPath,
        workDir: r1.dir,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: prep.targetReleaseId,
        expectedReleaseGeneration: prep.expectedReleaseGeneration,
      });
    };

    const r4Dir = join(fixtureRoot, 'r4');
    const r4ArtifactsDir = join(r4Dir, 'artifacts');
    mkdirSync(r4ArtifactsDir, { recursive: true });
    for (const record of artifactRecords(guideR1)) {
      const bytes = artifactBytesByDigest.get(record.digest);
      if (bytes === undefined) throw new Error(`missing R4 artifact bytes for ${record.digest}`);
      writeFileSync(join(r4ArtifactsDir, record.digest.slice('sha256:'.length)), bytes);
    }
    const r4Lock: CompositionLock = {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: APP_ID, environment: ENVIRONMENT, domains: [originA] },
      plugins: [
        {
          id: 'z20-static-plugin',
          version: '0.1.0',
          source: { kind: 'local' },
          selectedExports: ['shell', 'detail', 'client', 'host'],
        },
      ],
      hostInterfaceVersion: 1,
      artifacts: artifactRecords(guideR1),
    };
    writeFileSync(join(r4Dir, 'lock.json'), `${canonicalJson(r4Lock)}\n`, 'utf8');
    orphanLockDir = r4Dir;

    server = await startDevServer({ dbPath, workDir: r1.dir, port, gateway: makeStubGateway() });

    const sitemapPort = await pickPort(testPortBand({ min: 19910, max: 19919 }));
    sitemapRevokedOriginalCanonical = `http://127.0.0.1:${String(sitemapPort)}`;
    sitemapFirstPublicOrigin = `http://127.0.0.1:${String(await pickPort(testPortBand({ min: 19910, max: 19919 })))}`;
    sitemapCanonicalOrigin = `http://127.0.0.1:${String(await pickPort(testPortBand({ min: 19910, max: 19919 })))}`;
    const sitemapDb = join(fixtureRoot, 'sitemap-catalog.sqlite');
    runMigrations(sitemapDb);
    const sitemapAllowlist = [sitemapRevokedOriginalCanonical, sitemapFirstPublicOrigin, sitemapCanonicalOrigin];
    buildRelease(
      fixtureRoot,
      'sitemap-r1',
      [sitemapRevokedOriginalCanonical, sitemapFirstPublicOrigin],
      [],
      indexOnlyArtifactRecords(),
      sitemapDb,
      sitemapAllowlist,
    );
    buildRelease(
      fixtureRoot,
      'sitemap-r2',
      [sitemapCanonicalOrigin],
      [],
      indexOnlyArtifactRecords(),
      sitemapDb,
      sitemapAllowlist,
    );
    revokeEntry({ dbPath: sitemapDb, origin: sitemapRevokedOriginalCanonical });
    sitemapServer = await startDevServer({ dbPath: sitemapDb, workDir: join(fixtureRoot, 'sitemap-r1'), port: sitemapPort, gateway: makeStubGateway() });
  });

  test.afterAll(async () => {
    await server?.close().catch(() => {});
    server = undefined;
    await sitemapServer?.close().catch(() => {});
    sitemapServer = undefined;
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function port(): number {
    if (server === undefined) throw new Error('fixture server missing');
    return server.port;
  }

  function sitemapPort(): number {
    if (sitemapServer === undefined) throw new Error('sitemap fixture server missing');
    return sitemapServer.port;
  }

  function requireActivation(name: 'R2' | 'R3' | 'R5'): () => void {
    const activate = name === 'R2' ? activateR2 : name === 'R3' ? activateR3 : activateR5;
    if (activate === undefined) throw new Error(`fixture ${name} activation missing`);
    return activate;
  }

  test('1. static HTML pages carry the pinned 200 shape with an etag derived from release id and exact body bytes', async () => {
    const host = hostOf(originA);

    const home = await probe(port(), 'GET', '/', host);
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(home.headers['content-length']).toBe(String(index.bytes.byteLength));
    expect(home.headers['x-aiapp-release']).toBe(releaseR1);
    expect(home.headers['cache-control']).toBeUndefined();
    expect(home.headers['etag']).toBe(etagOver(releaseR1, index.bytes));
    expect(home.headers['link']).toBe(`<${originA}/>; rel="canonical"`);
    expect(home.headers['server-timing']).toBe(`aiapppage;desc="${releaseR1}", aiapphost;desc="1"`);
    expect(home.headers['content-security-policy']).toBe(FALLBACK_CSP);
    expectBaselineHeaders('GET /', home.headers);
    expect(home.rawBody.equals(index.bytes)).toBe(true);

    const detailRes = await probe(port(), 'GET', '/detail', host);
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.headers['etag']).toBe(etagOver(releaseR1, detail.bytes));
    expect(detailRes.headers['link']).toBe(`<${originA}/detail>; rel="canonical"`);
    expect(detailRes.headers['content-security-policy']).toBe(FALLBACK_CSP);
    expectBaselineHeaders('GET /detail', detailRes.headers);
    expect(detailRes.rawBody.equals(detail.bytes)).toBe(true);

    const guide = await probe(port(), 'GET', GUIDE_PATH, host);
    expect(guide.statusCode).toBe(200);
    expect(guide.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(guide.headers['x-aiapp-release']).toBe(releaseR1);
    expect(guide.headers['etag']).toBe(etagOver(releaseR1, guideR1.bytes));
    expect(guide.headers['link']).toBe(`<${originA}${GUIDE_PATH}>; rel="canonical"`);
    expect(guide.headers['server-timing']).toBe(`aiapppage;desc="${releaseR1}", aiapphost;desc="1"`);
    expect(guide.headers['content-security-policy']).toBe(FALLBACK_CSP);
    expectBaselineHeaders(`GET ${GUIDE_PATH}`, guide.headers);
    expect(guide.rawBody.equals(guideR1.bytes)).toBe(true);

    const asset = await probe(port(), 'GET', `/assets/${client.digest.slice('sha256:'.length)}.js`, host);
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(asset.headers['cache-control']).toBeUndefined();
    expect(asset.headers['etag']).toBe(etagOver(releaseR1, client.bytes));
    expect(asset.headers['content-security-policy']).toBeUndefined();
    expectBaselineHeaders('GET /assets/*.js', asset.headers);
    expect(asset.rawBody.equals(client.bytes)).toBe(true);

    const notModified = await probe(port(), 'GET', GUIDE_PATH, host, { 'if-none-match': guideR1Etag });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.rawBody.byteLength).toBe(0);
    expect(notModified.headers['etag']).toBe(guideR1Etag);
    expect(notModified.headers['x-aiapp-release']).toBe(releaseR1);
    expect(notModified.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(notModified.headers['content-security-policy']).toBe(FALLBACK_CSP);
    expectBaselineHeaders(`GET ${GUIDE_PATH} 304`, notModified.headers);

    const stale = await probe(port(), 'GET', GUIDE_PATH, host, { 'if-none-match': `"${'0'.repeat(64)}"` });
    expect(stale.statusCode).toBe(200);
    expect(stale.rawBody.equals(guideR1.bytes)).toBe(true);
    expect(stale.headers['etag']).toBe(guideR1Etag);

    const miss = await probe(port(), 'GET', '/no-such-page', host);
    expectNotFoundShape('GET /no-such-page 404', miss);
  });

  test('2. content negotiation: explicit HTML acceptance serves, refused media types answer 406 with the named envelope, malformed Accept answers 400', async () => {
    const host = hostOf(originA);

    const exactHtml = await probe(port(), 'GET', '/', host, { accept: 'text/html' });
    expect(exactHtml.statusCode).toBe(200);
    const typeWildcard = await probe(port(), 'GET', '/detail', host, { accept: 'text/*' });
    expect(typeWildcard.statusCode).toBe(200);
    const fullWildcard = await probe(port(), 'GET', GUIDE_PATH, host, { accept: '*/*' });
    expect(fullWildcard.statusCode).toBe(200);

    const notAcceptable = await probe(port(), 'GET', '/', host, { accept: 'application/json' });
    expect(notAcceptable.statusCode).toBe(406);
    expect(notAcceptable.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(notAcceptable.headers['cache-control']).toBe('no-store');
    expect(notAcceptable.headers['etag']).toBeUndefined();
    expect(notAcceptable.headers['x-aiapp-release']).toBeUndefined();
    expectBaselineHeaders('GET / 406', notAcceptable.headers);
    expectExactJsonBody('GET / 406 body', notAcceptable.rawBody, {
      error: 'not-acceptable',
      message: 'not acceptable: text/html',
    });

    const qZero = await probe(port(), 'GET', GUIDE_PATH, host, { accept: 'text/html;q=0' });
    expect(qZero.statusCode).toBe(406);
    expectExactJsonBody(`GET ${GUIDE_PATH} 406 body`, qZero.rawBody, {
      error: 'not-acceptable',
      message: 'not acceptable: text/html',
    });

    const sitemapRefused = await probe(port(), 'GET', '/sitemap.xml', host, { accept: 'text/html' });
    expect(sitemapRefused.statusCode).toBe(406);
    expectExactJsonBody('GET /sitemap.xml 406 body', sitemapRefused.rawBody, {
      error: 'not-acceptable',
      message: 'not acceptable: application/xml',
    });
    const sitemapAccepted = await probe(port(), 'GET', '/sitemap.xml', host, { accept: 'application/xml' });
    expect(sitemapAccepted.statusCode).toBe(200);

    const assetRefused = await probe(
      port(),
      'GET',
      `/assets/${client.digest.slice('sha256:'.length)}.js`,
      host,
      { accept: 'text/html' },
    );
    expect(assetRefused.statusCode).toBe(406);
    expectExactJsonBody('GET /assets 406 body', assetRefused.rawBody, {
      error: 'not-acceptable',
      message: 'not acceptable: text/javascript',
    });

    const malformed = await probe(port(), 'GET', '/', host, { accept: 'text/html;q=2' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers['cache-control']).toBe('no-store');
    expect(malformed.headers['etag']).toBeUndefined();
    expectBaselineHeaders('GET / 400 malformed accept', malformed.headers);
    expectExactJsonBody('GET / 400 body', malformed.rawBody, {
      error: 'malformed-header',
      message: 'malformed "accept" request header',
    });

    const detailRefused = await probe(port(), 'GET', '/detail', host, { accept: 'application/json' });
    expect(detailRefused.statusCode).toBe(406);
    expect(detailRefused.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(detailRefused.headers['cache-control']).toBe('no-store');
    expect(detailRefused.headers['etag']).toBeUndefined();
    expect(detailRefused.headers['x-aiapp-release']).toBeUndefined();
    expectBaselineHeaders('GET /detail 406', detailRefused.headers);
    expectExactJsonBody('GET /detail 406 body', detailRefused.rawBody, {
      error: 'not-acceptable',
      message: 'not acceptable: text/html',
    });

    const detailMalformed = await probe(port(), 'GET', '/detail', host, { accept: 'text/html;q=2' });
    expect(detailMalformed.statusCode).toBe(400);
    expect(detailMalformed.headers['etag']).toBeUndefined();
    expectBaselineHeaders('GET /detail 400 malformed accept', detailMalformed.headers);
    expectExactJsonBody('GET /detail 400 body', detailMalformed.rawBody, {
      error: 'malformed-header',
      message: 'malformed "accept" request header',
    });
  });

  test('3. methods outside GET/HEAD never reach the static face and answer the bare 404 shape', async () => {
    const host = hostOf(originA);
    for (const [method, reqPath] of [
      ['POST', '/'],
      ['PUT', '/detail'],
      ['DELETE', GUIDE_PATH],
      ['OPTIONS', '/'],
    ] as const) {
      const res = await probe(port(), method, reqPath, host);
      expectNotFoundShape(`${method} ${reqPath}`, res);
      expect(res.headers['allow'], `${method} ${reqPath}: no allow header`).toBeUndefined();
    }
  });

  test('4. path normalization: dot segments collapse before matching, everything else stays exact', async () => {
    const host = hostOf(originA);

    const collapsed = await probe(port(), 'GET', '/a/../guide/start', host);
    expect(collapsed.statusCode).toBe(200);
    expect(collapsed.rawBody.equals(guideR1.bytes)).toBe(true);

    const missPaths = [
      '/GUIDE/START',
      `${GUIDE_PATH}/`,
      '/guide//start',
      '/guide/start%2f',
      '/guide/%73tart',
      '/guide/%2e%2e/start',
    ];
    for (const missPath of missPaths) {
      const res = await probe(port(), 'GET', missPath, host);
      expectNotFoundShape(`GET ${missPath} 404`, res);
    }

    const leadingDoubleSlash = await probe(port(), 'GET', '//guide/start', host);
    expect(leadingDoubleSlash.statusCode).toBe(400);
    expect(leadingDoubleSlash.rawBody.byteLength).toBe(0);
    expectBaselineHeaders('GET //guide/start 400', leadingDoubleSlash.headers);

    const backslash = await probe(port(), 'GET', '/guide\\start', host);
    expect(backslash.statusCode).toBe(400);
    expect(backslash.rawBody.byteLength).toBe(0);
    expectBaselineHeaders('GET backslash path 400', backslash.headers);
  });

  test('5. sitemap.xml is generated from the canonical origin with the pinned XML document and media type', async () => {
    const host = hostOf(originA);
    const expectedDoc =
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NS}">\n` +
      `  <url>\n    <loc>${originA}/</loc>\n  </url>\n</urlset>\n`;
    const expectedBytes = Buffer.from(expectedDoc, 'utf8');

    const res = await probe(port(), 'GET', '/sitemap.xml', host);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(res.headers['content-length']).toBe(String(expectedBytes.byteLength));
    expect(res.headers['x-aiapp-release']).toBe(releaseR1);
    expect(res.headers['etag']).toBeUndefined();
    expect(res.headers['content-security-policy']).toBeUndefined();
    expectBaselineHeaders('GET /sitemap.xml', res.headers);
    expect(res.rawBody.equals(expectedBytes)).toBe(true);

    const head = await probe(port(), 'HEAD', '/sitemap.xml', host);
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(head.headers['content-length']).toBe(String(expectedBytes.byteLength));
    expect(head.rawBody.byteLength).toBe(0);
  });
  test('6. sitemap and canonical link prefer the live canonical origin over the first public origin', async () => {
    // Fixture state (built through initHello/revokeEntry only): the first
    // registration's canonical origin (the sitemap server's bound port) is now
    // revoked; the second registration's first domain holds the canonical bit;
    // the first registration's alias is the first LIVE entry by insertion
    // order, so the two origin sources differ.
    const sitemapHost = sitemapFirstPublicOrigin.slice('http://'.length);
    const home = await probe(sitemapPort(), 'GET', '/', sitemapHost);
    expect(home.statusCode).toBe(200);
    expect(home.headers['link']).toBe(`<${sitemapCanonicalOrigin}/>; rel="canonical"`);

    const res = await probe(sitemapPort(), 'GET', '/sitemap.xml', sitemapHost);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/xml; charset=utf-8');
    const expectedDoc =
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NS}">\n` +
      `  <url>\n    <loc>${sitemapCanonicalOrigin}/</loc>\n  </url>\n</urlset>\n`;
    expect(res.rawBody.equals(Buffer.from(expectedDoc, 'utf8'))).toBe(true);
  });

  test('7. public-page cache identity: a literal role key serves, activation rotates bytes and etag, a dropped page becomes unreadable', async () => {
    const host = hostOf(originA);

    const before = await probe(port(), 'GET', GUIDE_PATH, host);
    expect(before.statusCode).toBe(200);
    expect(before.rawBody.equals(guideR1.bytes)).toBe(true);

    requireActivation('R2')();

    const afterR2 = await probe(port(), 'GET', GUIDE_PATH, host);
    expect(afterR2.statusCode).toBe(200);
    expect(afterR2.headers['x-aiapp-release']).toBe(releaseR2);
    const r2Etag = etagOver(releaseR2, guideR2.bytes);
    expect(afterR2.headers['etag']).toBe(r2Etag);
    expect(afterR2.rawBody.equals(guideR2.bytes)).toBe(true);

    const staleValidator = await probe(port(), 'GET', GUIDE_PATH, host, { 'if-none-match': guideR1Etag });
    expect(staleValidator.statusCode).toBe(200);
    expect(staleValidator.rawBody.equals(guideR2.bytes)).toBe(true);

    requireActivation('R3')();

    const dropped = await probe(port(), 'GET', GUIDE_PATH, host);
    expectNotFoundShape(`GET ${GUIDE_PATH} dropped by R3`, dropped);

    const staleAfterDrop = await probe(port(), 'GET', GUIDE_PATH, host, { 'if-none-match': r2Etag });
    expect(staleAfterDrop.statusCode).toBe(404);

    const home = await probe(port(), 'GET', '/', host);
    expect(home.statusCode).toBe(200);
    expect(home.headers['x-aiapp-release']).not.toBe(releaseR1);
    expect(home.rawBody.equals(index.bytes)).toBe(true);
    expect(home.headers['etag']).not.toBe(etagOver(releaseR1, index.bytes));

    requireActivation('R5')();

    const detailWithoutRole = await probe(port(), 'GET', '/detail', host);
    expectNotFoundShape('GET /detail without a public-detail role (R5)', detailWithoutRole);

    let orphanRefusal: unknown = null;
    try {
      initHello({ dbPath, workDir: orphanLockDir, allowedOrigins: [originA] });
    } catch (err) {
      orphanRefusal = err;
    }
    if (!(orphanRefusal instanceof Error)) {
      throw new Error('initHello succeeded: the orphan public-page:<path> artifact was not refused');
    }
    expect(orphanRefusal.message).toContain('but lock.publicPages is missing');
  });

});
