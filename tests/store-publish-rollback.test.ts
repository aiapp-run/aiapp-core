/**
 * W12 acceptance suite for the `store-publish/1` release-list and rollback
 * routes (`GET /v1/apps/:appId/releases`, `POST /v1/apps/:appId/rollback`).
 *
 * Each test runs against a real in-process `startStorePublishServer` bound to a
 * loopback port from the 19610-19619 range, backed by the real operate module
 * and the Wave 11 `listReleases`/`rollbackRelease` catalog operations on a
 * disposable SQLite catalog (fresh `mkdtemp` workspace per fixture).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { prepareDshKernel } from '../src/control/index.js';
import { revokeRelease } from '../src/control/release-admin.js';
import { startStorePublishServer } from '../src/control/store-publish/server.js';
import type { StorePublishServer } from '../src/control/store-publish/server.js';
import { loadZ19Candidates } from './store-publish-z19/harness.js';
import type { LoadedCandidates } from './store-publish-z19/harness.js';
import { parseConfiguredPortBand } from './helpers/pickPort.js';

const APP_ID = 'hello';
const OTHER_APP_ID = 'other-app';
const ENVIRONMENT = 'local';
const OTHER_ENVIRONMENT = 'prod';
const ALLOWED_ORIGINS: readonly string[] = ['http://127.0.0.1:8801', 'http://127.0.0.1:8802'];
const DEFAULT_ENTRY_ORIGIN = 'http://127.0.0.1:8801';
const IDENTITY = 'store-pilot-w12';
const TOKEN = 'w12-tok-51c8be37';
const PORT_CANDIDATES = [19619, 19618, 19617, 19616, 19615, 19614, 19613, 19612, 19611, 19610];
const UNKNOWN_RELEASE_ID = `sha256:${'f'.repeat(64)}`;

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const WEAK_ETAG_RE = /^W\/"[0-9a-f]{64}"$/;
const LIST_ENTRY_KEYS = ['active', 'createdAt', 'hostInterfaceVersion', 'releaseId', 'revoked'].sort();

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown>;
}

interface RequestInit {
  body?: string;
  auth?: boolean;
  ifNoneMatch?: string;
}

interface RollbackFixture {
  readonly baseUrl: string;
  readonly port: number;
  readonly dbPath: string;
  call(method: string, pathWithQuery: string, init?: RequestInit): Promise<HttpResult>;
  listReleases(query?: { environment?: string; limit?: string }): Promise<HttpResult>;
  rollback(payload: Record<string, unknown>): Promise<HttpResult>;
  publish(candidateReleaseId: string, operationId: string, expectedGeneration: number): Promise<HttpResult>;
  readPointer(): { activeReleaseId: string | null; releaseGeneration: number };
  close(): Promise<void>;
}

let candidates!: LoadedCandidates;
const activeFixtures: RollbackFixture[] = [];

test.beforeAll(() => {
  candidates = loadZ19Candidates();
});

test.afterEach(async () => {
  while (activeFixtures.length > 0) {
    const fixture = activeFixtures.pop()!;
    await fixture.close();
  }
});

test.afterAll(() => {
  if (candidates?.ownedTempDir) {
    rmSync(candidates.ownedTempDir, { recursive: true, force: true });
  }
});

async function startRollbackFixture(): Promise<RollbackFixture> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aiapp-w12-rollback-'));
  try {
    const dbPath = join(tmpDir, 'catalog.sqlite');
    prepareDshKernel({ dbPath, workDir: join(tmpDir, 'kernel-work') });

    let bindError: unknown = null;
    let server: StorePublishServer | null = null;
    const band = parseConfiguredPortBand();
    const candidatesPorts = band
      ? Array.from({ length: band.max - band.min + 1 }, (_, i) => band.max - i)
      : PORT_CANDIDATES;
    for (const port of candidatesPorts) {
      try {
        server = await startStorePublishServer({
          port,
          identity: IDENTITY,
          token: TOKEN,
          dbPath,
          config: {
            appId: APP_ID,
            environment: ENVIRONMENT,
            allowedOrigins: [...ALLOWED_ORIGINS],
            workRoot: candidates.workRoot,
            candidates: [
              { releaseId: candidates.v1.releaseId, workDir: candidates.v1.workDir },
              { releaseId: candidates.v2.releaseId, workDir: candidates.v2.workDir },
            ],
          },
        });
        break;
      } catch (err) {
        bindError = err;
      }
    }
    if (server === null) {
      throw new Error(
        `no free loopback port in ${String(candidatesPorts.at(-1))}-${String(candidatesPorts[0])}: ${String(bindError)}`,
      );
    }

    let closed = false;
    const fixture: RollbackFixture = {
      baseUrl: server.url,
      port: server.port,
      dbPath,

      async call(method, pathWithQuery, init) {
        const headers: Record<string, string> = {
          // The server is destroyed at fixture teardown; a pooled keep-alive
          // socket would outlive it and the next fixture's first request can
          // land on the dead connection (ECONNRESET under load).
          connection: 'close',
        };
        if (init?.auth !== false) {
          headers['x-store-identity'] = IDENTITY;
          headers['x-store-token'] = TOKEN;
        }
        if (init?.body !== undefined) headers['content-type'] = 'application/json';
        if (init?.ifNoneMatch !== undefined) headers['if-none-match'] = init.ifNoneMatch;
        const res = await fetch(`${server!.url}${pathWithQuery}`, { method, headers, body: init?.body });
        const text = await res.text();
        let json: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>;
          }
        } catch {
          json = {};
        }
        return { status: res.status, headers: res.headers, text, json };
      },

      async listReleases(query) {
        const params = new URLSearchParams();
        params.set('environment', query?.environment ?? ENVIRONMENT);
        if (query?.limit !== undefined) params.set('limit', query.limit);
        return await fixture.call('GET', `/v1/apps/${APP_ID}/releases?${params.toString()}`);
      },

      async rollback(payload) {
        return await fixture.call('POST', `/v1/apps/${APP_ID}/rollback`, { body: JSON.stringify(payload) });
      },

      async publish(candidateReleaseId, operationId, expectedGeneration) {
        return await fixture.call('POST', '/store-publish/1/publish', {
          body: JSON.stringify({
            operationId,
            appId: APP_ID,
            environment: ENVIRONMENT,
            candidateReleaseId,
            expectedGeneration,
          }),
        });
      },

      readPointer() {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare(
              'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
            )
            .get(APP_ID, ENVIRONMENT) as Record<string, unknown> | undefined;
          if (row === undefined) return { activeReleaseId: null, releaseGeneration: 0 };
          return {
            activeReleaseId: row['activeReleaseId'] === null ? null : String(row['activeReleaseId']),
            releaseGeneration: Number(row['releaseGeneration']),
          };
        } finally {
          db.close();
        }
      },

      async close() {
        if (closed) return;
        closed = true;
        await server!.close();
        rmSync(tmpDir, { recursive: true, force: true });
      },
    };
    activeFixtures.push(fixture);
    return fixture;
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

async function publishV1ThenV2(fixture: RollbackFixture): Promise<void> {
  const first = await fixture.publish(candidates.v1.releaseId, 'op-w12-v1', 0);
  expect(first.status, first.text).toBe(200);
  expect(first.json['generation']).toBe(1);
  const second = await fixture.publish(candidates.v2.releaseId, 'op-w12-v2', 1);
  expect(second.status, second.text).toBe(200);
  expect(second.json['generation']).toBe(2);
}

function expectSecurityHeaders(label: string, headers: Headers): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers.get(name), `${label}: ${name}`).toBe(value);
  }
}

test.describe('store-publish/1 release list & rollback (W12)', () => {
  test('fixture requests end each connection so none outlives the fixture server it talks to', async () => {
    const fixture = await startRollbackFixture();
    const res = await fixture.call('GET', `/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('connection'), 'the fixture transport must not leave pooled keep-alive sockets behind').toBe('close');
  });

  test('release list is newest-first with revoked/active flags, deterministic weak ETag, and 304 revalidation', async () => {
    const fixture = await startRollbackFixture();
    await publishV1ThenV2(fixture);

    const first = await fixture.listReleases();
    expect(first.status).toBe(200);
    expectSecurityHeaders('200 release list', first.headers);
    expect(first.json['appId']).toBe(APP_ID);
    expect(first.json['environment']).toBe(ENVIRONMENT);
    expect(first.json['activeReleaseId']).toBe(candidates.v2.releaseId);
    expect(first.json['releaseGeneration']).toBe(2);

    const releases = first.json['releases'] as Array<Record<string, unknown>>;
    expect(releases).toHaveLength(2);
    expect(releases.map((r) => r['releaseId'])).toEqual([candidates.v2.releaseId, candidates.v1.releaseId]);
    for (const entry of releases) {
      expect(Object.keys(entry).sort()).toEqual(LIST_ENTRY_KEYS);
      expect(typeof entry['createdAt']).toBe('string');
      expect(String(entry['createdAt'])).toMatch(ISO_8601_RE);
      expect(entry['revoked']).toBe(false);
      const hostVersion = entry['hostInterfaceVersion'];
      expect(hostVersion === null || (typeof hostVersion === 'number' && Number.isFinite(hostVersion))).toBe(true);
    }
    expect(releases[0]!['active']).toBe(true);
    expect(releases[1]!['active']).toBe(false);

    const etag = first.headers.get('etag');
    expect(etag).not.toBeNull();
    expect(etag!).toMatch(WEAK_ETAG_RE);

    const second = await fixture.listReleases();
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).toBe(etag);
    expect(second.text).toBe(first.text);

    const notModified = await fixture.call('GET', `/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}`, {
      ifNoneMatch: etag!,
    });
    expect(notModified.status).toBe(304);
    expect(notModified.text).toBe('');
    expect(notModified.headers.get('etag')).toBe(etag);
    expectSecurityHeaders('304 release list', notModified.headers);

    const mismatch = await fixture.call('GET', `/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}`, {
      ifNoneMatch: 'W/"0000000000000000000000000000000000000000000000000000000000000000"',
    });
    expect(mismatch.status).toBe(200);
    expect(mismatch.headers.get('etag')).toBe(etag);

    const status = await fixture.call(
      'GET',
      `/store-publish/1/status?appId=${APP_ID}&environment=${ENVIRONMENT}`,
    );
    expect(status.status).toBe(200);
    expect(status.json['activeReleaseId']).toBe(candidates.v2.releaseId);
  });

  test('release list flags a revoked release and rotates the ETag', async () => {
    const fixture = await startRollbackFixture();
    await publishV1ThenV2(fixture);

    const before = await fixture.listReleases();
    expect(before.status).toBe(200);
    const beforeEtag = before.headers.get('etag');

    const revoke = revokeRelease({
      dbPath: fixture.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidates.v1.releaseId,
    });
    expect(revoke).toEqual({ releaseId: candidates.v1.releaseId, revoked: true });

    const after = await fixture.listReleases();
    expect(after.status).toBe(200);
    const releases = after.json['releases'] as Array<Record<string, unknown>>;
    expect(releases.map((r) => r['releaseId'])).toEqual([candidates.v2.releaseId, candidates.v1.releaseId]);
    expect(releases[0]!['revoked']).toBe(false);
    expect(releases[0]!['active']).toBe(true);
    expect(releases[1]!['revoked']).toBe(true);
    expect(releases[1]!['active']).toBe(false);
    expect(after.headers.get('etag')).not.toBe(beforeEtag);
    expect(after.headers.get('etag')).toMatch(WEAK_ETAG_RE);
  });

  test('release list bounds limit to 1..100 and rejects invalid parameters fail-closed', async () => {
    const fixture = await startRollbackFixture();
    await publishV1ThenV2(fixture);

    const limited = await fixture.listReleases({ limit: '1' });
    expect(limited.status).toBe(200);
    const limitedReleases = limited.json['releases'] as Array<Record<string, unknown>>;
    expect(limitedReleases).toHaveLength(1);
    expect(limitedReleases[0]!['releaseId']).toBe(candidates.v2.releaseId);
    expect(limited.json['activeReleaseId']).toBe(candidates.v2.releaseId);
    expect(limited.json['releaseGeneration']).toBe(2);

    const full = await fixture.listReleases({ limit: '100' });
    expect(full.status).toBe(200);
    expect((full.json['releases'] as Array<Record<string, unknown>>)).toHaveLength(2);

    for (const badLimit of ['0', '101', '-1', 'abc', '1.5', '']) {
      const res = await fixture.listReleases({ limit: badLimit });
      expect(res.status, `limit=${badLimit}`).toBe(400);
      expect(res.json['error'], `limit=${badLimit}`).toBe('invalid-request');
      expectSecurityHeaders(`400 limit=${badLimit}`, res.headers);
    }

    const duplicated = await fixture.call(
      'GET',
      `/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}&limit=1&limit=2`,
    );
    expect(duplicated.status).toBe(400);

    const unknownParam = await fixture.call(
      'GET',
      `/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}&verbose=1`,
    );
    expect(unknownParam.status).toBe(400);

    const missingEnv = await fixture.call('GET', `/v1/apps/${APP_ID}/releases`);
    expect(missingEnv.status).toBe(400);

    const outOfScopeEnv = await fixture.listReleases({ environment: OTHER_ENVIRONMENT });
    expect(outOfScopeEnv.status).toBe(403);
    expect(outOfScopeEnv.json['error']).toBe('scope-forbidden');

    const outOfScopeApp = await fixture.call('GET', `/v1/apps/${OTHER_APP_ID}/releases?environment=${ENVIRONMENT}`);
    expect(outOfScopeApp.status).toBe(403);
    expect(outOfScopeApp.json['error']).toBe('scope-forbidden');

    const unauthenticated = await fixture.call('GET', `/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}`, {
      auth: false,
    });
    expect(unauthenticated.status).toBe(401);

    const wrongMethod = await fixture.call('POST', `/v1/apps/${APP_ID}/releases`, { body: '{}' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET');

    const unknownRoute = await fixture.call('GET', `/v1/apps/${APP_ID}/snapshots`);
    expect(unknownRoute.status).toBe(404);

    const badEncoding = await fixture.call('GET', '/v1/apps/%zz/releases?environment=local');
    expect(badEncoding.status).toBe(400);
  });

  test('rollback switches the pointer to an explicit target and repeats idempotently', async () => {
    const fixture = await startRollbackFixture();
    await publishV1ThenV2(fixture);

    const rolled = await fixture.rollback({
      environment: ENVIRONMENT,
      expectedGeneration: 2,
      targetReleaseId: candidates.v1.releaseId,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.json).toEqual({
      status: 'rolled-back',
      releaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
      previousActiveReleaseId: candidates.v2.releaseId,
    });
    expectSecurityHeaders('200 rolled-back', rolled.headers);

    expect(fixture.readPointer()).toEqual({
      activeReleaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
    });

    const list = await fixture.listReleases();
    const releases = list.json['releases'] as Array<Record<string, unknown>>;
    expect(releases[0]!['active']).toBe(false);
    expect(releases[1]!['active']).toBe(true);

    const repeat = await fixture.rollback({
      environment: ENVIRONMENT,
      expectedGeneration: 3,
      targetReleaseId: candidates.v1.releaseId,
    });
    expect(repeat.status).toBe(200);
    expect(repeat.json).toEqual({
      status: 'already-at-target',
      releaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
    });
    expect(fixture.readPointer()).toEqual({
      activeReleaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
    });
  });

  test('rollback without targetReleaseId picks the newest unrevoked release that is not active', async () => {
    const fixture = await startRollbackFixture();
    await publishV1ThenV2(fixture);

    const first = await fixture.rollback({ environment: ENVIRONMENT, expectedGeneration: 2 });
    expect(first.status).toBe(200);
    expect(first.json).toEqual({
      status: 'rolled-back',
      releaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
      previousActiveReleaseId: candidates.v2.releaseId,
    });

    const second = await fixture.rollback({ environment: ENVIRONMENT, expectedGeneration: 3 });
    expect(second.status).toBe(200);
    expect(second.json).toEqual({
      status: 'rolled-back',
      releaseId: candidates.v2.releaseId,
      releaseGeneration: 4,
      previousActiveReleaseId: candidates.v1.releaseId,
    });
    expect(fixture.readPointer()).toEqual({
      activeReleaseId: candidates.v2.releaseId,
      releaseGeneration: 4,
    });
  });

  test('rollback fails closed on stale generation, unknown target, revoked target, and missing default target', async () => {
    const fixture = await startRollbackFixture();
    await publishV1ThenV2(fixture);

    const stale = await fixture.rollback({
      environment: ENVIRONMENT,
      expectedGeneration: 1,
      targetReleaseId: candidates.v1.releaseId,
    });
    expect(stale.status).toBe(409);
    expect(stale.json['error']).toBe('generation-conflict');
    expect(stale.json['currentGeneration']).toBe(2);
    expect(stale.json['currentPointer']).toBe(candidates.v2.releaseId);
    expect(fixture.readPointer()).toEqual({
      activeReleaseId: candidates.v2.releaseId,
      releaseGeneration: 2,
    });

    const unknown = await fixture.rollback({
      environment: ENVIRONMENT,
      expectedGeneration: 2,
      targetReleaseId: UNKNOWN_RELEASE_ID,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json['error']).toBe('target-not-found');
    expect(fixture.readPointer()).toEqual({
      activeReleaseId: candidates.v2.releaseId,
      releaseGeneration: 2,
    });

    const revoke = revokeRelease({
      dbPath: fixture.dbPath,
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: candidates.v1.releaseId,
    });
    expect(revoke).toEqual({ releaseId: candidates.v1.releaseId, revoked: true });

    const revoked = await fixture.rollback({
      environment: ENVIRONMENT,
      expectedGeneration: 2,
      targetReleaseId: candidates.v1.releaseId,
    });
    expect(revoked.status).toBe(400);
    expect(revoked.json['error']).toBe('target-revoked');

    const noDefaultTarget = await fixture.rollback({ environment: ENVIRONMENT, expectedGeneration: 2 });
    expect(noDefaultTarget.status).toBe(400);
    expect(noDefaultTarget.json['error']).toBe('rollback-target-unavailable');

    expect(fixture.readPointer()).toEqual({
      activeReleaseId: candidates.v2.releaseId,
      releaseGeneration: 2,
    });
  });

  test('rollback request parsing is strict and out-of-scope requests fail closed', async () => {
    const fixture = await startRollbackFixture();

    const unknownField = await fixture.rollback({
      environment: ENVIRONMENT,
      expectedGeneration: 0,
      operationId: 'op-should-not-exist',
    });
    expect(unknownField.status).toBe(400);
    expect(unknownField.json['error']).toBe('invalid-request');

    for (const badPayload of [
      { expectedGeneration: 0 },
      { environment: 42, expectedGeneration: 0 },
      { environment: ENVIRONMENT },
      { environment: ENVIRONMENT, expectedGeneration: '1' },
      { environment: ENVIRONMENT, expectedGeneration: 1.5 },
      { environment: ENVIRONMENT, expectedGeneration: -1 },
      { environment: ENVIRONMENT, expectedGeneration: 0, targetReleaseId: 'hello' },
      { environment: ENVIRONMENT, expectedGeneration: 0, targetReleaseId: `sha256:${'A'.repeat(64)}` },
      { environment: ENVIRONMENT, expectedGeneration: 0, targetReleaseId: null },
    ]) {
      const res = await fixture.rollback(badPayload);
      expect(res.status, JSON.stringify(badPayload)).toBe(400);
      expect(res.json['error'], JSON.stringify(badPayload)).toBe('invalid-request');
    }

    const notJson = await fixture.call('POST', `/v1/apps/${APP_ID}/rollback`, { body: 'not-json' });
    expect(notJson.status).toBe(400);
    expect(notJson.json['error']).toBe('invalid-json');

    const arrayBody = await fixture.call('POST', `/v1/apps/${APP_ID}/rollback`, { body: '[]' });
    expect(arrayBody.status).toBe(400);

    const oversize = await fixture.call('POST', `/v1/apps/${APP_ID}/rollback`, {
      body: JSON.stringify({ environment: ENVIRONMENT, expectedGeneration: 0, pad: 'x'.repeat(64 * 1024 + 1) }),
    });
    expect(oversize.status).toBe(413);

    const wrongMethod = await fixture.call('GET', `/v1/apps/${APP_ID}/rollback`);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');

    const unauthenticated = await fixture.call('POST', `/v1/apps/${APP_ID}/rollback`, {
      body: JSON.stringify({ environment: ENVIRONMENT, expectedGeneration: 0 }),
      auth: false,
    });
    expect(unauthenticated.status).toBe(401);

    const outOfScopeApp = await fixture.call('POST', `/v1/apps/${OTHER_APP_ID}/rollback`, {
      body: JSON.stringify({ environment: ENVIRONMENT, expectedGeneration: 0 }),
    });
    expect(outOfScopeApp.status).toBe(403);
    expect(outOfScopeApp.json['error']).toBe('scope-forbidden');

    const outOfScopeEnv = await fixture.rollback({ environment: OTHER_ENVIRONMENT, expectedGeneration: 0 });
    expect(outOfScopeEnv.status).toBe(403);
    expect(outOfScopeEnv.json['error']).toBe('scope-forbidden');
  });
});
