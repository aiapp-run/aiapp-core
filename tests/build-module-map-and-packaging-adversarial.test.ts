import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { assembleWorkerdModuleMap } from '../src/build/module-map.js';
import { resolveSharedExternals } from '../src/build/packaging.js';
import { ContractError } from '../src/contracts/index.js';
import { WORKER_JSON_BODY_BYTE_BUDGET } from '../src/runtime/loader/module-graph.js';

test('resolveSharedExternals inspects non-enumerable hostProvidedExternals properties', () => {
  const hostProvidedExternals: Record<string, string> = {
    react: '19.0.0',
  };
  Object.defineProperty(hostProvidedExternals, '@deepseek-ai/dsh-bad', {
    value: 'not-a-semver',
    enumerable: false,
    configurable: true,
  });

  expect(() =>
    resolveSharedExternals({
      manifestExternals: ['react'],
      hostProvidedExternals,
      where: 'test',
    }),
  ).toThrow(ContractError);
});

async function invokeWrapperFetch(
  mainJs: string,
  request: Request,
): Promise<Response> {
  const dir = mkdtempSync(join(tmpdir(), 'aiapp-core-map-wrapper-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n', 'utf8');
    writeFileSync(join(dir, 'main.js'), mainJs, 'utf8');
    writeFileSync(join(dir, 'host.js'), 'export default { services: { echo: (input, ctx) => ({ input, ctx }) } };\n', 'utf8');
    writeFileSync(
      join(dir, 'dsh-kernel-base.js'),
      'export async function openTrustedAppBaseContext() { return { ctx: {}, mount: { batch: async () => {} } }; }\nexport function hostLoaderStatus() { return { entries: [] }; }\n',
      'utf8',
    );
    const mod = (await import(`${pathToFileURL(join(dir, 'main.js')).href}?t=${Date.now()}-${Math.random()}`)) as {
      default: { fetch: (req: Request) => Promise<Response> };
    };
    return await mod.default.fetch(request);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('assembleWorkerdModuleMap guards body and header JSON with bounded duplicate/proto/depth checks', async () => {
  const legacyMap = assembleWorkerdModuleMap({
    hostBytes: Buffer.from('export default { services: {} };\n', 'utf8'),
  });
  const legacyMain = legacyMap.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';
  expect(legacyMain).not.toContain('req.json()');
  expect(legacyMain).toContain('readJsonBodyBounded');
  expect(legacyMain).toContain('parseJsonBounded');

  const dshMap = assembleWorkerdModuleMap({
    hostBytes: Buffer.from('export default { name: "p", apply() {} };\n', 'utf8'),
    dshKernelBytes: Buffer.from('export function openTrustedAppBaseContext() {} export function hostLoaderStatus() {}\n', 'utf8'),
  });
  const dshMain = dshMap.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';
  expect(dshMain).not.toContain('req.json()');
  expect(dshMain).toContain('readJsonBodyBounded');
  expect(dshMain).toContain('parseJsonBounded');

  const okRes = await invokeWrapperFetch(
    legacyMain,
    new Request('http://host/echo', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'x-aiapp-internal-context': JSON.stringify({ userId: 'u1' }) },
    }),
  );
  expect(okRes.status).toBe(200);
  expect(await okRes.json()).toEqual({ input: { hello: 'world' }, ctx: { userId: 'u1' } });

  for (const [label, mainJs, path] of [
    ['legacy', legacyMain, '/echo'],
    ['dsh', dshMain, '/echo'],
  ] as const) {
    let canceled = false;
    const oversizedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
      },
      cancel() {
        canceled = true;
      },
    });
    const oversizedRes = await invokeWrapperFetch(
      mainJs,
      new Request(`http://host${path}`, {
        method: 'POST',
        body: oversizedBody,
        headers: { 'content-length': String(WORKER_JSON_BODY_BYTE_BUDGET + 1) },
        duplex: 'half',
      }),
    );
    expect(oversizedRes.status, `${label} oversized content-length`).toBe(413);
    expect(canceled, `${label} oversized cancels stream`).toBe(true);

    for (const badBody of ['{"a":1,"a":2}', '{"__proto__":{"polluted":true}}', `${'['.repeat(65)}1${']'.repeat(65)}`]) {
      const badRes = await invokeWrapperFetch(
        mainJs,
        new Request(`http://host${path}`, { method: 'POST', body: badBody }),
      );
      expect(badRes.status, `${label} rejects ${badBody.slice(0, 20)}`).toBe(400);
      expect(await badRes.json()).toEqual({ error: 'invalid JSON body' });
    }

    for (const badHeader of ['{"a":1,"a":2}', '{"__proto__":{"polluted":true}}', 'x'.repeat(16385)]) {
      const badCtxRes = await invokeWrapperFetch(
        mainJs,
        new Request(`http://host${path}`, {
          method: 'POST',
          body: '{}',
          headers: { 'x-aiapp-internal-context': badHeader },
        }),
      );
      expect(badCtxRes.status, `${label} bad internal context`).toBe(400);
      expect(await badCtxRes.json()).toEqual({ error: 'invalid internal context' });
    }
  }

  for (const badPin of ['{"a":1,"a":2}', '{"__proto__":{"polluted":true}}', 'x'.repeat(16385)]) {
    const badPinRes = await invokeWrapperFetch(
      dshMain,
      new Request('http://host/echo', {
        method: 'POST',
        body: '{}',
        headers: { 'x-aiapp-dsh-kernel-pin': badPin },
      }),
    );
    expect(badPinRes.status).toBe(400);
    expect(await badPinRes.json()).toEqual({ error: 'invalid dsh kernel pin' });
  }
});
