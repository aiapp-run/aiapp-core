import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createD1PendingHostedSettlementStore,
  createStoreHostedSponsorGate,
  handleHostedDispatchRequest,
  reconcilePendingHostedSettlements,
  type HostedLoaderBinding,
  type HostedSponsorGate,
} from '../dist/runtime/hosted-dispatch.js';
import type { HostedArtifactFace, HostedCatalogFace } from '../dist/runtime/hosted-entry.js';
import { createHostedWorkerHandler } from '../dist/runtime/hosted-worker.js';
import { deriveIsolateConsentToken } from '../dist/contracts/isolate-dispatch.js';

const MODULE_SOURCE = 'export default { async fetch() { return new Response(JSON.stringify({ ok: true }), { status: 200 }); } };';
const MODULE_BYTES = new TextEncoder().encode(MODULE_SOURCE);
const MODULE_DIGEST = `sha256:${createHash('sha256').update(MODULE_BYTES).digest('hex')}`;
const RELEASE_DIGEST = `sha256:${'a'.repeat(64)}`;
const PLUGIN_ID = 'app-sponsored-1';
const HANDLE_KEY = 'aiapp-isolate:sponsored-1';

const VALID_BODY = JSON.stringify({
  pluginId: PLUGIN_ID,
  environment: 'production',
  handle: { key: HANDLE_KEY, artifactDigest: MODULE_DIGEST },
  consent: {
    pluginId: PLUGIN_ID,
    artifactDigest: MODULE_DIGEST,
    decision: 'granted',
    token: deriveIsolateConsentToken({ pluginId: PLUGIN_ID, artifactDigest: MODULE_DIGEST }),
  },
  declaredCapabilities: ['appdata'],
  requestedCapabilities: ['appdata'],
  limits: { cpuMs: 100, subRequests: 5 },
  service: 'echo',
  input: { ping: 1 },
});

const catalog: HostedCatalogFace = {
  async resolveEntry() {
    return {
      status: 'ok',
      appId: PLUGIN_ID,
      environment: 'production',
      releaseId: RELEASE_DIGEST,
      canonicalOrigin: 'https://sponsored.example',
      publicOrigins: ['https://sponsored.example'],
      hostDepsRevoked: false,
      artifacts: [{ role: 'host-module', digest: MODULE_DIGEST, mediaType: 'application/javascript' }],
    };
  },
  async resolveManagedService() {
    return { status: 'not-found' };
  },
};

const artifacts: HostedArtifactFace = {
  async loadArtifact(digest) {
    return digest === MODULE_DIGEST ? MODULE_BYTES : null;
  },
};

test('handleHostedDispatchRequest short-circuits to 402 before loading isolate when sponsor pool is exhausted, and reports usage when funded', async () => {
  let loaderCalls = 0;
  const loader: HostedLoaderBinding = {
    async get(_key, factory) {
      loaderCalls += 1;
      await factory({});
      return {
        getEntrypoint() {
          return {
            async fetch() {
              return new Response(JSON.stringify({ hello: 'world' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          };
        },
      };
    },
  };

  // 1. Open-source self-hosted mode (no sponsorGate): passes through
  const noGateRes = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader,
  });
  assert.equal(noGateRes.status, 200);
  assert.equal(loaderCalls, 1);

  // 2. Empty sponsor pool: 402 BEFORE loader.get is invoked
  const emptyGate: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: false, balanceMilliCredits: 0 };
    },
    async recordHostingUsage() {
      throw new Error('should not be called when circuit is open');
    },
  };
  const blockedRes = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader,
    sponsorGate: emptyGate,
  });
  assert.equal(blockedRes.status, 402);
  assert.equal(loaderCalls, 1);

  // 3. Funded sponsor pool: runs isolate and reports measured { requests, computeMs, egressBytes }
  const recorded: Array<{ appId: string; requests: number; computeMs: number; egressBytes: number }> = [];
  const fundedGate: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 500 };
    },
    async recordHostingUsage(usage) {
      recorded.push({
        appId: usage.appId,
        requests: usage.requests,
        computeMs: usage.computeMs,
        egressBytes: usage.egressBytes,
      });
      return { ok: true };
    },
  };
  const fundedRes = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader,
    sponsorGate: fundedGate,
  });
  assert.equal(fundedRes.status, 200);
  assert.equal(loaderCalls, 2);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.appId, PLUGIN_ID);
  assert.equal(recorded[0]?.requests, 1);
  assert.ok((recorded[0]?.computeMs ?? 0) >= 1);
  assert.ok((recorded[0]?.egressBytes ?? 0) > 0);
});

