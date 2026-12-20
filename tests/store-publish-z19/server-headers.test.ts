import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { startStorePublishServer, STORE_PUBLISH_MAX_BODY_BYTES } from '../../src/control/store-publish/server.js';
import type { StorePublishBackend, StorePublishSuccess } from '../../src/control/store-publish/server.js';
import { parseConfiguredPortBand } from '../helpers/pickPort.js';

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

const RELEASE_ID = `sha256:${'c'.repeat(64)}`;
const PORT_CANDIDATES = [19619, 19618, 19617, 19616, 19615, 19614, 19613, 19612, 19611, 19610];

function defaultPublishSuccess(): StorePublishSuccess {
  return {
    status: 'published',
    duplicate: false,
    releaseId: RELEASE_ID,
    generation: 1,
    origin: 'http://127.0.0.1:8801',
    activatedAt: '2026-12-03T00:00:00.000Z',
  };
}

function makeOperateError(extra: Record<string, unknown>): Error {
  return Object.assign(new Error('operate stub failure'), extra);
}

function expectSecurityHeaders(label: string, headers: Headers): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers.get(name), `${label}: ${name}`).toBe(value);
  }
  expect(headers.get('content-type'), `${label}: content-type`).toBe('application/json; charset=utf-8');
}

test('every store-publish HTTP response carries the standard security headers', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sp-headers-'));
  const behavior: { publish?: () => Promise<StorePublishSuccess> } = {};
  const backend: StorePublishBackend = {
    publish: async () => (behavior.publish ? behavior.publish() : defaultPublishSuccess()),
    getResult: async () => null,
    status: async () => ({ activeReleaseId: null, releaseGeneration: 0, releases: [], entries: [] }),
  };

  let server = null;
  try {
    let bindError: unknown = null;
    const band = parseConfiguredPortBand();
    const candidatesPorts = band
      ? Array.from({ length: band.max - band.min + 1 }, (_, i) => band.max - i)
      : PORT_CANDIDATES;
    for (const port of candidatesPorts) {
      try {
        server = await startStorePublishServer({
          port,
          identity: 'hdr-probe',
          token: 'hdr-token',
          config: {
            appId: 'hello',
            environment: 'local',
            allowedOrigins: ['http://127.0.0.1:8801'],
            workRoot: tmpDir,
            candidates: [{ releaseId: RELEASE_ID, workDir: tmpDir }],
          },
          dbPath: join(tmpDir, 'catalog.sqlite'),
          backend,
        });
        break;
      } catch (err) {
        bindError = err;
      }
    }
    expect(
      server,
      `no free port in ${String(candidatesPorts[0])}-${String(candidatesPorts.at(-1))}: ${String(bindError)}`,
    ).not.toBeNull();
    const store = server!;
    const base = store.url;
    const auth = { 'x-store-identity': 'hdr-probe', 'x-store-token': 'hdr-token' };
    const validPayload = {
      operationId: 'op-headers-1',
      appId: 'hello',
      environment: 'local',
      candidateReleaseId: RELEASE_ID,
      expectedGeneration: 0,
    };
    const post = (body: string, extraHeaders: Record<string, string>) =>
      fetch(`${base}/store-publish/1/publish`, { method: 'POST', headers: { 'content-type': 'application/json', ...extraHeaders }, body });

    const notFound = await fetch(`${base}/no-such-route`);
    expect(notFound.status).toBe(404);
    expectSecurityHeaders('404 unknown route', notFound.headers);
    await notFound.text();

    const method = await fetch(`${base}/store-publish/1/publish`, { method: 'GET' });
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('POST');
    expectSecurityHeaders('405 wrong method', method.headers);
    await method.text();

    const unauthorized = await post(JSON.stringify(validPayload), {});
    expect(unauthorized.status).toBe(401);
    expectSecurityHeaders('401 unauthorized', unauthorized.headers);
    await unauthorized.text();

    const ok = await post(JSON.stringify(validPayload), auth);
    expect(ok.status).toBe(200);
    expectSecurityHeaders('200 publish', ok.headers);
    await ok.text();

    const badField = await post(JSON.stringify({ ...validPayload, operationId: 'op-headers-2', extra: true }), auth);
    expect(badField.status).toBe(400);
    expectSecurityHeaders('400 unexpected field', badField.headers);
    await badField.text();

    const forbidden = await post(JSON.stringify({ ...validPayload, operationId: 'op-headers-3', appId: 'other-app' }), auth);
    expect(forbidden.status).toBe(403);
    expectSecurityHeaders('403 scope-forbidden', forbidden.headers);
    await forbidden.text();

    behavior.publish = async () => {
      throw makeOperateError({ code: 'generation-conflict', currentGeneration: 3, currentPointer: RELEASE_ID });
    };
    const conflict = await post(JSON.stringify({ ...validPayload, operationId: 'op-headers-4' }), auth);
    expect(conflict.status).toBe(409);
    expectSecurityHeaders('409 generation-conflict', conflict.headers);
    await conflict.text();
    behavior.publish = undefined;

    behavior.publish = async () => {
      throw makeOperateError({ code: 'candidate-invalid', failStages: ['work-dir-artifacts'] });
    };
    const invalid = await post(JSON.stringify({ ...validPayload, operationId: 'op-headers-5' }), auth);
    expect(invalid.status).toBe(422);
    expectSecurityHeaders('422 candidate-invalid', invalid.headers);
    await invalid.text();

    behavior.publish = async () => {
      throw makeOperateError({});
    };
    const internal = await post(JSON.stringify({ ...validPayload, operationId: 'op-headers-6' }), auth);
    expect(internal.status).toBe(500);
    expectSecurityHeaders('500 internal-error', internal.headers);
    await internal.text();
    behavior.publish = undefined;

    const oversized = await post('x'.repeat(STORE_PUBLISH_MAX_BODY_BYTES + 1), auth);
    expect(oversized.status).toBe(413);
    expectSecurityHeaders('413 payload-too-large', oversized.headers);
    await oversized.text();

    const unknownOp = await fetch(`${base}/store-publish/1/operations/op-missing`, { headers: auth });
    expect(unknownOp.status).toBe(404);
    expectSecurityHeaders('404 unknown-operation', unknownOp.headers);
    await unknownOp.text();

    const status = await fetch(`${base}/store-publish/1/status?appId=hello&environment=local`, { headers: auth });
    expect(status.status).toBe(200);
    expectSecurityHeaders('200 status', status.headers);
    await status.text();

    const badQuery = await fetch(`${base}/store-publish/1/status`, { headers: auth });
    expect(badQuery.status).toBe(400);
    expectSecurityHeaders('400 status query', badQuery.headers);
    await badQuery.text();

    const unsafeLengthRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const target = new URL(`${base}/store-publish/1/publish`);
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': '9007199254740993',
            ...auth,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(unsafeLengthRes.status).toBe(400);
    expect(JSON.parse(unsafeLengthRes.body)).toMatchObject({ error: 'invalid-request' });

    await store.close();
    server = null;
  } finally {
    if (server !== null) {
      await server.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
