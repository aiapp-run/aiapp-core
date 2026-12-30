import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { expect, test } from '@playwright/test';

import { createHostedRequestHandler, makeArtifactFace, resolveFramePolicy } from '../scripts/hosted-serve.js';
import {
  FRAME_EMBEDDING_DENY_POLICY,
  type FrameEmbeddingPolicy,
} from '../src/runtime/frame-policy.js';
import {
  HostedCatalogUnavailableError,
  handleHostedRequest,
  type HostedArtifactFace,
  type HostedArtifactRef,
  type HostedCatalogFace,
  type HostedEntryResolution,
} from '../src/runtime/hosted-entry.js';
import { parseConfiguredPortBand, pickPort, releasePorts } from './helpers/pickPort.js';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>Demo hosted app</title>
  </head>
  <body>
    <h1>托管静态应用已打开</h1>
    <p id="hosted-marker">hosted-static-ok</p>
  </body>
</html>
`;

const CLIENT_JS = `document.getElementById('hosted-marker')?.setAttribute('data-hosted', 'yes');
`;

function artifact(role: string, bytes: Uint8Array, mediaType: string): HostedArtifactRef {
  return { role, digest: `sha256:${sha256Hex(bytes)}`, mediaType };
}

const RELEASE_ID = `sha256:${sha256Hex(Buffer.from('lock-bytes'))}`;

interface FacesOverrides {
  resolution?: HostedEntryResolution;
  catalogThrow?: () => never;
  artifactBytes?: (digest: string) => Uint8Array | null;
}

function makeFaces(indexBytes: Uint8Array, jsBytes: Uint8Array, overrides: FacesOverrides = {}): {
  catalog: HostedCatalogFace;
  artifacts: HostedArtifactFace;
} {
  const artifacts: HostedArtifactRef[] = [
    artifact('index-html', indexBytes, 'text/html'),
    artifact('client-script', jsBytes, 'text/javascript'),
  ];
  const catalog: HostedCatalogFace = {
    resolveEntry(origin: string): HostedEntryResolution {
      if (overrides.catalogThrow !== undefined) return overrides.catalogThrow();
      return overrides.resolution ?? {
        status: 'ok',
        appId: 'demo',
        environment: 'local',
        releaseId: RELEASE_ID,
        canonicalOrigin: origin,
        publicOrigins: [origin],
        hostDepsRevoked: false,
        artifacts,
      };
    },
  };
  const artifactFace: HostedArtifactFace = {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      if (overrides.artifactBytes !== undefined) return overrides.artifactBytes(digest);
      if (digest === artifacts[0]?.digest) return indexBytes;
      if (digest === artifacts[1]?.digest) return jsBytes;
      return null;
    },
  };
  return { catalog, artifacts: artifactFace };
}

function request(url: string, method = 'GET'): { method: string; url: string } {
  return { method, url };
}

test.describe('hosted-entry fail-closed face', () => {
  test('serves the digest-pinned index-html at / with canonical link and release header', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const response = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['x-aiapp-release']).toBe(RELEASE_ID);
    expect(response.headers['link']).toBe(`<http://demo.localhost:19940/>; rel="canonical"`);
    expect(response.headers['content-security-policy']).toBe(
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'",
    );
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.body === null ? '' : Buffer.from(response.body).toString('utf8')).toBe(INDEX_HTML);
    expect(response.headers['etag']).toBe(`"${RELEASE_ID}:sha256:${sha256Hex(Buffer.from(INDEX_HTML, 'utf8'))}"`);
  });

  test('serves a client-script asset by digest path and answers 404 for unknown asset hex', async () => {
    const jsBytes = Buffer.from(CLIENT_JS, 'utf8');
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), jsBytes);
    const ok = await handleHostedRequest({
      ...request(`http://demo.localhost:19940/assets/${sha256Hex(jsBytes)}.js`),
      catalog,
      artifacts,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(ok.body === null ? '' : Buffer.from(ok.body).toString('utf8')).toBe(CLIENT_JS);

    const unknown = await handleHostedRequest({
      ...request(`http://demo.localhost:19940/assets/${'0'.repeat(64)}.js`),
      catalog,
      artifacts,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toBeNull();
  });

  test('HEAD mirrors headers with a null body; non-read methods answer 405 with Allow', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const head = await handleHostedRequest({
      ...request('http://demo.localhost:19940/', 'HEAD'),
      catalog,
      artifacts,
    });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(head.headers['content-length']).toBe(String(Buffer.byteLength(INDEX_HTML, 'utf8')));

    const post = await handleHostedRequest({
      ...request('http://demo.localhost:19940/', 'POST'),
      catalog,
      artifacts,
    });
    expect(post.status).toBe(405);
    expect(post.headers['allow']).toBe('GET, HEAD');
    expect(post.headers['x-frame-options']).toBe('DENY');
    expect(post.headers['x-content-type-options']).toBe('nosniff');
    expect(post.body === null ? '' : Buffer.from(post.body).toString('utf8')).toContain('method-not-allowed');
  });

  test('unknown host, revoked entry, and non-servable origins all answer bare 404', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const unknown = await handleHostedRequest({
      ...request('http://nope.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({ status: 'not-found' }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toBeNull();
    expect(unknown.headers['x-frame-options']).toBe('DENY');
    expect(unknown.headers['x-content-type-options']).toBe('nosniff');
    expect(unknown.headers['cache-control']).toBe('no-store');

    const revoked = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: { resolveEntry: () => ({ status: 'revoked' }) } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(revoked.status).toBe(404);
    expect(revoked.body).toBeNull();
    expect(revoked.headers['x-frame-options']).toBe('DENY');

    for (const badUrl of [
      'ftp://demo.localhost:19940/',
      'http://user:pass@demo.localhost:19940/',
      'not-a-url',
      '',
    ]) {
      const bad = await handleHostedRequest({ method: 'GET', url: badUrl, catalog, artifacts });
      expect(bad.status).toBe(404);
      expect(bad.headers['x-frame-options']).toBe('DENY');
    }
  });

  test('digest mismatch and missing artifact bytes answer 503 fail-closed before any body', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'), {
      artifactBytes: () => Buffer.from('tampered bytes', 'utf8'),
    });
    const mismatch = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
    });
    expect(mismatch.status).toBe(503);
    expect(mismatch.headers['cache-control']).toBe('no-store');
    expect(mismatch.body === null ? '' : Buffer.from(mismatch.body).toString('utf8')).not.toContain('hosted-static-ok');

    const missing = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts: { loadArtifact: async () => null },
    });
    expect(missing.status).toBe(503);
    expect(missing.headers['x-frame-options']).toBe('DENY');
    expect(missing.headers['x-content-type-options']).toBe('nosniff');
  });

  test('catalog unavailability maps to 503; release without index-html role answers 404', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'), {
      catalogThrow: () => {
        throw new HostedCatalogUnavailableError('catalog unavailable');
      },
    });
    const unavailable = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers['cache-control']).toBe('no-store');
    expect(unavailable.headers['x-frame-options']).toBe('DENY');

    const shellless = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: RELEASE_ID,
          canonicalOrigin: null,
          publicOrigins: [],
          hostDepsRevoked: false,
          artifacts: [],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(shellless.status).toBe(404);
    expect(shellless.body).toBeNull();
    expect(shellless.headers['content-length']).toBe('0');
    expect(shellless.headers['x-frame-options']).toBe('DENY');

    const roleless = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: RELEASE_ID,
          canonicalOrigin: null,
          publicOrigins: [],
          hostDepsRevoked: false,
          artifacts: [artifact('client-script', Buffer.from(CLIENT_JS, 'utf8'), 'text/javascript')],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(roleless.status).toBe(404);
    expect(roleless.body).toBeNull();
    expect(roleless.headers['content-length']).toBe('0');
  });

  test('catalog face entries lacking digest format or artifact roles are refused without serving', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const malformedArtifactDigest = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: 'not-a-digest',
          canonicalOrigin: null,
          publicOrigins: ['http://demo.localhost:19940'],
          hostDepsRevoked: false,
          artifacts: [{ role: 'index-html', digest: 'md5:deadbeef', mediaType: 'text/html' }],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(malformedArtifactDigest.status).toBe(503);

    const malformedReleaseId = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: () => ({
          status: 'ok',
          appId: 'demo',
          environment: 'local',
          releaseId: 'not-a-digest',
          canonicalOrigin: null,
          publicOrigins: ['http://demo.localhost:19940'],
          hostDepsRevoked: false,
          artifacts: [
            { role: 'index-html', digest: `sha256:${sha256Hex(Buffer.from(INDEX_HTML, 'utf8'))}`, mediaType: 'text/html' },
          ],
        }),
      } satisfies HostedCatalogFace,
      artifacts,
    });
    expect(malformedReleaseId.status).toBe(503);
    expect(malformedReleaseId.body === null ? '' : Buffer.from(malformedReleaseId.body).toString('utf8')).not.toContain('hosted-static-ok');
  });

  test('origin matching is exact on the URL-canonicalized origin: case folds, trailing dot and missing port stay 404', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const seenOrigins: string[] = [];
    const catalogProbe: HostedCatalogFace = {
      resolveEntry(origin: string): HostedEntryResolution {
        seenOrigins.push(origin);
        return origin === 'http://localhost:19940'
          ? {
              status: 'ok',
              appId: 'demo',
              environment: 'local',
              releaseId: RELEASE_ID,
              canonicalOrigin: origin,
              publicOrigins: [origin],
              hostDepsRevoked: false,
              artifacts: [artifact('index-html', Buffer.from(INDEX_HTML, 'utf8'), 'text/html')],
            }
          : { status: 'not-found' };
      },
    };

    const folded = await handleHostedRequest({
      method: 'GET',
      url: 'http://LOCALHOST:19940/',
      catalog: catalogProbe,
      artifacts,
    });
    expect(folded.status).toBe(200);
    expect(seenOrigins).toEqual(['http://localhost:19940']);

    for (const url of ['http://localhost.:19940/', 'http://localhost/', 'http://localhost:19940./']) {
      seenOrigins.length = 0;
      const refused = await handleHostedRequest({ method: 'GET', url, catalog: catalogProbe, artifacts });
      expect(refused.status, url).toBe(404);
      expect(seenOrigins[0], url).not.toBe('http://localhost:19940');
    }
  });

  test('hosted-entry import graph pins the node: boundary (zero node specifiers)', async () => {
    const modulePath = new URL('../src/runtime/hosted-entry.ts', import.meta.url).pathname;
    const visited = new Set<string>();
    const nodeSpecifiers = new Set<string>();
    const queue = [modulePath];
    while (queue.length > 0) {
      const current = queue.pop();
      if (current === undefined || visited.has(current)) continue;
      visited.add(current);
      const source = readFileSync(current, 'utf8');
      const specifierPattern = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;
      for (const match of source.matchAll(specifierPattern)) {
        const specifier = match[1];
        if (specifier === undefined) continue;
        if (specifier.startsWith('node:')) {
          nodeSpecifiers.add(specifier);
          continue;
        }
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;
        const resolved = new URL(specifier, `file://${current}`).pathname;
        const candidates = resolved.endsWith('.ts')
          ? [resolved]
          : [resolved.replace(/\.js$/, '.ts'), `${resolved}.ts`, `${resolved}/index.ts`];
        for (const candidate of candidates) {
          try {
            readFileSync(candidate);
            queue.push(candidate);
          } catch {
            // Not a resolvable relative module; nothing to recurse into.
          }
        }
      }
    }
    expect(visited.has(modulePath)).toBe(true);
    expect([...nodeSpecifiers].sort()).toEqual([]);
  });

  test('frame-embedding allowlist: listed HTML route gets frame-ancestors <origins> and drops x-frame-options', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const policy: FrameEmbeddingPolicy = {
      kind: 'allowlist',
      allowedOrigins: ['https://domon.ai', 'http://127.0.0.1:19930'],
      allowedPaths: ['/'],
    };
    const response = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog,
      artifacts,
      framePolicy: policy,
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-security-policy']).toBe(
      "frame-ancestors https://domon.ai http://127.0.0.1:19930; base-uri 'self'; object-src 'none'; script-src 'self'",
    );
    expect(Object.hasOwn(response.headers, 'x-frame-options')).toBe(false);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  test('frame-embedding allowlist: listing is per-path — an HTML route outside allowedPaths keeps the deny posture', async () => {
    const jsBytes = Buffer.from(CLIENT_JS, 'utf8');
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), jsBytes);
    const policy: FrameEmbeddingPolicy = {
      kind: 'allowlist',
      allowedOrigins: ['https://domon.ai'],
      allowedPaths: ['/detail'],
    };
    const htmlDenied = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: {
        resolveEntry: (origin: string) => ({
          status: 'ok' as const,
          appId: 'demo',
          environment: 'local',
          releaseId: RELEASE_ID,
          canonicalOrigin: origin,
          publicOrigins: [origin],
          hostDepsRevoked: false,
          artifacts: [artifact('index-html', Buffer.from(INDEX_HTML, 'utf8'), 'text/html')],
        }),
      },
      artifacts,
      framePolicy: policy,
    });
    expect(htmlDenied.status).toBe(200);
    expect(htmlDenied.headers['content-security-policy']).toBe(
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'",
    );
    expect(htmlDenied.headers['x-frame-options']).toBe('DENY');

    const jsAsset = await handleHostedRequest({
      ...request(`http://demo.localhost:19940/assets/${sha256Hex(jsBytes)}.js`),
      catalog,
      artifacts,
      framePolicy: policy,
    });
    expect(jsAsset.status).toBe(200);
    expect(Object.hasOwn(jsAsset.headers, 'content-security-policy')).toBe(false);
    expect(jsAsset.headers['x-frame-options']).toBe('DENY');

    const errorUnderAllowlist = await handleHostedRequest({
      ...request('http://demo.localhost:19940/'),
      catalog: { resolveEntry: () => ({ status: 'not-found' }) } satisfies HostedCatalogFace,
      artifacts,
      framePolicy: policy,
    });
    expect(errorUnderAllowlist.status).toBe(404);
    expect(errorUnderAllowlist.headers['x-frame-options']).toBe('DENY');
    expect(Object.hasOwn(errorUnderAllowlist.headers, 'content-security-policy')).toBe(false);
  });

  test('resolveFramePolicy: deny by default, validated allowlist accepted, invalid input throws', () => {
    expect(resolveFramePolicy(undefined)).toEqual(FRAME_EMBEDDING_DENY_POLICY);
    const allowlist = resolveFramePolicy(
      '{"kind":"allowlist","allowedOrigins":["https://domon.ai"],"allowedPaths":["/"]}',
    );
    expect(allowlist.kind).toBe('allowlist');
    expect(() => resolveFramePolicy('not json')).toThrow();
    expect(() => resolveFramePolicy('{"kind":"allowlist","allowedOrigins":["https://x/"],"allowedPaths":["/"]}')).toThrow();
    expect(() => resolveFramePolicy('{"kind":"allowlist","allowedOrigins":["https://domon.ai"],"allowedPaths":["host"]}')).toThrow();
    expect(() => resolveFramePolicy('{"kind":"allowlist","allowedOrigins":["https://domon.ai"],"allowedPaths":["/host"]}')).toThrow();
  });
});