test('createStoreHostedSponsorGate wires hosting-gate pre-check (402) and meter/charge event batching', async () => {
  const seenCalls: Array<{ url: string; token: string | null; body?: Record<string, unknown> }> = [];
  let allowGate = false;
  let chargeStatus = 201;

  const gate = createStoreHostedSponsorGate({
    origin: 'https://store.example',
    serviceToken: 'svc-secret-123',
    fetchImpl: async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = headers.get('x-aiapp-billing-service-token');
      if (input.includes('/api/hosted-apps/hosting-gate/')) {
        seenCalls.push({ url: input, token });
        return new Response(
          JSON.stringify({ appId: PLUGIN_ID, allowed: allowGate, balanceMilliCredits: allowGate ? 250 : 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (input.endsWith('/api/hosted-apps/meter/charge')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenCalls.push({ url: input, token, body: parsed });
        return new Response(JSON.stringify({ ok: chargeStatus === 201 }), {
          status: chargeStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const preBlocked = await gate.checkSponsorPool(PLUGIN_ID);
  assert.deepEqual(preBlocked, { allowed: false, balanceMilliCredits: 0 });
  assert.equal(seenCalls[0]?.token, 'svc-secret-123');

  allowGate = true;
  const preAllowed = await gate.checkSponsorPool(PLUGIN_ID);
  assert.deepEqual(preAllowed, { allowed: true, balanceMilliCredits: 250 });

  const charged = await gate.recordHostingUsage({
    appId: PLUGIN_ID,
    eventId: 'evt-batch-1',
    requests: 1,
    computeMs: 12,
    egressBytes: 64,
  });
  assert.deepEqual(charged, { ok: true });
  const chargePayload = seenCalls[2]?.body;
  assert.equal(chargePayload?.['appId'], PLUGIN_ID);
  assert.equal(chargePayload?.['batchKey'], 'evt-batch-1');
  const events = chargePayload?.['events'] as Array<Record<string, unknown>>;
  assert.deepEqual(
    events.map((e) => Object.keys(e).sort()),
    [
      ['eventId', 'kind', 'quantity'],
      ['eventId', 'kind', 'quantity'],
      ['eventId', 'kind', 'quantity'],
    ],
  );
  assert.deepEqual(
    events.map((e) => ({ kind: e['kind'], quantity: e['quantity'] })),
    [
      { kind: 'requests', quantity: 1 },
      { kind: 'compute_milliseconds', quantity: 12 },
      { kind: 'egress_bytes', quantity: 64 },
    ],
  );

  // Zero-quantity dimensions are omitted so Store's quantity >= 1 rule holds
  const zeroDim = await gate.recordHostingUsage({
    appId: PLUGIN_ID,
    eventId: 'evt-batch-zero',
    requests: 1,
    computeMs: 0,
    egressBytes: 0,
  });
  assert.deepEqual(zeroDim, { ok: true });
  const zeroPayload = seenCalls[3]?.body;
  const zeroEvents = zeroPayload?.['events'] as Array<Record<string, unknown>>;
  assert.deepEqual(
    zeroEvents.map((e) => ({ kind: e['kind'], quantity: e['quantity'] })),
    [{ kind: 'requests', quantity: 1 }],
  );

  chargeStatus = 402;
  const exhausted = await gate.recordHostingUsage({
    appId: PLUGIN_ID,
    eventId: 'evt-batch-2',
    requests: 1,
    computeMs: 5,
    egressBytes: 32,
  });
  assert.deepEqual(exhausted, { ok: false, status: 402, error: 'sponsor_pool_exhausted' });
});

test('createHostedWorkerHandler fails closed with 503 when AIAPP_COMMERCIAL_MODE=1 and sponsor gate config is absent', async () => {
  const { createHostedWorkerHandler } = await import('../dist/runtime/hosted-worker.js');
  const handler = createHostedWorkerHandler();
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() { return { success: true, meta: { changes: 0 } }; },
      };
    },
    async batch() { return []; },
  };
  const r2 = {
    async get() { return null; },
    async put() {},
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };
  const res = await handler(
    new Request('https://sponsored.example/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: VALID_BODY,
    }),
    {
      CATALOG_DB: db,
      ARTIFACTS_BUCKET: r2,
      AIAPP_COMMERCIAL_MODE: '1',
    },
  );
  assert.equal(res.status, 503);
});

test('createStoreHostedSponsorGate and handleHostedDispatchRequest surface 503 on outage/malformed/timeout instead of 402', async () => {
  const loader: HostedLoaderBinding = {
    async get(_key, factory) {
      await factory({});
      return {
        getEntrypoint() {
          return {
            async fetch() {
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
          };
        },
      };
    },
  };

  for (const scenario of ['http_503', 'malformed_json', 'body_timeout'] as const) {
    const gate = createStoreHostedSponsorGate({
      origin: 'https://store.example',
      serviceToken: 'svc-token',
      timeoutMs: 15,
      fetchImpl: async (_url, init) => {
        if (scenario === 'http_503') {
          return new Response('service unavailable', { status: 503 });
        }
        if (scenario === 'malformed_json') {
          return new Response('not-json', { status: 200 });
        }
        // body_timeout: headers arrive immediately, body stream stalls past timeoutMs
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              controller.error(new Error('aborted'));
            });
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    const res = await handleHostedDispatchRequest({
      method: 'POST',
      url: 'https://sponsored.example/_host/dispatch',
      bodyText: VALID_BODY,
      catalog,
      artifacts,
      loader,
      sponsorGate: gate,
    });
    assert.equal(res.status, 503, `expected 503 for ${scenario}, got ${res.status}`);
  }
});

test('P0-03: pre-execution reserve blocks 2 mC pools with 0 plugin executions and releases on plugin error', async () => {
  let pluginExecutions = 0;
  let shouldThrow = false;
  const loader: HostedLoaderBinding = {
    async get(_key, factory) {
      await factory({});
      return {
        getEntrypoint() {
          return {
            async fetch() {
              pluginExecutions += 1;
              if (shouldThrow) throw new Error('plugin crashed');
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
          };
        },
      };
    },
  };

  let poolBalance = 2;
  let releases = 0;
  const gate = createStoreHostedSponsorGate({
    origin: 'https://store.example',
    serviceToken: 'svc-token',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/reserve')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { maxMilliCredits?: number };
        const max = body.maxMilliCredits ?? 3;
        if (poolBalance < max) {
          return new Response(JSON.stringify({ error: 'sponsor_pool_exhausted', balanceMilliCredits: poolBalance }), { status: 402 });
        }
        poolBalance -= max;
        return new Response(JSON.stringify({ ok: true, balanceMilliCredits: poolBalance }), { status: 200 });
      }
      if (url.endsWith('/release')) {
        releases += 1;
        poolBalance += 3;
        return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
      }
      if (url.endsWith('/meter/charge')) {
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // 2 mC < 3 mC min reserve -> 402 BEFORE plugin loads/runs
  const res402 = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader,
    sponsorGate: gate,
  });
  assert.equal(res402.status, 402);
  assert.equal(pluginExecutions, 0);
  assert.equal(poolBalance, 2);

  // Fund 10 mC, plugin throws -> reservation is released back to 10 mC
  poolBalance = 10;
  shouldThrow = true;
  const resErr = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader,
    sponsorGate: gate,
  });
  assert.equal(resErr.status, 503);
  assert.equal(releases, 1);
  assert.equal(poolBalance, 10);

  // 409 conflict on reserve or meter/charge propagates as 409 instead of 503/402
  shouldThrow = false;
  for (const conflictTarget of ['reserve', 'charge'] as const) {
    const gate409 = createStoreHostedSponsorGate({
      origin: 'https://store.example',
      serviceToken: 'svc-token',
      fetchImpl: async (url) => {
        if (url.endsWith('/reserve')) {
          return new Response(JSON.stringify(conflictTarget === 'reserve' ? { error: 'conflict' } : { ok: true }), {
            status: conflictTarget === 'reserve' ? 409 : 200,
          });
        }
        if (url.endsWith('/meter/charge')) {
          return new Response(JSON.stringify({ error: 'conflict' }), {
            status: conflictTarget === 'charge' ? 409 : 201,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const res409 = await handleHostedDispatchRequest({
      method: 'POST',
      url: 'https://sponsored.example/_host/dispatch',
      bodyText: VALID_BODY,
      catalog,
      artifacts,
      loader,
      sponsorGate: gate409,
    });
    assert.equal(res409.status, 409);
  }
});

test('A-7: createHostedWorkerHandler serves GET/HEAD /_aiapp/health without catalog match', async () => {
  const handler = createHostedWorkerHandler();
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() { return { success: true }; },
      };
    },
    async batch() { return []; },
    async exec() { return { count: 0, duration: 0 }; },
  };
  const r2 = {
    async get() { return null; },
    async put() {},
    async head() { return null; },
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };
  const res = await handler(
    new Request('https://core.aiapp.run/_aiapp/health', { method: 'GET' }),
    { CATALOG_DB: db, ARTIFACTS_BUCKET: r2 },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; service: string; commercialMode: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.service, 'aiapp-core-hosted');
  assert.equal(body.commercialMode, false);

  const headRes = await handler(
    new Request('https://core.aiapp.run/_aiapp/health', { method: 'HEAD' }),
    { CATALOG_DB: db, ARTIFACTS_BUCKET: r2 },
  );
  assert.equal(headRes.status, 200);
});

test('P1-03: handleHostedDispatchRequest retries transient 503 recordHostingUsage with same reservationId/eventId and never releases post-exec reservation', async () => {
  const loader: HostedLoaderBinding = {
    async get(_key, factory) {
      await factory({});
      return {
        getEntrypoint() {
          return {
            async fetch() {
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
          };
        },
      };
    },
  };

  let execCount = 0;
  const countingLoader: HostedLoaderBinding = {
    async get(key, factory) {
      execCount += 1;
      return loader.get(key, factory);
    },
  };

  // Case A: transient 503 on first settle attempt succeeds on second attempt with identical reservationId/eventId
  const attemptsA: Array<{ reservationId?: string; eventId: string }> = [];
  let releaseCountA = 0;
  const gateRetryOk: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 100 };
    },
    async reserveHostingBudget() {
      return { ok: true };
    },
    async releaseHostingBudget() {
      releaseCountA += 1;
    },
    async recordHostingUsage(input) {
      attemptsA.push({ reservationId: input.reservationId, eventId: input.eventId });
      if (attemptsA.length === 1) {
        return { ok: false, status: 503, error: 'overage transient outage' };
      }
      return { ok: true };
    },
  };
  const resA = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader: countingLoader,
    sponsorGate: gateRetryOk,
  });
  assert.equal(resA.status, 200);
  assert.equal(execCount, 1);
  assert.equal(attemptsA.length, 2);
  assert.equal(attemptsA[0]?.reservationId, attemptsA[1]?.reservationId);
  assert.equal(attemptsA[0]?.eventId, attemptsA[1]?.eventId);
  assert.equal(releaseCountA, 0);

  // Case B: persistent 503 after retry returns 503 and does NOT release reservation after execution
  let releaseCountB = 0;
  let attemptsB = 0;
  const gateRetryFail: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 100 };
    },
    async reserveHostingBudget() {
      return { ok: true };
    },
    async releaseHostingBudget() {
      releaseCountB += 1;
    },
    async recordHostingUsage() {
      attemptsB += 1;
      return { ok: false, status: 503, error: 'persistent outage' };
    },
  };
  const resB = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader,
    sponsorGate: gateRetryFail,
  });
  assert.equal(resB.status, 503);
  assert.equal(attemptsB, 2);
  assert.equal(releaseCountB, 0);

  // Case C: durable pending settlement reconciliation replays exact reservationId/eventId once without re-executing app
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/d1/migrations/0003_pending_hosted_settlements.sql', 'utf8'));
  const d1 = {
    prepare(query: string) {
      let bound: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          bound = values;
          return this;
        },
        async first() {
          const stmt = sqlite.prepare(query);
          return (stmt.get(...(bound as never[])) as Record<string, unknown> | undefined) ?? null;
        },
        async all() {
          const stmt = sqlite.prepare(query);
          return { results: stmt.all(...(bound as never[])) as Record<string, unknown>[] };
        },
        async run() {
          const stmt = sqlite.prepare(query);
          return stmt.run(...(bound as never[]));
        },
      };
    },
    async batch() {
      return [];
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  };
  const pendingStore = createD1PendingHostedSettlementStore(d1);
  let execCountC = 0;
  const countingLoaderC: HostedLoaderBinding = {
    async get(key, factory) {
      execCountC += 1;
      return loader.get(key, factory);
    },
  };
  const recordedCallsC: Array<{ eventId: string; reservationId?: string; requests: number }> = [];
  let releaseCountC = 0;
  let settleShouldFail = true;
  const gateC: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 100 };
    },
    async reserveHostingBudget() {
      return { ok: true };
    },
    async releaseHostingBudget() {
      releaseCountC += 1;
    },
    async recordHostingUsage(input) {
      recordedCallsC.push({ eventId: input.eventId, reservationId: input.reservationId, requests: input.requests });
      if (settleShouldFail) {
        return { ok: false, status: 503, error: 'sustained outage' };
      }
      return { ok: true };
    },
  };
  const resC = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader: countingLoaderC,
    sponsorGate: gateC,
    pendingSettlementStore: pendingStore,
  });
  assert.equal(resC.status, 503);
  assert.equal(execCountC, 1);
  assert.equal(releaseCountC, 0);
  assert.equal(recordedCallsC.length, 2);
  const dueBefore = await pendingStore.listDue(10);
  assert.equal(dueBefore.length, 1);
  assert.equal(dueBefore[0]?.eventId, recordedCallsC[0]?.eventId);
  assert.equal(dueBefore[0]?.reservationId, recordedCallsC[0]?.reservationId);

  settleShouldFail = false;
  const rec1 = await reconcilePendingHostedSettlements(pendingStore, gateC);
  assert.deepEqual(rec1, { processed: 1, resolved: 1, retained: 0 });
  assert.equal(execCountC, 1);
  assert.equal(recordedCallsC.length, 3);
  assert.equal(recordedCallsC[2]?.eventId, recordedCallsC[0]?.eventId);
  assert.equal(recordedCallsC[2]?.reservationId, recordedCallsC[0]?.reservationId);
  assert.equal((await pendingStore.listDue(10)).length, 0);

  const rec2 = await reconcilePendingHostedSettlements(pendingStore, gateC);
  assert.deepEqual(rec2, { processed: 0, resolved: 0, retained: 0 });

  // Case D: 409/402 terminal rejection is NOT deleted (marked terminal_failure and excluded from retries)
  await pendingStore.save(
    {
      appId: 'app-retry-1',
      eventId: 'evt-conflict-409',
      reservationId: 'res-conflict-409',
      requests: 1,
      computeMs: 5,
      egressBytes: 10,
    },
    'initial 503',
  );
  const gateConflict: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 100 };
    },
    async recordHostingUsage() {
      return { ok: false, status: 409, error: 'reservation_already_settled' };
    },
  };
  const recConflict = await reconcilePendingHostedSettlements(pendingStore, gateConflict);
  assert.deepEqual(recConflict, { processed: 1, resolved: 0, retained: 1 });
  const rowAfter409 = sqlite
    .prepare('SELECT status, attempts, last_error FROM pending_hosted_settlements WHERE event_id = ?')
    .get('evt-conflict-409') as { status: string; attempts: number; last_error: string } | undefined;
  assert.equal(rowAfter409?.status, 'terminal_failure');
  assert.equal(rowAfter409?.attempts, 1);
  assert.equal(rowAfter409?.last_error, '409:reservation_already_settled');
  assert.deepEqual(await reconcilePendingHostedSettlements(pendingStore, gateConflict), {
    processed: 0,
    resolved: 0,
    retained: 0,
  });

  // Case E: hostedWorker.scheduled reconciles pending row via STORE_SERVICE
  const { default: hostedWorker } = await import('../dist/runtime/hosted-worker.js');
  await pendingStore.save(
    {
      appId: 'app-retry-1',
      eventId: 'evt-sched-1',
      reservationId: 'res-sched-1',
      requests: 1,
      computeMs: 7,
      egressBytes: 12,
    },
    '503 outage',
  );
  const schedCalls: string[] = [];
  await hostedWorker.scheduled(
    {},
    {
      CATALOG_DB: d1 as never,
      ARTIFACTS_BUCKET: {
        async get() { return null; },
        async put() {},
        async head() { return null; },
        async delete() {},
        async list() { return { objects: [], truncated: false }; },
      } as never,
      HOSTED_METER_ORIGIN: 'https://store.example',
      AIAPP_BILLING_SERVICE_TOKEN: 'svc-token',
      STORE_SERVICE: {
        async fetch(req: Request) {
          schedCalls.push(req.url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    },
  );
  assert.equal(schedCalls.length, 1);
  assert.equal((await pendingStore.listDue(10)).length, 0);

  // Case F: immediate 402/409 post-execution rejection persists terminal_failure record without releasing or retrying
  for (const rejectStatus of [402, 409] as const) {
    let releaseImm = 0;
    const gateImm: HostedSponsorGate = {
      async checkSponsorPool() {
        return { allowed: true, balanceMilliCredits: 100 };
      },
      async reserveHostingBudget() {
        return { ok: true };
      },
      async releaseHostingBudget() {
        releaseImm += 1;
      },
      async recordHostingUsage(input) {
        recordedCallsC.push({ eventId: input.eventId, reservationId: input.reservationId, requests: input.requests });
        return { ok: false, status: rejectStatus, error: `imm_${rejectStatus}` };
      },
    };
    const resImm = await handleHostedDispatchRequest({
      method: 'POST',
      url: 'https://sponsored.example/_host/dispatch',
      bodyText: VALID_BODY,
      catalog,
      artifacts,
      loader,
      sponsorGate: gateImm,
      pendingSettlementStore: pendingStore,
    });
    assert.equal(resImm.status, rejectStatus);
    assert.equal(releaseImm, 0);
    const lastEvtId = recordedCallsC.at(-1)?.eventId ?? '';
    const rowImm = sqlite
      .prepare('SELECT status, last_error FROM pending_hosted_settlements WHERE event_id = ?')
      .get(lastEvtId) as { status: string; last_error: string } | undefined;
    assert.equal(rowImm?.status, 'terminal_failure');
    assert.equal(rowImm?.last_error, `${rejectStatus}:imm_${rejectStatus}`);
  }
});

test('hosted-dispatch persists failed releaseHostingBudget and reconciles it on scheduled replay', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE pending_hosted_settlements (
      event_id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      reservation_id TEXT,
      requests INTEGER NOT NULL,
      compute_ms INTEGER NOT NULL,
      egress_bytes INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const d1Db = {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      const makeBound = (values: unknown[]) => ({
        bind() {
          throw new Error('unexpected rebind');
        },
        async all() {
          return { results: stmt.all(...(values as never[])) as Record<string, unknown>[] };
        },
        async run() {
          stmt.run(...(values as never[]));
          return { success: true };
        },
      });
      return {
        bind(...values: unknown[]) {
          return makeBound(values);
        },
        async all() {
          return makeBound([]).all();
        },
        async run() {
          return makeBound([]).run();
        },
      };
    },
  };
  const pendingStore = createD1PendingHostedSettlementStore(d1Db);

  const throwingLoader: HostedLoaderBinding = {
    async get() {
      return {
        getEntrypoint() {
          return {
            async fetch() {
              throw new Error('dispatch_loader_boom');
            },
          };
        },
      };
    },
  };

  let releaseCalls = 0;
  let releaseShouldSucceed = false;
  const gate: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 100 };
    },
    async reserveHostingBudget() {
      return { ok: true };
    },
    async releaseHostingBudget() {
      releaseCalls += 1;
      if (!releaseShouldSucceed) {
        return { ok: false, status: 503, error: 'hosted_release_http_503' };
      }
      return { ok: true };
    },
    async recordHostingUsage() {
      return { ok: true };
    },
  };

  const res = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://sponsored.example/_host/dispatch',
    bodyText: VALID_BODY,
    catalog,
    artifacts,
    loader: throwingLoader,
    sponsorGate: gate,
    pendingSettlementStore: pendingStore,
  });
  assert.equal(res.status, 503);
  assert.equal(releaseCalls, 2);

  const due = await pendingStore.listDue(10);
  assert.equal(due.length, 1);
  assert.equal(due[0]?.action, 'release');
  assert.ok(due[0]?.eventId.startsWith('release-'));

  releaseShouldSucceed = true;
  const rec = await reconcilePendingHostedSettlements(pendingStore, gate);
  assert.deepEqual(rec, { processed: 1, resolved: 1, retained: 0 });
  assert.equal((await pendingStore.listDue(10)).length, 0);
});

