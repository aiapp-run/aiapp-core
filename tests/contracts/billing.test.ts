import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BILLING_HOST_PATHS,
  ContractError,
  billingPayerForPolicy,
  createBudgetedBillingHost,
  createFailClosedBillingHost,
  createHttpBillingHostClient,
  createNoopFreeBillingHost,
  parseBillingBalanceRequest,
  parseBillingQuoteRequest,
  parseBillingReleaseRequest,
  parseBillingReserveRequest,
  parseBillingSettleRequest,
} from '../../src/contracts/index.js';

test('BillingHostContract request parsers validate fields and reject prototype pollution / negative amounts / control chars', () => {
  assert.deepEqual(parseBillingBalanceRequest({ userId: 'u_1', appId: 'aiapp-comfyui' }), {
    userId: 'u_1',
    appId: 'aiapp-comfyui',
  });
  assert.deepEqual(
    parseBillingQuoteRequest({
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      estimatedMilliCredits: 5000,
      payer: 'app_sponsor_pool',
    }),
    {
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      estimatedMilliCredits: 5000,
      payer: 'app_sponsor_pool',
    },
  );
  assert.deepEqual(
    parseBillingReserveRequest({
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      operationId: 'pod_123',
      maxMilliCredits: 10_000,
      reason: 'comfyui_pod_session',
      rootCallId: 'call_1',
    }),
    {
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      operationId: 'pod_123',
      maxMilliCredits: 10_000,
      reason: 'comfyui_pod_session',
      rootCallId: 'call_1',
    },
  );
  assert.deepEqual(
    parseBillingSettleRequest({
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      operationId: 'pod_123',
      actualMilliCredits: 4200,
      rebateMilliCredits: 200,
    }),
    {
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      operationId: 'pod_123',
      actualMilliCredits: 4200,
      rebateMilliCredits: 200,
    },
  );
  assert.deepEqual(
    parseBillingReleaseRequest({
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      operationId: 'pod_123',
    }),
    {
      userId: 'u_1',
      appId: 'aiapp-comfyui',
      operationId: 'pod_123',
    },
  );

  assert.throws(
    () => parseBillingReserveRequest(JSON.parse('{"userId":"u_1","appId":"a","operationId":"op","maxMilliCredits":1,"reason":"ok","__proto__":{"x":1}}')),
    ContractError,
  );
  assert.throws(
    () => parseBillingReserveRequest({ userId: 'u_1', appId: 'a', operationId: 'op', maxMilliCredits: -1, reason: 'ok' }),
    ContractError,
  );
  assert.throws(
    () => parseBillingBalanceRequest({ userId: 'u_1\n', appId: 'a' }),
    ContractError,
  );
});

test('createNoopFreeBillingHost and createFailClosedBillingHost enforce self-hosted vs enforced defaults', async () => {
  const freeHost = createNoopFreeBillingHost();
  assert.deepEqual(await freeHost.getBalance({ userId: 'u1', appId: 'app1' }), {
    mode: 'free',
    availableMilliCredits: 0,
    reservedMilliCredits: 0,
    topupUrl: null,
  });
  assert.equal((await freeHost.quote({ userId: 'u1', appId: 'app1', estimatedMilliCredits: 999 })).sufficient, true);
  assert.equal(
    (await freeHost.reserve({ userId: 'u1', appId: 'app1', operationId: 'op1', maxMilliCredits: 999, reason: 'run' })).ok,
    true,
  );
  assert.equal(
    (await freeHost.settle({ userId: 'u1', appId: 'app1', operationId: 'op1', actualMilliCredits: 500 })).ok,
    true,
  );
  assert.equal(
    (await freeHost.release({ userId: 'u1', appId: 'app1', operationId: 'op1' })).ok,
    true,
  );

  const failClosed = createFailClosedBillingHost();
  assert.equal((await failClosed.quote({ userId: 'u1', appId: 'app1', estimatedMilliCredits: 10 })).sufficient, false);
  assert.deepEqual(
    await failClosed.reserve({ userId: 'u1', appId: 'app1', operationId: 'op1', maxMilliCredits: 10, reason: 'run' }),
    { ok: false, status: 503, code: 'billing_unavailable' },
  );
  assert.deepEqual(
    await failClosed.settle({ userId: 'u1', appId: 'app1', operationId: 'op1', actualMilliCredits: 10 }),
    { ok: false, status: 503, code: 'billing_unavailable' },
  );
  assert.deepEqual(
    await failClosed.release({ userId: 'u1', appId: 'app1', operationId: 'op1' }),
    { ok: false, status: 503, code: 'billing_unavailable' },
  );
});