test.describe('hosted-serve adapter behavior', () => {
  function makeTwoAppFaces(): { catalog: HostedCatalogFace; artifacts: HostedArtifactFace } {
    const htmlA = Buffer.from('<!doctype html><html><body><p id="m">app-a-body</p></body></html>', 'utf8');
    const htmlB = Buffer.from('<!doctype html><html><body><p id="m">app-b-body</p></body></html>', 'utf8');
    const catalog: HostedCatalogFace = {
      resolveEntry(origin: string): HostedEntryResolution {
        const html = origin === 'http://appa.local' ? htmlA : origin === 'http://appb.local' ? htmlB : null;
        if (html === null) return { status: 'not-found' };
        return {
          status: 'ok',
          appId: origin === 'http://appa.local' ? 'app-a' : 'app-b',
          environment: 'local',
          releaseId: RELEASE_ID,
          canonicalOrigin: origin,
          publicOrigins: [origin],
          hostDepsRevoked: false,
          artifacts: [artifact('index-html', html, 'text/html')],
        };
      },
    };
    const artifacts: HostedArtifactFace = {
      async loadArtifact(digest: string): Promise<Uint8Array | null> {
        if (digest === `sha256:${sha256Hex(htmlA)}`) return htmlA;
        if (digest === `sha256:${sha256Hex(htmlB)}`) return htmlB;
        return null;
      },
    };
    return { catalog, artifacts };
  }

  function listen(port: number): Promise<http.Server> {
    const { catalog, artifacts } = makeTwoAppFaces();
    const server = http.createServer(createHostedRequestHandler({ catalog, artifacts }));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server));
    });
  }

  function fetchWithHeaders(port: number, headers: Record<string, string>): Promise<{ status: number | undefined; body: string; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/', headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  function rawRequest(port: number, requestLine: string): Promise<{ status: number | undefined; body: string }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1');
      let data = '';
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(`${requestLine}\r\nHost: appa.local\r\nConnection: close\r\n\r\n`);
      });
      socket.on('data', (c) => { data += String(c); });
      socket.on('close', () => {
        const match = /^HTTP\/1\.1 (\d{3})/.exec(data);
        resolve({ status: match === null ? undefined : Number(match[1]), body: data });
      });
      socket.on('error', reject);
    });
  }

  test('handler routes by Host only: different Hosts serve different apps; forwarding headers never change routing', async () => {
    const port = parseConfiguredPortBand() ? await pickPort({ min: 19930, max: 19939 }) : 19930;
    const server = await listen(port);
    try {
      const a = await fetchWithHeaders(port, { host: 'appa.local' });
      expect(a.status).toBe(200);
      expect(a.body).toContain('app-a-body');

      const b = await fetchWithHeaders(port, { host: 'appb.local' });
      expect(b.status).toBe(200);
      expect(b.body).toContain('app-b-body');

      const forwarded = await fetchWithHeaders(port, {
        host: 'appa.local',
        'x-forwarded-host': 'appb.local',
        forwarded: 'host=appb.local',
        'x-forwarded-proto': 'https',
      });
      expect(forwarded.status).toBe(200);
      expect(forwarded.body).toContain('app-a-body');

      const unknown = await fetchWithHeaders(port, { host: 'nope.local' });
      expect(unknown.status).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      releasePorts(port);
    }
  });

  test('handler answers 404 for absolute-form and asterisk-form targets; protocol-invalid targets never reach the handler', async () => {
    const port = parseConfiguredPortBand() ? await pickPort({ min: 19930, max: 19939 }) : 19931;
    const server = await listen(port);
    try {
      const inProcess = await fetchWithHeaders(port, { host: 'appa.local' });
      expect(inProcess.status).toBe(200);
      expect(inProcess.body).toContain('app-a-body');

      const viaRawAbsolute = await rawRequest(port, 'GET http://evil.example/ HTTP/1.1');
      expect(viaRawAbsolute.status).toBe(404);
      expect(viaRawAbsolute.body).not.toContain('app-a-body');

      const viaRawAsterisk = await rawRequest(port, 'GET * HTTP/1.1');
      expect(viaRawAsterisk.status).toBe(404);
      expect(viaRawAsterisk.body).not.toContain('app-a-body');

      const viaRawMalformed = await rawRequest(port, 'GET bad-target HTTP/1.1');
      expect(viaRawMalformed.status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      releasePorts(port);
    }
  });

  test('handler 500 fallback carries the baseline security posture', async () => {
    const port = parseConfiguredPortBand() ? await pickPort({ min: 19930, max: 19939 }) : 19933;
    const brokenCatalog: HostedCatalogFace = {
      resolveEntry(): HostedEntryResolution {
        throw new TypeError('face bug surfacing as 500');
      },
    };
    const { artifacts } = makeTwoAppFaces();
    const server = http.createServer(createHostedRequestHandler({ catalog: brokenCatalog, artifacts }));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      });
      const res = await fetchWithHeaders(port, { host: 'appa.local' });
      expect(res.status).toBe(500);
      expect(res.body).not.toContain('app-a-body');
      expect(res.body).not.toContain('face bug');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cache-control']).toBe('no-store');
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      releasePorts(port);
    }
  });

  test('artifact face refuses digests outside the sha256 hex contract before touching the store', async () => {
    const face = makeArtifactFace('/nonexistent-workdir');
    for (const digest of [
      'sha256:../../escape',
      'md5:0123abcd',
      `sha256:${'g'.repeat(64)}`,
      `sha256:${'a'.repeat(63)}`,
      'sha256:',
      'plain-name',
    ]) {
      const bytes = await face.loadArtifact(digest);
      expect(bytes, digest).toBeNull();
    }
    const empty = await face.loadArtifact(`sha256:${'a'.repeat(64)}`);
    expect(empty).toBeNull();
  });

  test('serves /robots.txt and /sitemap.xml for active hosted entries (GET and HEAD) without exposing private routes', async () => {
    const { catalog, artifacts } = makeFaces(Buffer.from(INDEX_HTML, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const robots = await handleHostedRequest({
      ...request('http://demo.localhost:19940/robots.txt'),
      catalog,
      artifacts,
    });
    expect(robots.status).toBe(200);
    expect(robots.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(robots.headers['x-aiapp-release']).toBe(RELEASE_ID);
    const robotsBody = robots.body === null ? '' : Buffer.from(robots.body).toString('utf8');
    expect(robotsBody).toBe('User-agent: *\nAllow: /\nSitemap: http://demo.localhost:19940/sitemap.xml\n');

    const robotsHead = await handleHostedRequest({
      ...request('http://demo.localhost:19940/robots.txt', 'HEAD'),
      catalog,
      artifacts,
    });
    expect(robotsHead.status).toBe(200);
    expect(robotsHead.body).toBeNull();
    expect(robotsHead.headers['content-length']).toBe(String(Buffer.byteLength(robotsBody, 'utf8')));

    const sitemap = await handleHostedRequest({
      ...request('http://demo.localhost:19940/sitemap.xml'),
      catalog,
      artifacts,
    });
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(sitemap.headers['x-aiapp-release']).toBe(RELEASE_ID);
    const sitemapBody = sitemap.body === null ? '' : Buffer.from(sitemap.body).toString('utf8');
    expect(sitemapBody).toContain('<loc>http://demo.localhost:19940/</loc>');
    expect(sitemapBody).not.toContain('/host/');
    expect(sitemapBody).not.toContain('/_aiapp/');

    const sitemapHead = await handleHostedRequest({
      ...request('http://demo.localhost:19940/sitemap.xml', 'HEAD'),
      catalog,
      artifacts,
    });
    expect(sitemapHead.status).toBe(200);
    expect(sitemapHead.body).toBeNull();
    expect(sitemapHead.headers['content-length']).toBe(String(Buffer.byteLength(sitemapBody, 'utf8')));
  });

  test('resolves root-relative <link rel="canonical"> against canonical/request origin while preserving untouched HTML artifacts', async () => {
    const tutorialHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <meta name="description" content="Tutorial example page." />',
      '    <meta name="robots" content="noindex, nofollow" />',
      '    <link rel="canonical" href="/" />',
      '    <title>Tutorial Example</title>',
      '  </head>',
      '  <body><h1>Tutorial</h1></body>',
      '</html>',
      '',
    ].join('\n');
    const { catalog, artifacts } = makeFaces(Buffer.from(tutorialHtml, 'utf8'), Buffer.from(CLIENT_JS, 'utf8'));
    const res = await handleHostedRequest({
      ...request('http://hello.example.test:19940/'),
      catalog,
      artifacts,
    });
    expect(res.status).toBe(200);
    const body = res.body === null ? '' : Buffer.from(res.body).toString('utf8');
    expect(body).toContain('<meta name="description" content="Tutorial example page." />');
    expect(body).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(body).toContain('<link rel="canonical" href="http://hello.example.test:19940/" />');
    expect(res.headers['content-length']).toBe(String(Buffer.byteLength(body, 'utf8')));

    const headRes = await handleHostedRequest({
      ...request('http://hello.example.test:19940/', 'HEAD'),
      catalog,
      artifacts,
    });
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();
    expect(headRes.headers['content-length']).toBe(String(Buffer.byteLength(body, 'utf8')));
    expect(headRes.headers['etag']).toBe(res.headers['etag']);

    const robotsRes = await handleHostedRequest({
      ...request('http://hello.example.test:19940/robots.txt'),
      catalog,
      artifacts,
    });
    expect(robotsRes.status).toBe(200);
    expect(robotsRes.headers['content-type']).toBe('text/plain; charset=utf-8');
    const robotsText = robotsRes.body === null ? '' : Buffer.from(robotsRes.body).toString('utf8');
    expect(robotsText).toBe('User-agent: *\nAllow: /\n');
    expect(robotsText).not.toContain('Sitemap:');

    const sitemapRes = await handleHostedRequest({
      ...request('http://hello.example.test:19940/sitemap.xml'),
      catalog,
      artifacts,
    });
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers['content-type']).toBe('application/xml; charset=utf-8');
    const sitemapText = sitemapRes.body === null ? '' : Buffer.from(sitemapRes.body).toString('utf8');
    expect(sitemapText).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n',
    );
    expect(sitemapText).not.toContain('<url>');
    expect(sitemapText).not.toContain('<loc>');

    const sitemapHeadRes = await handleHostedRequest({
      ...request('http://hello.example.test:19940/sitemap.xml', 'HEAD'),
      catalog,
      artifacts,
    });
    expect(sitemapHeadRes.status).toBe(200);
    expect(sitemapHeadRes.body).toBeNull();
    expect(sitemapHeadRes.headers['content-length']).toBe(String(Buffer.byteLength(sitemapText, 'utf8')));
  });
});