test('createStoreHostedSponsorGate enforces redirect:manual and refuses 302/opaqueredirect fail-closed with body cancel', async () => {
  const seenRedirects: Array<string | undefined> = [];
  let cancelCount = 0;
  let nextMode: '302' | 'opaque' = '302';

  const gate = createStoreHostedSponsorGate({
    origin: 'https://store.example.test',
    serviceToken: 'svc-secret-tok',
    fetchImpl: async (_input, init) => {
      seenRedirects.push(init?.redirect);
      const body = new ReadableStream({
        cancel() {
          cancelCount += 1;
        },
      });
      if (nextMode === 'opaque') {
        return {
          type: 'opaqueredirect',
          status: 0,
          ok: false,
          body,
        } as unknown as Response;
      }
      return new Response(body, {
        status: 302,
        headers: { location: 'https://evil.example.test/steal' },
      });
    },
  });

  const poolRes = await gate.checkSponsorPool('app-1');
  assert.deepEqual(poolRes, { allowed: false, balanceMilliCredits: 0, unavailable: true });

  const reserveRes = await gate.reserveHostingBudget!({ appId: 'app-1', operationId: 'op-1', maxMilliCredits: 100 });
  assert.deepEqual(reserveRes, { ok: false, status: 503, error: 'sponsor_meter_unavailable' });

  nextMode = 'opaque';
  const releaseRes = await gate.releaseHostingBudget!({ appId: 'app-1', operationId: 'op-1' });
  assert.deepEqual(releaseRes, { ok: false, status: 503, error: 'hosted_release_redirect_refused' });

  const chargeRes = await gate.recordHostingUsage({
    appId: 'app-1',
    eventId: 'evt-1',
    requests: 1,
    computeMs: 0,
    egressBytes: 0,
  });
  assert.deepEqual(chargeRes, { ok: false, status: 503, error: 'sponsor_meter_unavailable' });

  assert.deepEqual(seenRedirects, ['manual', 'manual', 'manual', 'manual']);
  assert.equal(cancelCount, 4);
});

