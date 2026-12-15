import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BILLING_HOST_PATHS,
  ContractError,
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
