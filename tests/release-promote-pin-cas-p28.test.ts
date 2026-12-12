// P28 Seat 1 — Face B: release-promote/pin concurrent CAS and the
// stale-etag 409/412 determination-order matrix (SPEC /tmp/p28-seat1/SPEC.md).
//
// promote = POST /store-publish/1/publish (candidate -> active pointer,
// guarded CAS on expectedGeneration); pin = POST /v1/apps/:appId/rollback
// (pointer -> named target, guarded CAS). The generation is the CAS token and
// GET /v1/apps/:appId/releases carries a deterministic weak ETag over the
// snapshot body. The write face has NO If-Match precondition and NO 412 path —
// that absence is pinned here (B3), continuing the P21④/P27④ judgment-order
// family:
// - B1: concurrent promote/pin on the same target — exactly one winner whose
//   post-state is echoed by the loser's 409 envelope; concurrent promote/
//   promote has one winner (or converges through the operationId ledger).
// - B2: judgment order — ledger replay integrity (operation-conflict) is
//   judged before the CAS generation (generation-conflict); a hash-identical
//   replay wins over a moved generation.
// - B3: a stale etag never yields 412 — every stale-state write answers the
//   deterministic 409 generation-conflict envelope regardless of any If-Match
//   header (stale, current, '*', garbage).
// - B4: pin-then-promote boundary — pin replay is idempotent already-at-target,
//   a stale pre-pin promote conflicts with the post-pin state, and promote of
//   the already-active candidate at a fresh generation ADVANCES the generation
//   (promote dedupes only through the operationId ledger).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { prepareDshKernel } from '../src/control/index.js';
import { startStorePublishServer } from '../src/control/store-publish/server.js';
import type { StorePublishServer } from '../src/control/store-publish/server.js';
import { loadZ19Candidates } from './store-publish-z19/harness.js';
import type { LoadedCandidates } from './store-publish-z19/harness.js';
import { testPortBand } from './helpers/pickPort.js';
import { P28_PORT_BAND_FALLBACK } from './helpers/p28PortBand.js';

const APP_ID = 'hello';
const ENVIRONMENT = 'local';
const ALLOWED_ORIGINS: readonly string[] = ['http://127.0.0.1:8801', 'http://127.0.0.1:8802'];
const IDENTITY = 'store-pilot-p28b';
const TOKEN = 'p28b-tok-51c8be37';
const PORT_BAND = testPortBand(P28_PORT_BAND_FALLBACK);
const PORT_CANDIDATES = Array.from(
  { length: PORT_BAND.max - PORT_BAND.min + 1 },
  (_, i) => PORT_BAND.max - i,
);

const GENERATION_CONFLICT_KEYS = ['currentGeneration', 'currentPointer', 'error', 'message'].sort();
const OPERATION_CONFLICT_KEYS = ['error', 'message'].sort();

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown>;
}

interface Fixture {
  readonly dbPath: string;
  publish(candidateReleaseId: string, operationId: string, expectedGeneration: number, ifMatch?: string): Promise<HttpResult>;
  rollback(payload: Record<string, unknown>, ifMatch?: string): Promise<HttpResult>;
  listEtag(): Promise<string>;
  readPointer(): { activeReleaseId: string | null; releaseGeneration: number };
  ledgerCount(operationId?: string): number;
  close(): Promise<void>;
}

let candidates!: LoadedCandidates;
const liveFixtures: Fixture[] = [];

test.beforeAll(() => {
  candidates = loadZ19Candidates();
});

test.afterEach(async () => {
  while (liveFixtures.length > 0) {
    await liveFixtures.pop()!.close();
  }
});

test.afterAll(() => {
  if (candidates?.ownedTempDir) {
    rmSync(candidates.ownedTempDir, { recursive: true, force: true });
  }
});