test('createHostedWorkerHandler /_aiapp/health emits Allow on 405 and baseline security headers on 200; isolate 302/opaqueredirect releases sponsor budget', async () => {
  const handler = createHostedWorkerHandler();
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() { return { success: true }; },
      };
    },
    async batch() { return []; },
    async exec() { return { count: 0, duration: 0 }; },
  };
  const r2 = {
    async get() { return null; },
    async put() {},
    async head() { return null; },
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };

  const healthGet = await handler(
    new Request('https://core.aiapp.run/_aiapp/health', { method: 'GET' }),
    { CATALOG_DB: db, ARTIFACTS_BUCKET: r2 },
  );
  assert.equal(healthGet.status, 200);
  assert.equal(healthGet.headers.get('x-frame-options'), 'DENY');
  assert.equal(healthGet.headers.get('referrer-policy'), 'no-referrer');

  const health405 = await handler(
    new Request('https://core.aiapp.run/_aiapp/health', { method: 'POST' }),
    { CATALOG_DB: db, ARTIFACTS_BUCKET: r2 },
  );
  assert.equal(health405.status, 405);
  assert.equal(health405.headers.get('allow'), 'GET, HEAD');
  assert.equal(health405.headers.get('x-content-type-options'), 'nosniff');

  let released = 0;
  let cancelled = 0;
  let nextMode: '302' | 'opaque' = '302';
  const catalog: HostedCatalogFace = {
    async resolveEntry() {
      return {
        status: 'ok',
        appId: PLUGIN_ID,
        environment: 'production',
        releaseId: RELEASE_DIGEST,
        canonicalOrigin: 'https://sponsored.example.test',
        publicOrigins: ['https://sponsored.example.test'],
        hostDepsRevoked: false,
        artifacts: [{ role: 'host-module', path: '/host.js', digest: MODULE_DIGEST, mediaType: 'text/javascript', byteSize: MODULE_BYTES.byteLength }],
      };
    },
  };
  const artifacts: HostedArtifactFace = {
    async loadArtifact() {
      return MODULE_BYTES;
    },
  };
  const loader: HostedLoaderBinding = {
    async get(_key, factory) {
      await factory({});
      return {
        getEntrypoint() {
          return {
            async fetch() {
              const body = new ReadableStream({
                cancel() {
                  cancelled += 1;
                },
              });
              if (nextMode === 'opaque') {
                return { type: 'opaqueredirect', status: 0, ok: false, body } as unknown as Response;
              }
              return new Response(body, { status: 302, headers: { location: 'https://evil.example.test' } });
            },
          };
        },
      };
    },
  };
  const sponsorGate: HostedSponsorGate = {
    async checkSponsorPool() {
      return { allowed: true, balanceMilliCredits: 1000 };
    },
    async reserveHostingBudget() {
      return { ok: true, reservedMilliCredits: 10 };
    },
    async releaseHostingBudget() {
      released += 1;
      return { ok: true };
    },
    async recordHostingUsage() {
      throw new Error('recordHostingUsage must not be called on rejected isolate redirect');
    },
  };

  for (const mode of ['302', 'opaque'] as const) {
    nextMode = mode;
    const outcome = await handleHostedDispatchRequest({
      method: 'POST',
      url: 'https://sponsored.example.test/host',
      bodyText: VALID_BODY,
      catalog,
      artifacts,
      loader,
      sponsorGate,
    });
    assert.equal(outcome.status, 503);
  }
  assert.equal(released, 2);
  assert.equal(cancelled, 2);
});