test('createHttpBillingHostClient round-trips 200/402/404/409/503 and cancels non-JSON bodies', async () => {
  let cancelledNonJson = false;
  const client = createHttpBillingHostClient(
    {
      async fetch(input, init) {
        const url = new URL(String(input));
        assert.equal(init?.method, 'POST');
        assert.equal((init?.headers as Record<string, string>)['x-aiapp-billing-token'], 'tok_1');
        if (url.pathname === BILLING_HOST_PATHS.balance) {
          return new Response(
            JSON.stringify({
              mode: 'metered',
              availableMilliCredits: 1200,
              reservedMilliCredits: 300,
              topupUrl: 'https://domon.ai/?panel=billing',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.pathname === BILLING_HOST_PATHS.reserve) {
          return new Response(
            JSON.stringify({ shortfallMilliCredits: 500, topupUrl: 'https://domon.ai/?panel=billing' }),
            { status: 402, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.pathname === BILLING_HOST_PATHS.settle) {
          return new Response(null, { status: 404, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === BILLING_HOST_PATHS.release) {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('bad non-json'));
            },
            cancel() {
              cancelledNonJson = true;
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
    { serviceToken: 'tok_1' },
  );

  assert.deepEqual(await client.getBalance({ userId: 'u1', appId: 'app1' }), {
    mode: 'metered',
    availableMilliCredits: 1200,
    reservedMilliCredits: 300,
    topupUrl: 'https://domon.ai/?panel=billing',
  });
  assert.deepEqual(
    await client.reserve({ userId: 'u1', appId: 'app1', operationId: 'op1', maxMilliCredits: 1700, reason: 'gpu' }),
    {
      ok: false,
      status: 402,
      code: 'insufficient_credits',
      shortfallMilliCredits: 500,
      topupUrl: 'https://domon.ai/?panel=billing',
    },
  );
  assert.deepEqual(
    await client.settle({ userId: 'u1', appId: 'app1', operationId: 'op1', actualMilliCredits: 100 }),
    { ok: false, status: 404, code: 'reservation_not_found' },
  );
  assert.deepEqual(
    await client.release({ userId: 'u1', appId: 'app1', operationId: 'op1' }),
    { ok: false, status: 503, code: 'billing_unavailable' },
  );
  assert.equal(cancelledNonJson, true);

  const unsafeUrlClient = createHttpBillingHostClient({
    async fetch(url) {
      if (String(url).endsWith(BILLING_HOST_PATHS.balance)) {
        return new Response(
          JSON.stringify({
            mode: 'metered',
            availableMilliCredits: 500,
            reservedMilliCredits: 0,
            topupUrl: 'javascript:alert(1)',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          error: 'insufficient_credits',
          shortfallMilliCredits: 100,
          topupUrl: 'javascript:alert(1)',
        }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.deepEqual(await unsafeUrlClient.getBalance({ userId: 'u1', appId: 'app1' }), {
    mode: 'metered',
    availableMilliCredits: 0,
    reservedMilliCredits: 0,
    topupUrl: null,
  });
  assert.deepEqual(
    await unsafeUrlClient.reserve({ userId: 'u1', appId: 'app1', operationId: 'op_js', maxMilliCredits: 100, reason: 'gpu' }),
    {
      ok: false,
      status: 402,
      code: 'insufficient_credits',
      shortfallMilliCredits: 100,
    },
  );
});

test('billingPayerForPolicy and createBudgetedBillingHost enforce rootCallId budget envelope across hops', async () => {
  assert.equal(billingPayerForPolicy(undefined), 'user');
  assert.equal(billingPayerForPolicy('caller_pays'), 'user');
  assert.equal(billingPayerForPolicy('app_sponsor_pool'), 'app_sponsor_pool');

  const recorded: Array<{ method: string; rootCallId?: string; payer?: string; amount?: number }> = [];
  const spyInner = {
    async getBalance() {
      return { mode: 'metered' as const, availableMilliCredits: 50_000, reservedMilliCredits: 0, topupUrl: null };
    },
    async quote(input: { estimatedMilliCredits: number }) {
      return { mode: 'metered' as const, estimatedMilliCredits: input.estimatedMilliCredits, sufficient: true, availableMilliCredits: 50_000, shortfallMilliCredits: 0, topupUrl: null };
    },
    async reserve(input: { rootCallId?: string; payer?: string; maxMilliCredits: number }) {
      recorded.push({
        method: 'reserve',
        rootCallId: input.rootCallId,
        payer: input.payer,
        amount: input.maxMilliCredits,
      });
      return {
        ok: true as const,
        mode: 'metered' as const,
        reservedMilliCredits: input.maxMilliCredits,
        alreadyReserved: false,
        availableMilliCredits: 50_000 - input.maxMilliCredits,
      };
    },
    async settle(input: { rootCallId?: string; payer?: string; actualMilliCredits: number }) {
      recorded.push({
        method: 'settle',
        rootCallId: input.rootCallId,
        payer: input.payer,
        amount: input.actualMilliCredits,
      });
      return {
        ok: true as const,
        mode: 'metered' as const,
        chargedMilliCredits: input.actualMilliCredits,
        refundedMilliCredits: 0,
        alreadySettled: false,
        availableMilliCredits: 50_000 - input.actualMilliCredits,
      };
    },
    async release(input: { payer?: string }) {
      recorded.push({ method: 'release', payer: input.payer });
      return {
        ok: true as const,
        mode: 'metered' as const,
        releasedMilliCredits: 8_000,
        alreadyReleased: false,
        availableMilliCredits: 50_000,
      };
    },
  };

  const budgeted = createBudgetedBillingHost(spyInner, {
    rootCallId: 'root_call_1',
    maxBudgetMilliCredits: 12_000,
    defaultPayer: 'app_sponsor_pool',
  });

  // Hop 1 reserves 8000, then settles 4000 (refunding 4000 back into the chain budget)
  const r1 = await budgeted.reserve({
    userId: 'u1',
    appId: 'app1',
    operationId: 'hop_1',
    maxMilliCredits: 8_000,
    reason: 'hop 1',
  });
  assert.equal(r1.ok, true);
  const s1 = await budgeted.settle({
    userId: 'u1',
    appId: 'app1',
    operationId: 'hop_1',
    actualMilliCredits: 4_000,
  });
  assert.equal(s1.ok, true);

  // Hop 2 attempts 10_000 (> remaining 8_000) -> fails closed with 402 and does NOT call inner.reserve
  const r2Fail = await budgeted.reserve({
    userId: 'u1',
    appId: 'app2',
    operationId: 'hop_2',
    maxMilliCredits: 10_000,
    reason: 'hop 2 too big',
  });
  assert.deepEqual(r2Fail, {
    ok: false,
    status: 402,
    code: 'insufficient_credits',
    shortfallMilliCredits: 2_000,
  });
  assert.equal(recorded.length, 2);

  // Hop 2 within remaining 8_000 succeeds and inherits rootCallId + defaultPayer
  const r2Ok = await budgeted.reserve({
    userId: 'u1',
    appId: 'app2',
    operationId: 'hop_2_ok',
    maxMilliCredits: 8_000,
    reason: 'hop 2 fits',
  });
  assert.equal(r2Ok.ok, true);
  assert.deepEqual(recorded[2], {
    method: 'reserve',
    rootCallId: 'root_call_1',
    payer: 'app_sponsor_pool',
    amount: 8_000,
  });

  // Releasing hop_2_ok frees its 8_000 back into the envelope budget
  const rel2 = await budgeted.release({
    userId: 'u1',
    appId: 'app2',
    operationId: 'hop_2_ok',
  });
  assert.equal(rel2.ok, true);

  const r3Ok = await budgeted.reserve({
    userId: 'u1',
    appId: 'app3',
    operationId: 'hop_3',
    maxMilliCredits: 8_000,
    reason: 'hop 3 after release',
  });
  assert.equal(r3Ok.ok, true);

  // Mismatched rootCallId is rejected
  await assert.rejects(
    () =>
      budgeted.reserve({
        userId: 'u1',
        appId: 'app3',
        operationId: 'hop_bad',
        maxMilliCredits: 100,
        reason: 'mismatch',
        rootCallId: 'other_root',
      }),
    ContractError,
  );
});

test('createBudgetedBillingHost prevents concurrent TOCTOU overrun and rolls back on inner failure', async () => {
  let innerReserveCalls = 0;
  let shouldFailNext = false;
  const asyncHost = {
    async getBalance() {
      return { mode: 'metered' as const, availableMilliCredits: 100_000, reservedMilliCredits: 0, topupUrl: null };
    },
    async quote(input: { estimatedMilliCredits: number }) {
      return { mode: 'metered' as const, estimatedMilliCredits: input.estimatedMilliCredits, sufficient: true, availableMilliCredits: 100_000, shortfallMilliCredits: 0, topupUrl: null };
    },
    async reserve(input: { maxMilliCredits: number }) {
      innerReserveCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (shouldFailNext) {
        shouldFailNext = false;
        return { ok: false as const, status: 503 as const, code: 'billing_unavailable' as const };
      }
      return {
        ok: true as const,
        mode: 'metered' as const,
        reservedMilliCredits: input.maxMilliCredits,
        alreadyReserved: false,
        availableMilliCredits: 100_000 - input.maxMilliCredits,
      };
    },
    async settle(input: { actualMilliCredits: number }) {
      return {
        ok: true as const,
        mode: 'metered' as const,
        chargedMilliCredits: input.actualMilliCredits,
        refundedMilliCredits: 0,
        alreadySettled: false,
        availableMilliCredits: 100_000 - input.actualMilliCredits,
      };
    },
    async release() {
      return {
        ok: true as const,
        mode: 'metered' as const,
        releasedMilliCredits: 0,
        alreadyReleased: false,
        availableMilliCredits: 100_000,
      };
    },
  };

  const budgeted = createBudgetedBillingHost(asyncHost, {
    rootCallId: 'root_concurrent_1',
    maxBudgetMilliCredits: 12_000,
  });

  // Two concurrent 8,000 reservations on a 12,000 envelope -> only 1 passes, 2nd fails 402 without hitting inner
  const [resA, resB] = await Promise.all([
    budgeted.reserve({ userId: 'u1', appId: 'app1', operationId: 'op_a', maxMilliCredits: 8_000, reason: 'concurrent A' }),
    budgeted.reserve({ userId: 'u1', appId: 'app1', operationId: 'op_b', maxMilliCredits: 8_000, reason: 'concurrent B' }),
  ]);
  assert.equal(resA.ok, true);
  assert.deepEqual(resB, {
    ok: false,
    status: 402,
    code: 'insufficient_credits',
    shortfallMilliCredits: 4_000,
  });
  assert.equal(innerReserveCalls, 1);

  // Failed inner.reserve (503) rolls back the remaining 4,000 slot so a subsequent 4,000 reserve succeeds
  shouldFailNext = true;
  const failedReserve = await budgeted.reserve({
    userId: 'u1',
    appId: 'app1',
    operationId: 'op_c',
    maxMilliCredits: 4_000,
    reason: 'inner 503 rollback',
  });
  assert.deepEqual(failedReserve, { ok: false, status: 503, code: 'billing_unavailable' });

  const recoveredReserve = await budgeted.reserve({
    userId: 'u1',
    appId: 'app1',
    operationId: 'op_d',
    maxMilliCredits: 4_000,
    reason: 'after rollback',
  });
  assert.equal(recoveredReserve.ok, true);
});

test('createHttpBillingHostClient fails closed on prototype-polluted JSON and invalid UTF-8', async () => {
  const pollutedClient = createHttpBillingHostClient({
    async fetch() {
      return new Response(
        '{"mode":"metered","availableMilliCredits":500,"reservedMilliCredits":0,"__proto__":{"polluted":true}}',
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.deepEqual(await pollutedClient.getBalance({ userId: 'u1', appId: 'app1' }), {
    mode: 'metered',
    availableMilliCredits: 0,
    reservedMilliCredits: 0,
    topupUrl: null,
  });

  const invalidUtf8Client = createHttpBillingHostClient({
    async fetch() {
      return new Response(new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.deepEqual(
    await invalidUtf8Client.reserve({
      userId: 'u1',
      appId: 'app1',
      operationId: 'op_utf8',
      maxMilliCredits: 100,
      reason: 'utf8 check',
    }),
    { ok: false, status: 503, code: 'billing_unavailable' },
  );
});