async function startFixture(): Promise<Fixture> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'aiapp-p28b-'));
  const dbPath = join(tmpDir, 'catalog.sqlite');
  prepareDshKernel({ dbPath, workDir: join(tmpDir, 'kernel-work') });

  let server: StorePublishServer | null = null;
  let bindError: unknown = null;
  for (const port of PORT_CANDIDATES) {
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
      `no free loopback port in ${String(PORT_BAND.min)}-${String(PORT_BAND.max)}: ${String(bindError)}`,
    );
  }

  async function call(method: string, path: string, body?: Record<string, unknown>, ifMatch?: string): Promise<HttpResult> {
    const headers: Record<string, string> = {
      // The server is destroyed at fixture teardown; a pooled keep-alive
      // socket would outlive it and the next fixture's first request can
      // land on the dead connection (ECONNRESET under load).
      connection: 'close',
      'x-store-identity': IDENTITY,
      'x-store-token': TOKEN,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (ifMatch !== undefined) headers['if-match'] = ifMatch;
    const res = await fetch(`${server!.url}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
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
  }

  const fixture: Fixture = {
    dbPath,

    publish(candidateReleaseId, operationId, expectedGeneration, ifMatch) {
      return call('POST', '/store-publish/1/publish', {
        operationId,
        appId: APP_ID,
        environment: ENVIRONMENT,
        candidateReleaseId,
        expectedGeneration,
      }, ifMatch);
    },

    rollback(payload, ifMatch) {
      return call('POST', `/v1/apps/${APP_ID}/rollback`, { environment: ENVIRONMENT, ...payload }, ifMatch);
    },

    async listEtag() {
      const res = await fetch(`${server!.url}/v1/apps/${APP_ID}/releases?environment=${ENVIRONMENT}`, {
        headers: { connection: 'close', 'x-store-identity': IDENTITY, 'x-store-token': TOKEN },
      });
      expect(res.status).toBe(200);
      const etag = res.headers.get('etag');
      expect(etag, 'the release list carries a weak etag').toMatch(/^W\/"[0-9a-f]{64}"$/);
      return etag!;
    },

    readPointer() {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare('SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?')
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

    ledgerCount(operationId) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = operationId === undefined
          ? db.prepare('SELECT COUNT(*) AS cnt FROM store_publish_operations').get() as Record<string, unknown>
          : db.prepare('SELECT COUNT(*) AS cnt FROM store_publish_operations WHERE operation_id = ?').get(operationId) as Record<string, unknown>;
        return Number(row['cnt']);
      } finally {
        db.close();
      }
    },

    async close() {
      await server!.close();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
  liveFixtures.push(fixture);
  return fixture;
}

async function publishOrFail(fx: Fixture, candidate: string, operationId: string, expectedGeneration: number): Promise<void> {
  const res = await fx.publish(candidate, operationId, expectedGeneration);
  expect(res.status, `seed publish ${operationId}: ${res.text}`).toBe(200);
}

function expectGenerationConflict(res: HttpResult): void {
  expect(res.status, `stale CAS write must conflict, not ${res.status}: ${res.text}`).toBe(409);
  expect(res.json['error']).toBe('generation-conflict');
  expect(Object.keys(res.json).sort()).toEqual(GENERATION_CONFLICT_KEYS);
  expect(res.json['currentGeneration'], 'the conflict echoes the CURRENT catalog generation').toEqual(expect.any(Number));
  expect(res.json['currentPointer'], 'the conflict echoes the CURRENT catalog pointer').toEqual(expect.any(String) as unknown);
}

test.describe('P28 fixture transport', () => {
  test('fixture requests end each connection so none outlives the fixture server it talks to', async () => {
    const fx = await startFixture();
    const res = await fx.publish(candidates.v1.releaseId, 'transport-pin-seed', 0);
    expect(res.status, res.text).toBe(200);
    expect(res.headers.get('connection'), 'the fixture transport must not leave pooled keep-alive sockets behind').toBe('close');
  });
});

test.describe('P28 Face B1: concurrent promote/pin on the same target — exactly one winner', () => {
  test('promote(v1) races pin(v1) at the same generation; the loser 409 echoes the winner post-state and its replay changes zero rows', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b1-seed-v1', 0);
    await publishOrFail(fx, candidates.v2.releaseId, 'b1-seed-v2', 1);

    const results = await Promise.allSettled([
      fx.publish(candidates.v1.releaseId, 'b1-promote-v1', 2),
      fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v1.releaseId }),
    ]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected, 'no transport-level failure').toHaveLength(0);
    const answers = results.map((r) => (r as PromiseFulfilledResult<HttpResult>).value);
    const winners = answers.filter((r) => r.status === 200);
    const losers = answers.filter((r) => r.status === 409);
    expect(winners, 'exactly one promote/pin write wins').toHaveLength(1);
    expect(losers, 'exactly one promote/pin write conflicts').toHaveLength(1);

    const pointer = fx.readPointer();
    expect(pointer.activeReleaseId).toBe(candidates.v1.releaseId);
    expect(pointer.releaseGeneration).toBe(3);

    expectGenerationConflict(losers[0]!);
    expect(losers[0]!.json['currentGeneration']).toBe(3);
    expect(losers[0]!.json['currentPointer']).toBe(candidates.v1.releaseId);

    const ledgerBefore = fx.ledgerCount();
    const publishLost = answers[0]!.status === 409;
    const replay = publishLost
      ? await fx.publish(candidates.v1.releaseId, 'b1-promote-v1', 2)
      : await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v1.releaseId });
    expectGenerationConflict(replay);
    expect(replay.text, 'the loser replay answers the identical stale-state envelope').toBe(losers[0]!.text);
    expect(fx.readPointer(), 'the loser replay changes zero rows').toEqual(pointer);
    expect(
      publishLost ? fx.ledgerCount('b1-promote-v1') : fx.ledgerCount() - ledgerBefore,
      'a conflicted write records no ledger row (only the winner, when the winner promotes)',
    ).toBe(0);
  });

  test('two distinct-operationId promotes of the same candidate race — one winner, one conflict echoing the winner', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b1p-seed-v1', 0);

    const results = await Promise.allSettled([
      fx.publish(candidates.v2.releaseId, 'b1p-opA', 1),
      fx.publish(candidates.v2.releaseId, 'b1p-opB', 1),
    ]);
    const answers = results.map((r) => (r as PromiseFulfilledResult<HttpResult>).value);
    expect(answers.filter((r) => r.status === 200), 'exactly one promote wins').toHaveLength(1);
    expect(answers.filter((r) => r.status === 409), 'exactly one promote conflicts').toHaveLength(1);
    expect(fx.readPointer()).toEqual({ activeReleaseId: candidates.v2.releaseId, releaseGeneration: 2 });

    const loser = answers.find((r) => r.status === 409)!;
    expectGenerationConflict(loser);
    expect(loser.json['currentGeneration']).toBe(2);
    expect(loser.json['currentPointer']).toBe(candidates.v2.releaseId);
  });

  test('the same operationId published concurrently converges — both 200, exactly one duplicate, identical recorded result', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b1d-seed-v1', 0);

    const results = await Promise.allSettled([
      fx.publish(candidates.v2.releaseId, 'b1d-shared-op', 1),
      fx.publish(candidates.v2.releaseId, 'b1d-shared-op', 1),
    ]);
    const answers = results.map((r) => (r as PromiseFulfilledResult<HttpResult>).value);
    expect(answers.filter((r) => r.status === 200), 'ledger dedupe answers both racers').toHaveLength(2);
    expect(answers.filter((r) => r.json['duplicate'] === true), 'exactly one racer is the duplicate').toHaveLength(1);
    expect(new Set(answers.map((r) => `${String(r.json['releaseId'])}|${String(r.json['generation'])}`)).size).toBe(1);
    expect(fx.readPointer()).toEqual({ activeReleaseId: candidates.v2.releaseId, releaseGeneration: 2 });
    expect(fx.ledgerCount('b1d-shared-op')).toBe(1);
  });
});

test.describe('P28 Face B2: judgment order — ledger integrity before CAS generation', () => {
  test('new operationId + stale generation answers generation-conflict with a byte-identical deterministic envelope', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b2-seed-v1', 0);
    await publishOrFail(fx, candidates.v2.releaseId, 'b2-seed-v2', 1);

    const first = await fx.publish(candidates.v1.releaseId, 'b2-stale-new-op', 1);
    expectGenerationConflict(first);
    expect(first.json['currentGeneration']).toBe(2);
    expect(first.json['currentPointer']).toBe(candidates.v2.releaseId);

    const second = await fx.publish(candidates.v1.releaseId, 'b2-stale-new-op', 1);
    expectGenerationConflict(second);
    expect(second.text, 'the generation-conflict envelope is byte-identical on replay').toBe(first.text);
    expect(fx.ledgerCount('b2-stale-new-op')).toBe(0);
  });

  test('a hash-identical operationId replay wins over the moved generation (duplicate, recorded result)', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b2-replay-seed', 0);
    const original = await fx.publish(candidates.v2.releaseId, 'b2-replay-op', 1);
    expect(original.status).toBe(200);
    expect(original.json).toMatchObject({ status: 'published', duplicate: false, releaseId: candidates.v2.releaseId, generation: 2 });

    const pin = await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v1.releaseId });
    expect(pin.json).toMatchObject({ status: 'rolled-back', releaseGeneration: 3 });

    const replays: HttpResult[] = [];
    for (let i = 0; i < 3; i += 1) {
      replays.push(await fx.publish(candidates.v2.releaseId, 'b2-replay-op', 1));
    }
    for (const replay of replays) {
      expect(replay.status, 'the replay answers 200 even though generation 1 is long stale').toBe(200);
      expect(replay.json).toMatchObject({ status: 'published', duplicate: true, releaseId: candidates.v2.releaseId, generation: 2 });
    }
    expect(new Set(replays.map((r) => r.text)).size, 'replays are byte-identical').toBe(1);
    expect(fx.readPointer(), 'the replay writes nothing').toEqual({ activeReleaseId: candidates.v1.releaseId, releaseGeneration: 3 });
  });

  test('an existing operationId with a different payload answers operation-conflict before any generation check', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b2-conflict-seed', 0);
    const original = await fx.publish(candidates.v2.releaseId, 'b2-conflict-op', 1);
    expect(original.status).toBe(200);

    for (const staleGeneration of [99, 1]) {
      const answer = await fx.publish(candidates.v1.releaseId, 'b2-conflict-op', staleGeneration);
      expect(answer.status, 'ledger integrity is judged before the CAS token').toBe(409);
      expect(answer.json['error']).toBe('operation-conflict');
      expect(Object.keys(answer.json).sort()).toEqual(OPERATION_CONFLICT_KEYS);
    }
    const twice = await fx.publish(candidates.v1.releaseId, 'b2-conflict-op', 99);
    expect(twice.text, 'the operation-conflict envelope is byte-identical on replay').toBe(
      (await fx.publish(candidates.v1.releaseId, 'b2-conflict-op', 99)).text,
    );
  });
});

test.describe('P28 Face B3: stale etag never yields 412 — the write face is 409-only', () => {
  test('every stale-state write answers the same deterministic 409 regardless of If-Match (promote and pin faces)', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b3-seed-v1', 0);
    await publishOrFail(fx, candidates.v2.releaseId, 'b3-seed-v2', 1);

    const etagBefore = await fx.listEtag();
    const pin = await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v1.releaseId });
    expect(pin.json).toMatchObject({ status: 'rolled-back', releaseGeneration: 3 });
    const etagAfter = await fx.listEtag();
    expect(etagAfter, 'the etag moves when the snapshot moves (stale etag is observable)').not.toBe(etagBefore);

    const promoteCells = [
      await fx.publish(candidates.v2.releaseId, 'b3-stale-promote', 2),
      await fx.publish(candidates.v2.releaseId, 'b3-stale-promote-2', 2, etagBefore),
      await fx.publish(candidates.v2.releaseId, 'b3-stale-promote-3', 2, etagAfter),
      await fx.publish(candidates.v2.releaseId, 'b3-stale-promote-4', 2, '*'),
      await fx.publish(candidates.v2.releaseId, 'b3-stale-promote-5', 2, '"garbage"'),
    ];
    for (const cell of promoteCells) {
      expectGenerationConflict(cell);
      expect(cell.json['currentGeneration']).toBe(3);
      expect(cell.json['currentPointer']).toBe(candidates.v1.releaseId);
      expect(cell.status, 'the write face never answers 412').not.toBe(412);
    }
    expect(new Set(promoteCells.map((c) => c.text)).size, 'every stale promote cell is byte-identical').toBe(1);

    const pinCells = [
      await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v2.releaseId }),
      await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v2.releaseId }, etagBefore),
      await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v2.releaseId }, etagAfter),
    ];
    for (const cell of pinCells) {
      expectGenerationConflict(cell);
      expect(cell.json['currentGeneration']).toBe(3);
      expect(cell.json['currentPointer']).toBe(candidates.v1.releaseId);
    }
    expect(new Set(pinCells.map((c) => c.text)).size, 'every stale pin cell is byte-identical').toBe(1);
    expect(fx.readPointer(), 'stale-state writes change zero rows').toEqual({
      activeReleaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
    });
  });
});

test.describe('P28 Face B4: pin-then-promote semantic boundary', () => {
  test('pin replay is idempotent, stale pre-pin promote conflicts, fresh promote succeeds, promote-of-active advances', async () => {
    const fx = await startFixture();
    await publishOrFail(fx, candidates.v1.releaseId, 'b4-seed-v1', 0);
    await publishOrFail(fx, candidates.v2.releaseId, 'b4-seed-v2', 1);

    const pin = await fx.rollback({ expectedGeneration: 2, targetReleaseId: candidates.v1.releaseId });
    expect(pin.json).toEqual({
      status: 'rolled-back',
      releaseId: candidates.v1.releaseId,
      releaseGeneration: 3,
      previousActiveReleaseId: candidates.v2.releaseId,
    });

    const pinReplays: HttpResult[] = [];
    for (let i = 0; i < 3; i += 1) {
      pinReplays.push(await fx.rollback({ expectedGeneration: 3, targetReleaseId: candidates.v1.releaseId }));
    }
    for (const replay of pinReplays) {
      expect(replay.status).toBe(200);
      expect(replay.json).toEqual({
        status: 'already-at-target',
        releaseId: candidates.v1.releaseId,
        releaseGeneration: 3,
      });
    }
    expect(new Set(pinReplays.map((r) => r.text)).size, 'pin replays at the returned generation are byte-identical').toBe(1);
    expect(fx.readPointer().releaseGeneration, 'an already-at-target pin advances nothing').toBe(3);

    const stalePromote = await fx.publish(candidates.v2.releaseId, 'b4-stale-promote', 2);
    expectGenerationConflict(stalePromote);
    expect(stalePromote.json['currentGeneration']).toBe(3);
    expect(stalePromote.json['currentPointer']).toBe(candidates.v1.releaseId);

    const freshPromote = await fx.publish(candidates.v2.releaseId, 'b4-fresh-promote', 3);
    expect(freshPromote.status).toBe(200);
    expect(freshPromote.json).toMatchObject({ status: 'published', duplicate: false, releaseId: candidates.v2.releaseId, generation: 4 });

    const promoteActive = await fx.publish(candidates.v2.releaseId, 'b4-promote-active', 4);
    expect(promoteActive.status, 'promote of the already-active candidate at a fresh token advances the generation').toBe(200);
    expect(promoteActive.json).toMatchObject({ status: 'published', duplicate: false, releaseId: candidates.v2.releaseId, generation: 5 });
    expect(fx.readPointer()).toEqual({ activeReleaseId: candidates.v2.releaseId, releaseGeneration: 5 });

    const rePin = await fx.rollback({ expectedGeneration: 5, targetReleaseId: candidates.v1.releaseId });
    expect(rePin.json).toMatchObject({ status: 'rolled-back', releaseGeneration: 6, previousActiveReleaseId: candidates.v2.releaseId });
    const rePinReplay = await fx.rollback({ expectedGeneration: 6, targetReleaseId: candidates.v1.releaseId });
    expect(rePinReplay.json).toEqual({
      status: 'already-at-target',
      releaseId: candidates.v1.releaseId,
      releaseGeneration: 6,
    });
  });
});
