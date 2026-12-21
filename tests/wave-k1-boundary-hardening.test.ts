import * as http from 'node:http';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';
import { Miniflare } from 'miniflare';

import { parseTauriAppSwitchTarget } from '../hosts/tauri/contracts/app-switch.js';
import { resolveAndVerifyKernelIdentity } from '../hosts/tauri/frontend-src/kernel-identity.js';
import {
  DevArtifactProductionLeakError,
  gateProductionAssemblyArtifacts,
} from '../src/build/dev-profile-guard.js';
import { buildApp } from '../src/build/index.js';
import { parseJsonText } from '../src/build/repro-json.js';
import { ContractError } from '../src/contracts/errors.js';
import { parseSafeJson } from '../src/contracts/safe-json.js';
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import { parseExactSemverVersion, parseVersionRange } from '../src/contracts/version-range.js';
import {
  ReleaseGenerationConflict,
  activateRelease,
  getReleaseStatus,
  initHello,
  prepareDshKernel,
  revokeRelease,
  rollbackRelease,
  runMigrations,
} from '../src/control/index.js';
import { portOfOrigin } from '../src/launcher/index.js';
import { verifySyntheticSessionToken } from '../src/runtime/identity.js';
import { createPluginIsolateDispatcher } from '../src/runtime/isolate-dispatcher.js';
import { createLoaderGateway, readResponseBodyBounded } from '../src/runtime/loader/index.js';
import {
  DSH_WRAPPER_SOURCE,
  HOST_NODE_FS_PROMISES_GUARD,
  WRAPPER_SOURCE,
  createVfsAssetsModuleSource,
  materializeWorkerdModuleGraph,
} from '../src/runtime/loader/module-graph.js';
import { startDevServer } from '../src/runtime/server.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { testPortBand } from './helpers/pickPort.js';

const RUNTIME_PORT_BAND = testPortBand({ min: 19910, max: 19919 });

function postJsonRaw(
  port: number,
  path: string,
  body: string,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body, 'utf8'),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test.describe('Wave K1 — boundary hardening in module-graph and runtime server', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let port = 0;

  test.beforeAll(async () => {
    let lastErr: unknown;
    for (let candidate = RUNTIME_PORT_BAND.max; candidate >= RUNTIME_PORT_BAND.min; candidate -= 1) {
      const nextScenario = makeScenario({
        name: `wave-k1-server-${String(candidate)}`,
        fixturePath: exampleFullAppJson(),
        ports: [candidate],
      });
      await buildApp({
        appJsonPath: nextScenario.appJsonPath,
        workDir: nextScenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      runMigrations(nextScenario.dbPath);
      prepareDshKernel({
        dbPath: nextScenario.dbPath,
        workDir: nextScenario.workDir,
        version: '0.2.2-rc.4',
      });
      initHello({
        dbPath: nextScenario.dbPath,
        workDir: nextScenario.workDir,
        allowedOrigins: nextScenario.origins,
      });
      try {
        server = await startDevServer({
          dbPath: nextScenario.dbPath,
          workDir: nextScenario.workDir,
          port: candidate,
        });
        scenario = nextScenario;
        port = candidate;
        return;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('EADDRINUSE')) {
          throw err;
        }
      }
    }
    throw lastErr;
  });

  test.afterAll(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
  });

  test('server rejects >64-depth JSON payload fail-closed with 400 __max_depth__', async () => {
    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 70; i += 1) {
      deep = { child: deep };
    }
    const res = await postJsonRaw(port, '/host/greet', JSON.stringify(deep));
    expect(res.status).toBe(400);
    expect(res.body).toContain('__max_depth__');
  });

  test('server rejects duplicate JSON object keys in the dispatch body with 400 invalid-json', async () => {
    const res = await postJsonRaw(port, '/host/greet', '{"name":"first","name":"second"}');
    expect(res.status).toBe(400);
    expect(parseSafeJson(res.body)).toEqual({
      error: 'invalid-json',
      message: 'request body must be valid JSON',
    });
  });

  function fixedAnswerGateway(status: number, body: string): LoaderGateway {
    return {
      async dispatch() {
        return {
          status,
          body,
          loaderGets: 1,
          loaderBinds: 1,
          codeFetches: 1,
          businessDispatches: 1,
          unregisteredRejects: 0,
          contractViolations: 0,
          digestFailures: 0,
          businessHandlerInvoked: true,
          actualAudit: null,
        };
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

  async function startInjectedGatewayServer(
    gateway: LoaderGateway,
  ): Promise<{ server: DevServer; scenario: Scenario }> {
    let lastErr: unknown;
    for (let candidate = RUNTIME_PORT_BAND.min; candidate <= RUNTIME_PORT_BAND.max; candidate += 1) {
      if (candidate === port) continue;
      const nextScenario = makeScenario({
        name: `wave-k1-injected-${String(candidate)}`,
        fixturePath: exampleFullAppJson(),
        ports: [candidate],
      });
      await buildApp({
        appJsonPath: nextScenario.appJsonPath,
        workDir: nextScenario.workDir,
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
      runMigrations(nextScenario.dbPath);
      prepareDshKernel({ dbPath: nextScenario.dbPath, workDir: nextScenario.workDir, version: '0.2.2-rc.4' });
      initHello({ dbPath: nextScenario.dbPath, workDir: nextScenario.workDir, allowedOrigins: nextScenario.origins });
      try {
        const server = await startDevServer({
          dbPath: nextScenario.dbPath,
          workDir: nextScenario.workDir,
          port: candidate,
          gateway,
        });
        return { server, scenario: nextScenario };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('EADDRINUSE')) throw err;
        lastErr = err;
        cleanupScenario(nextScenario);
      }
    }
    throw lastErr;
  }

  test('server keeps refused loader 501 bodies out of the dispatch error envelope and the stats face', async () => {
    const { server: dupServer, scenario: dupScenario } = await startInjectedGatewayServer(
      fixedAnswerGateway(501, '{"error":"first","error":"second"}'),
    );
    try {
      const res = await postJsonRaw(dupServer.port, '/host/greet', '{}');
      expect(res.status).toBe(501);
      expect(res.body).not.toContain('first');
      expect(res.body).not.toContain('second');
      expect(parseSafeJson(res.body)).toEqual({
        error: 'aiapp-core: loader answered 501 for service greet: unreadable downstream error body',
      });

      const statsRes = await fetch(`http://127.0.0.1:${String(dupServer.port)}/_aiapp/stats`, {
        headers: { accept: 'application/json' },
      });
      expect(statsRes.status).toBe(200);
      const statsText = await statsRes.text();
      expect(statsText).not.toContain('first');
      expect(statsText).not.toContain('second');
      const statsBody: unknown = parseSafeJson(statsText);
      expect(statsBody).toEqual(
        expect.objectContaining({
          hostLastDispatch: expect.objectContaining({ status: 501, responseSnippet: 'unreadable downstream error body' }),
        }),
      );
    } finally {
      await dupServer.close();
      cleanupScenario(dupScenario);
    }
  });

  test('server keeps unparseable downstream 501 bodies out of the dispatch response and the stats face', async () => {
    const marker = 'DOWNSTREAM-MARKER-Q3F8';
    const { server: htmlServer, scenario: htmlScenario } = await startInjectedGatewayServer(
      fixedAnswerGateway(501, `<html><body>${marker} rejected</body></html>`),
    );
    try {
      const res = await postJsonRaw(htmlServer.port, '/host/greet', '{}');
      expect(res.status).toBe(501);
      expect(res.body).not.toContain(marker);
      expect(parseSafeJson(res.body)).toEqual({
        error: 'aiapp-core: loader answered 501 for service greet: unreadable downstream error body',
      });

      const statsRes = await fetch(`http://127.0.0.1:${String(htmlServer.port)}/_aiapp/stats`, {
        headers: { accept: 'application/json' },
      });
      expect(statsRes.status).toBe(200);
      const statsText = await statsRes.text();
      expect(statsText).not.toContain(marker);
    } finally {
      await htmlServer.close();
      cleanupScenario(htmlScenario);
    }
  });

  test('Wave K17: /host accepts a body of exactly the 1 MiB budget and refuses one byte more', async () => {
    const at = '{"pad":"' + 'x'.repeat(1048576 - 10) + '"}';
    expect(Buffer.byteLength(at, 'utf8')).toBe(1048576);
    const okRes = await postJsonRaw(port, '/host/greet', at);
    expect(okRes.status).toBe(200);

    const over = '{"pad":"' + 'x'.repeat(1048576 - 9) + '"}';
    expect(Buffer.byteLength(over, 'utf8')).toBe(1048577);
    const overRes = await postJsonRaw(port, '/host/greet', over);
    expect(overRes.status).toBe(413);
  });

  test('HOST_NODE_FS_PROMISES_GUARD rejects malformed UTF-8 bytes via fatal TextDecoder', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aiapp-core-w-k1-'));
    try {
      const assetsSource = createVfsAssetsModuleSource({
        '/bad.txt': Buffer.from([0xff, 0xfe, 0x80]),
      });
      writeFileSync(join(tmpDir, 'host-vfs-assets.mjs'), assetsSource, 'utf8');
      writeFileSync(
        join(tmpDir, 'guard.mjs'),
        HOST_NODE_FS_PROMISES_GUARD.replace('./host-vfs-assets.js', './host-vfs-assets.mjs'),
        'utf8',
      );
      const guardMod = (await import(pathToFileURL(join(tmpDir, 'guard.mjs')).href)) as {
        readFile: (target: string, options: string) => Promise<unknown>;
      };
      await expect(guardMod.readFile('/bad.txt', 'utf8')).rejects.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Wave K2: parseJsonText rejects 5000-level nesting with ContractError instead of stack overflow', () => {
    const deepJson = `${'{"a":'.repeat(5_000)}1${'}'.repeat(5_000)}`;
    expect(() => parseJsonText(deepJson, 'app.json', 'app manifest')).toThrow(ContractError);
    expect(() => parseJsonText(deepJson, 'app.json', 'app manifest')).toThrow(
      /exceeds max JSON nesting depth/,
    );
  });

  test('Wave K2: verifySyntheticSessionToken rejects malformed UTF-8 payload', async () => {
    const { createHmac } = await import('node:crypto');
    const secret = 'k2-test-secret';
    const payloadB64 = Buffer.from([0xff, 0xfe, 0x80]).toString('base64url');
    const sigB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
    expect(verifySyntheticSessionToken(`${payloadB64}.${sigB64}`, secret)).toBeNull();
  });

  test('Wave K2: verifySyntheticSessionToken rejects validly signed duplicate-key and forbidden-key payloads', async () => {
    const { createHmac } = await import('node:crypto');
    const secret = 'k2-test-secret';
    const signed = (payload: string): string => {
      const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
      const sigB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
      return `${payloadB64}.${sigB64}`;
    };
    expect(verifySyntheticSessionToken(signed('{"id":"alice","id":"bob","scopes":[]}'), secret)).toBeNull();
    expect(verifySyntheticSessionToken(signed('{"id":"alice","scopes":[],"__proto__":{}}'), secret)).toBeNull();
    expect(verifySyntheticSessionToken(signed('{"id":"alice","scopes":["read"]}'), secret)).toMatchObject({
      id: 'alice',
      scopes: ['read'],
    });
  });

  test('Wave K3: parseTauriAppSwitchTarget rejects port 0 and oversized URLs fail-closed', () => {
    expect(() =>
      parseTauriAppSwitchTarget({ url: 'http://127.0.0.1:0', appProfile: 'alpha-app' }),
    ).toThrow(/url-port/);
    expect(() =>
      parseTauriAppSwitchTarget({ url: 'https://apps.example.com:0', appProfile: 'alpha-app' }),
    ).toThrow(/url-port/);
    expect(() =>
      parseTauriAppSwitchTarget({
        url: `https://apps.example.com/${'a'.repeat(2040)}`,
        appProfile: 'alpha-app',
      }),
    ).toThrow(/malformed-url/);
  });

  test('Wave K4: src/ and hosts/tauri/ have zero unsafe casts, zero non-fatal TextDecoder, and zero Number.isInteger', () => {
    const FORBIDDEN_UNSAFE_CAST_RE = /\bas\s+any\b|\bas\s+unknown\s+as\b|@ts-ignore/;
    const FORBIDDEN_NON_FATAL_DECODER_RE = /\bnew\s+TextDecoder\s*\((?![^)]*\bfatal\s*:\s*true\b)/;
    const FORBIDDEN_IS_INTEGER_RE = /\bNumber\.isInteger\s*\(/;

    const scanSource = (text: string): readonly string[] => {
      const hits: string[] = [];
      if (FORBIDDEN_UNSAFE_CAST_RE.test(text)) hits.push('unsafe-cast');
      if (FORBIDDEN_NON_FATAL_DECODER_RE.test(text)) hits.push('non-fatal-decoder');
      if (FORBIDDEN_IS_INTEGER_RE.test(text)) hits.push('unsafe-is-integer');
      return hits;
    };

    expect(scanSource('const x = y as any;')).toContain('unsafe-cast');
    expect(scanSource('const x = y as unknown as string;')).toContain('unsafe-cast');
    expect(scanSource('// @ts-ignore\nconst x = 1;')).toContain('unsafe-cast');
    expect(scanSource('const d = new TextDecoder();')).toContain('non-fatal-decoder');
    expect(scanSource('const ok = Number.isInteger(x);')).toContain('unsafe-is-integer');
    expect(scanSource("const d = new TextDecoder('utf-8', { fatal: true });")).toEqual([]);

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const violations: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name) || entry.name.includes('.test.')) continue;
        const hits = scanSource(readFileSync(full, 'utf8'));
        if (hits.length > 0) {
          violations.push(`${full}: ${hits.join(',')}`);
        }
      }
    };
    walk(join(repoRoot, 'src'));
    walk(join(repoRoot, 'hosts', 'tauri'));
    expect(violations).toEqual([]);
  });

  test('Wave K5: materializeWorkerdModuleGraph blocks locked module overrides and prototype-key names', () => {
    for (const locked of ['main.js', 'host.js', 'dsh-kernel-base.js']) {
      expect(() =>
        materializeWorkerdModuleGraph({
          hostSource: 'export default {};',
          extraModules: { [locked]: 'export default {};' },
        }),
      ).toThrow(/must not override locked/);
    }
    expect(() =>
      materializeWorkerdModuleGraph({
        hostSource: 'export default {};',
        extraModules: JSON.parse('{"__proto__":"bad"}') as Record<string, string>,
      }),
    ).toThrow(/forbidden module name/);
  });

  test('Wave K5: gateProductionAssemblyArtifacts refuses devProfile in production and allows dev', () => {
    const devPlan = {
      exportName: 'devPanel',
      artifactRole: 'client',
      devProfile: {
        runtimeMode: 'dev-only',
        devEntry: './dev.js',
        devFixtures: [],
      },
    };
    expect(() =>
      gateProductionAssemblyArtifacts({ environment: 'production', artifacts: [devPlan] }),
    ).toThrow(DevArtifactProductionLeakError);
    expect(
      gateProductionAssemblyArtifacts({ environment: 'dev', artifacts: [devPlan] }),
    ).toHaveLength(1);
  });

  test('Wave K7: strict numeric parsing rejects unsafe prerelease integers and malformed Content-Length headers', async () => {
    expect(() => parseExactSemverVersion('1.0.0-99999999999999999999')).toThrow(ContractError);
    expect(() => parseVersionRange('^1.0.0-2147483648')).toThrow(ContractError);
    expect(parseExactSemverVersion('1.0.0-2147483647')).toBe('1.0.0-2147483647');

    expect(portOfOrigin('http://127.0.0.1:8080')).toBe(8080);
    expect(portOfOrigin('http://127.0.0.1:0')).toBeNull();
    expect(portOfOrigin('http://127.0.0.1:65536')).toBeNull();

    const sendPost = (headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/host/greet',
            method: 'POST',
            headers,
          },
          (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              data += chunk;
            });
            res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on('error', rejectReq);
        if (body !== undefined) req.write(body);
        req.end();
      });

    const zeroLengthRes = await sendPost({ 'content-length': '0' });
    expect(zeroLengthRes.status).not.toBe(415);

    const nonZeroNoTypeRes = await sendPost({ 'content-length': '2' }, '{}');
    expect(nonZeroNoTypeRes.status).toBe(415);
  });

  test('Wave K8: parseTauriAppSwitchTarget rejects invalid schemes, port 0, dot segments, and percent-encoding', () => {
    const badUrls = [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'ftp://app.example.com',
      'http://127.0.0.1:0',
      'https://app.example.com:0',
      'https://app.example.com/a/../b',
      'https://app.example.com/a%2Fb',
      'https://app.example.com:443',
      'http://example.com',
    ];
    for (const url of badUrls) {
      expect(() => parseTauriAppSwitchTarget({ url, appProfile: 'demo' })).toThrow(ContractError);
    }
    expect(parseTauriAppSwitchTarget({ url: 'https://app.example.com/studio', appProfile: 'demo' })).toEqual({
      url: 'https://app.example.com/studio',
      appProfile: 'demo',
    });
  });

  test('Wave K8: createPluginIsolateDispatcher enforces timeout, abort signal, and sanitized exception envelope', async () => {
    const digest: `sha256:${string}` = `sha256:${'a'.repeat(64)}`;
    let abortedByTimeout = false;
    const makeDispatcher = (fetchFn: (req: Request) => Promise<Response>, timeoutMs?: number) =>
      createPluginIsolateDispatcher({
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        loader: {
          async get() {
            return {
              artifactDigest: digest,
              entrypoint: {
                getEntrypoint: () => ({ fetch: fetchFn }),
              },
            };
          },
        },
        async bindWorker() {
          return {
            compatibilityDate: '2025-01-01',
            compatibilityFlags: [],
            mainModule: 'index.js',
            modules: { 'index.js': { js: 'export default {}' } },
            env: {},
            limits: { cpuMs: 50, subRequests: 0 },
            globalOutbound: null,
          };
        },
      });

    const baseReq = {
      pluginId: 'demo-plugin',
      environment: 'production',
      handle: { key: 'aiapp-isolate:demo-key', artifactDigest: digest },
      service: 'greet',
      input: { name: 'world' },
      consent: {
        decision: 'granted',
        pluginId: 'demo-plugin',
        artifactDigest: digest,
        token: deriveIsolateConsentToken({ pluginId: 'demo-plugin', artifactDigest: digest }),
      },
      declaredCapabilities: ['appdata'],
      requestedCapabilities: ['appdata'],
      limits: { cpuMs: 50, subRequests: 0 },
    };

    const hungDispatcher = makeDispatcher(
      (req) =>
        new Promise<Response>(() => {
          req.signal.addEventListener('abort', () => {
            abortedByTimeout = true;
          });
        }),
      20,
    );
    await expect(hungDispatcher.dispatch(baseReq)).rejects.toThrow(/timed out after 20ms/);
    expect(abortedByTimeout).toBe(true);

    const ac = new AbortController();
    const cancelDispatcher = makeDispatcher(
      () => new Promise<Response>(() => {}),
    );
    const pending = cancelDispatcher.dispatch(baseReq, { signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toThrow(/isolate dispatch aborted/);

    const leakDispatcher = makeDispatcher(async () => {
      throw new Error('SECRET_SOURCE_SNIPPET_LEAK_12345 at /secret/plugin.js:99');
    });
    const err = await leakDispatcher.dispatch(baseReq).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const errMessage = err instanceof Error ? err.message : '';
    expect(errMessage).toBe('aiapp-core: isolate execution failed');
    expect(errMessage).not.toContain('SECRET_SOURCE_SNIPPET_LEAK_12345');
  });

  test('Wave K8: createLoaderGateway redacts raw worker load error details on thrown entrypoint', async () => {
    const gateway = await createLoaderGateway();
    try {
      const res = await gateway.dispatch({
        hostKey: 'k8-bad-worker',
        hostSource: 'throw new Error("SECRET_INTERNAL_STACK_MARKER"); export default { services: {} };',
        service: 'greet',
        input: {},
      });
      expect(res.status).toBe(500);
      expect(res.body).toContain('artifact import rejected');
      expect(res.body).not.toContain('SECRET_INTERNAL_STACK_MARKER');
    } finally {
      await gateway.dispose();
    }
  });

  test('Wave K9: PluginIsolateDispatcher handles concurrent revocation, cold-start timeout, and pre-aborted signal', async () => {
    const digest: `sha256:${string}` = `sha256:${'b'.repeat(64)}`;
    let loaderGets = 0;

    const dispatcher = createPluginIsolateDispatcher({
      timeoutMs: 25,
      loader: {
        async get(key) {
          loaderGets += 1;
          if (key === 'aiapp-isolate:hung-cold-start') {
            return await new Promise(() => {});
          }
          return {
            artifactDigest: digest,
            entrypoint: {
              getEntrypoint: () => ({
                fetch: async () => new Response('{"ok":true}', { status: 200 }),
              }),
            },
          };
        },
      },
      async bindWorker() {
        return {
          compatibilityDate: '2025-01-01',
          compatibilityFlags: [],
          mainModule: 'index.js',
          modules: { 'index.js': { js: 'export default {}' } },
          env: {},
          limits: { cpuMs: 50, subRequests: 0 },
          globalOutbound: null,
        };
      },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      dispatcher.dispatch(
        {
          pluginId: 'demo-plugin',
          environment: 'production',
          handle: { key: 'aiapp-isolate:ok-key', artifactDigest: digest },
          service: 'greet',
          input: {},
          consent: {
            decision: 'granted',
            pluginId: 'demo-plugin',
            artifactDigest: digest,
            token: deriveIsolateConsentToken({ pluginId: 'demo-plugin', artifactDigest: digest }),
          },
          declaredCapabilities: ['appdata'],
          requestedCapabilities: ['appdata'],
          limits: { cpuMs: 50, subRequests: 0 },
        },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow(/isolate dispatch aborted/);
    expect(loaderGets).toBe(0);

    const grantedConsent = {
      decision: 'granted',
      pluginId: 'demo-plugin',
      artifactDigest: digest,
      token: deriveIsolateConsentToken({ pluginId: 'demo-plugin', artifactDigest: digest }),
    };
    const revokedConsent = {
      ...grantedConsent,
      decision: 'revoked',
    };

    const [revokedRes, hungColdRes, okRes] = await Promise.allSettled([
      dispatcher.dispatch({
        pluginId: 'demo-plugin',
        environment: 'production',
        handle: { key: 'aiapp-isolate:ok-key', artifactDigest: digest },
        service: 'greet',
        input: {},
        consent: revokedConsent,
        declaredCapabilities: ['appdata'],
        requestedCapabilities: ['appdata'],
        limits: { cpuMs: 50, subRequests: 0 },
      }),
      dispatcher.dispatch({
        pluginId: 'demo-plugin',
        environment: 'production',
        handle: { key: 'aiapp-isolate:hung-cold-start', artifactDigest: digest },
        service: 'greet',
        input: {},
        consent: grantedConsent,
        declaredCapabilities: ['appdata'],
        requestedCapabilities: ['appdata'],
        limits: { cpuMs: 50, subRequests: 0 },
      }),
      dispatcher.dispatch({
        pluginId: 'demo-plugin',
        environment: 'production',
        handle: { key: 'aiapp-isolate:ok-key', artifactDigest: digest },
        service: 'greet',
        input: {},
        consent: grantedConsent,
        declaredCapabilities: ['appdata'],
        requestedCapabilities: ['appdata'],
        limits: { cpuMs: 50, subRequests: 0 },
      }),
    ]);

    expect(revokedRes.status).toBe('fulfilled');
    if (revokedRes.status === 'fulfilled') {
      expect(revokedRes.value.outcome).toBe('refuse');
    }
    expect(hungColdRes.status).toBe('rejected');
    if (hungColdRes.status === 'rejected') {
      expect(String(hungColdRes.reason)).toContain('timed out after 25ms');
    }
    expect(okRes.status).toBe('fulfilled');
    if (okRes.status === 'fulfilled') {
      expect(okRes.value.outcome).toBe('dispatched');
    }
  });

  test('Wave K9: server readJsonRequestBody rejects non-JSON Content-Type (415), oversized body (413), and recovers after truncated stream', async () => {
    const sendRaw = (headers: Record<string, string>, body: string) =>
      new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: '/host/greet', method: 'POST', headers },
          (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              data += chunk;
            });
            res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on('error', rejectReq);
        req.write(body);
        req.end();
      });

    const nonJsonRes = await sendRaw({ 'content-type': 'text/plain' }, '{"name":"k9"}');
    expect(nonJsonRes.status).toBe(415);
    expect(nonJsonRes.body).toContain('unsupported-media-type');

    const oversizedRes = await sendRaw(
      { 'content-type': 'application/json', 'content-length': String(10 * 1024 * 1024) },
      '{}',
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.body).toContain('payload_too_large');

    await new Promise<void>((resolveTruncated) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/host/greet',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '64' },
      });
      req.on('error', () => resolveTruncated());
      req.write('{"partial":');
      req.destroy();
      setTimeout(resolveTruncated, 30);
    });

    const healthyRes = await postJsonRaw(port, '/host/greet', '{"name":"k9-after-truncated"}');
    expect(healthyRes.status).toBe(200);
  });

  test('Wave K10: DevArtifactProductionLeakError exposes machine-readable code and sorted offendingExports', () => {
    const devPlan = (exportName: string) => ({
      exportName,
      artifactRole: 'client',
      devProfile: {
        runtimeMode: 'dev-only',
        devEntry: `./${exportName}.js`,
        devFixtures: [],
      },
    });
    let caught: unknown;
    try {
      gateProductionAssemblyArtifacts({
        environment: 'production',
        artifacts: [devPlan('zetaDev'), { exportName: 'prodPanel', artifactRole: 'client' }, devPlan('alphaDev')],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DevArtifactProductionLeakError);
    if (caught instanceof DevArtifactProductionLeakError) {
      expect(caught.code).toBe('dev-only-artifact-outside-dev');
      expect(caught.offendingExports).toEqual(['alphaDev', 'zetaDev']);
    }
  });

  test('Wave K10: resolveAndVerifyKernelIdentity rejects negative or fractional kernelByteSize fail-closed', async () => {
    const origFetch = globalThis.fetch;
    const kernelBody = 'export const kernel = 1;\n';
    const stubFetch = (byteSize: number): typeof fetch =>
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('bundle-manifest.json')) {
          return new Response(
            JSON.stringify({
              executionTarget: {
                kernelArtifactSha256: `sha256:${'0'.repeat(64)}`,
                kernelByteSize: byteSize,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(kernelBody, { status: 200 });
      };

    try {
      globalThis.fetch = stubFetch(-1);
      await expect(resolveAndVerifyKernelIdentity(true)).rejects.toThrow(/kernel_digest_mismatch/);

      globalThis.fetch = stubFetch(1.5);
      await expect(resolveAndVerifyKernelIdentity(true)).rejects.toThrow(/kernel_digest_mismatch/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('Wave K10: revokeRelease blocks subsequent activateRelease/rollbackRelease and CAS rejects stale generation', async () => {
    const k10Scenario = makeScenario({
      name: 'wave-k10-release-admin',
      fixturePath: exampleFullAppJson(),
      ports: [RUNTIME_PORT_BAND.min + 8],
    });
    await buildApp({
      appJsonPath: k10Scenario.appJsonPath,
      workDir: k10Scenario.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    runMigrations(k10Scenario.dbPath);
    prepareDshKernel({
      dbPath: k10Scenario.dbPath,
      workDir: k10Scenario.workDir,
      version: '0.2.2-rc.4',
    });
    const init = initHello({
      dbPath: k10Scenario.dbPath,
      workDir: k10Scenario.workDir,
      allowedOrigins: k10Scenario.origins,
    });
    const appJsonRaw: unknown = JSON.parse(readFileSync(k10Scenario.appJsonPath, 'utf8'));
    const appJson =
      typeof appJsonRaw === 'object' &&
      appJsonRaw !== null &&
      'id' in appJsonRaw &&
      typeof appJsonRaw.id === 'string' &&
      'environment' in appJsonRaw &&
      typeof appJsonRaw.environment === 'string'
        ? { id: appJsonRaw.id, environment: appJsonRaw.environment }
        : { id: 'hello-app', environment: 'dev' };
    const status = getReleaseStatus({
      dbPath: k10Scenario.dbPath,
      appId: appJson.id,
      environment: appJson.environment,
    });

    expect(() =>
      activateRelease({
        dbPath: k10Scenario.dbPath,
        workDir: k10Scenario.workDir,
        appId: appJson.id,
        environment: appJson.environment,
        targetReleaseId: init.releaseId,
        expectedReleaseGeneration: status.releaseGeneration + 99,
      }),
    ).toThrow(ReleaseGenerationConflict);

    const revoked = revokeRelease({
      dbPath: k10Scenario.dbPath,
      appId: appJson.id,
      environment: appJson.environment,
      releaseId: init.releaseId,
    });
    expect(revoked.revoked).toBe(true);

    expect(() =>
      activateRelease({
        dbPath: k10Scenario.dbPath,
        workDir: k10Scenario.workDir,
        appId: appJson.id,
        environment: appJson.environment,
        targetReleaseId: init.releaseId,
        expectedReleaseGeneration: status.releaseGeneration,
      }),
    ).toThrow(/revoked/);

    expect(() =>
      rollbackRelease({
        dbPath: k10Scenario.dbPath,
        appId: appJson.id,
        environment: appJson.environment,
        targetReleaseId: init.releaseId,
        expectedGeneration: status.releaseGeneration,
      }),
    ).toThrow(/revoked/);
  });

  test('Wave K11: src/build and recursive src/runtime boundary scans reject unregistered JSON and read violations', () => {
    type Rule = 'bare-json-parse' | 'unbounded-response-read';
    type Hit = { readonly rule: Rule; readonly line: number; readonly column: number };
    const scanners: readonly { readonly rule: Rule; readonly pattern: RegExp }[] = [
      { rule: 'bare-json-parse', pattern: /\bJSON\.parse\s*\(/g },
      { rule: 'unbounded-response-read', pattern: /\.(?:text|json)\(\s*\)/g },
    ];
    const scanText = (text: string): readonly Hit[] => {
      const hits: Hit[] = [];
      for (const scanner of scanners) {
        for (const match of text.matchAll(scanner.pattern)) {
          const position = match.index ?? 0;
          const lineStart = text.lastIndexOf('\n', position - 1) + 1;
          hits.push({
            rule: scanner.rule,
            line: text.slice(0, position).split('\n').length,
            column: position - lineStart + 1,
          });
        }
      }
      return hits;
    };
    const formatHits = (filePath: string, hits: readonly Hit[]): readonly string[] =>
      hits.map((hit) => `${filePath}:${String(hit.line)}:${String(hit.column)}:${hit.rule}`);

    const tmpFixtureDir = mkdtempSync(join(tmpdir(), 'aiapp-core-k11-scan-'));
    try {
      const badPath = join(tmpFixtureDir, 'bad-build.ts');
      writeFileSync(badPath, 'export async function bad(r: Response) { JSON.parse(await r.text()); }\n', 'utf8');
      expect(scanText(readFileSync(badPath, 'utf8')).map((hit) => hit.rule)).toEqual([
        'bare-json-parse',
        'unbounded-response-read',
      ]);
    } finally {
      rmSync(tmpFixtureDir, { recursive: true, force: true });
    }

    const buildDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/build');
    const violations: string[] = [];
    for (const entry of readdirSync(buildDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.includes('.test.')) continue;
      const full = join(buildDir, entry.name);
      const base = entry.name;
      if (base === 'repro-json.ts' || base === 'module-map.ts') continue;
      const hits = scanText(readFileSync(full, 'utf8'));
      if (hits.length > 0) {
        violations.push(...formatHits(`src/build/${entry.name}`, hits));
      }
    }
    expect(violations).toEqual([]);

    const runtimeDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/runtime');
    const runtimeViolations: string[] = [];
    const visitRuntime = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          visitRuntime(full);
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.includes('.test.')) {
          const relativePath = relative(runtimeDir, full).replaceAll('\\', '/');
          runtimeViolations.push(...formatHits(`src/runtime/${relativePath}`, scanText(readFileSync(full, 'utf8'))));
        }
      }
    };
    visitRuntime(runtimeDir);

    const registeredRuntimeDebt: string[] = [];
    expect(runtimeViolations.sort()).toEqual(registeredRuntimeDebt.sort());
  });

  test('Wave K12: host wrapper refuses unsafe JSON bodies and internal contexts at its fetch boundary', async () => {
    const mf = new Miniflare({
      modules: [
        { type: 'ESModule', path: 'main.js', contents: WRAPPER_SOURCE },
        {
          type: 'ESModule',
          path: 'host.js',
          contents: 'export default { services: { echo: async (input, ctx) => ({ input, ctx }) } };',
        },
      ],
      compatibilityDate: '2026-07-12',
      compatibilityFlags: ['nodejs_compat'],
      outboundService: () => {
        throw new Error('External network prohibited');
      },
    });
    try {
      const post = async (body: string, contextHeader?: string): Promise<Response> =>
        mf.dispatchFetch('https://host.invalid/echo', {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/json',
            ...(contextHeader !== undefined ? { 'x-aiapp-internal-context': contextHeader } : {}),
          },
          body,
        });

      const expectBadRequest = async (res: Response, expectedError: string): Promise<void> => {
        expect(res.status).toBe(400);
        expect(res.headers.get('x-aiapp-business-invoked')).toBe('0');
        await expect(res.json()).resolves.toEqual({ error: expectedError });
      };

      const ok = await post(JSON.stringify({ hello: 'world' }));
      expect(ok.status).toBe(200);
      expect(ok.headers.get('x-aiapp-business-invoked')).toBe('1');
      await expect(ok.json()).resolves.toEqual({ input: { hello: 'world' }, ctx: null });

      const withContext = await post('{}', JSON.stringify({ user: { id: 'u1' } }));
      expect(withContext.status).toBe(200);
      await expect(withContext.json()).resolves.toEqual({ input: {}, ctx: { user: { id: 'u1' } } });

      await expectBadRequest(await post('{not json'), 'invalid JSON body');
      await expectBadRequest(await post('{"pad":"' + 'x'.repeat(17 * 1024 * 1024) + '"}'), 'invalid JSON body');
      await expectBadRequest(await post('{"a":1,"a":2}'), 'invalid JSON body');
      await expectBadRequest(await post(deepJsonContainers(70)), 'invalid JSON body');

      await expectBadRequest(await post('{}', '{not json'), 'invalid internal context');
      await expectBadRequest(await post('{}', '{"a":1,"a":2}'), 'invalid internal context');
      await expectBadRequest(await post('{}', '{"constructor":1}'), 'invalid internal context');
      await expectBadRequest(await post('{}', '{"__proto__":{"x":1}}'), 'invalid internal context');
      await expectBadRequest(await post('{}', deepJsonContainers(70)), 'invalid internal context');
      await expectBadRequest(await post('{}', '[1,2]'), 'invalid internal context');
      await expectBadRequest(await post('{}', '"just a string"'), 'invalid internal context');
    } finally {
      await mf.dispose();
    }
  });
});

const DSH_KERNEL_BASE_FAKE = [
  'export async function openTrustedAppBaseContext() {',
  '  return {',
  '    ctx: { aiappHost: { services: { echo: async (input, ctx) => ({ input, ctx }) } }, fiber: { dispose: async () => {} } },',
  '    mount: { batch: async () => {} },',
  '  };',
  '}',
  'export function hostLoaderStatus() {',
  '  return { entries: [{ id: "app-host", active: true }] };',
  '}',
].join('\n');

const DSH_VALID_EXECUTED_GRAPH = JSON.stringify({
  schema: 'aiapp-kernel-module-graph-v1',
  target: 'workerd',
  mainModule: 'main.js',
  modules: [{ name: 'main.js', role: 'wrapper', sha256: `sha256:${'a'.repeat(64)}`, byteSize: 10 }],
  graphDigest: `sha256:${'b'.repeat(64)}`,
  adapterGraphDigest: `sha256:${'c'.repeat(64)}`,
  executedKernelDigest: `sha256:${'d'.repeat(64)}`,
  executedKernelByteSize: 100,
  hostModuleDigest: `sha256:${'e'.repeat(64)}`,
  hostModuleByteSize: 10,
});

test('Wave K13: dsh wrapper refuses unsafe JSON bodies and internal contexts at its fetch boundary', async () => {
  const mf = new Miniflare({
    modules: [
      { type: 'ESModule', path: 'main.js', contents: DSH_WRAPPER_SOURCE },
      { type: 'ESModule', path: 'dsh-kernel-base.js', contents: DSH_KERNEL_BASE_FAKE },
      { type: 'ESModule', path: 'host.js', contents: 'export default { name: "p", apply() {} };' },
    ],
    compatibilityDate: '2026-07-12',
    compatibilityFlags: ['nodejs_compat'],
    outboundService: () => {
      throw new Error('External network prohibited');
    },
  });
  try {
    const post = async (body: string, contextHeader?: string): Promise<Response> =>
      mf.dispatchFetch('https://host.invalid/echo', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-executed-module-graph': DSH_VALID_EXECUTED_GRAPH,
          ...(contextHeader !== undefined ? { 'x-aiapp-internal-context': contextHeader } : {}),
        },
        body,
      });

    const expectBadRequest = async (res: Response, expectedError: string): Promise<void> => {
      expect(res.status).toBe(400);
      expect(res.headers.get('x-aiapp-business-invoked')).toBe('0');
      await expect(res.json()).resolves.toEqual({ error: expectedError });
    };

    const ok = await post(JSON.stringify({ hello: 'dsh' }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-aiapp-business-invoked')).toBe('1');
    const okBody: unknown = parseSafeJson(await ok.text());
    expect(okBody).toEqual({
      input: { hello: 'dsh' },
      ctx: null,
      dshKernel: expect.objectContaining({ loaderActive: true }),
    });

    const withContext = await post('{}', JSON.stringify({ user: { id: 'u1' } }));
    expect(withContext.status).toBe(200);
    const ctxBody: unknown = parseSafeJson(await withContext.text());
    expect(ctxBody).toEqual({
      input: {},
      ctx: { user: { id: 'u1' } },
      dshKernel: expect.anything(),
    });

    await expectBadRequest(await post('{not json'), 'invalid JSON body');
    await expectBadRequest(await post('{"pad":"' + 'x'.repeat(17 * 1024 * 1024) + '"}'), 'invalid JSON body');
    await expectBadRequest(await post('{"a":1,"a":2}'), 'invalid JSON body');
    await expectBadRequest(await post(deepJsonContainers(70)), 'invalid JSON body');

    await expectBadRequest(await post('{}', '{not json'), 'invalid internal context');
    await expectBadRequest(await post('{}', '{"a":1,"a":2}'), 'invalid internal context');
    await expectBadRequest(await post('{}', '{"constructor":1}'), 'invalid internal context');
    await expectBadRequest(await post('{}', deepJsonContainers(70)), 'invalid internal context');
    await expectBadRequest(await post('{}', '[1,2]'), 'invalid internal context');
    await expectBadRequest(await post('{}', '"just a string"'), 'invalid internal context');
  } finally {
    await mf.dispose();
  }
});

test('Wave K14: dsh wrapper refuses unsafe and shape-mismatched dsh kernel pins', async () => {
  const mf = new Miniflare({
    modules: [
      { type: 'ESModule', path: 'main.js', contents: DSH_WRAPPER_SOURCE },
      { type: 'ESModule', path: 'dsh-kernel-base.js', contents: DSH_KERNEL_BASE_FAKE },
      { type: 'ESModule', path: 'host.js', contents: 'export default { name: "p", apply() {} };' },
    ],
    compatibilityDate: '2026-07-12',
    compatibilityFlags: ['nodejs_compat'],
    outboundService: () => {
      throw new Error('External network prohibited');
    },
  });
  try {
    const postWithPin = async (pinHeader?: string): Promise<Response> =>
      mf.dispatchFetch('https://host.invalid/echo', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-executed-module-graph': DSH_VALID_EXECUTED_GRAPH,
          ...(pinHeader !== undefined ? { 'x-aiapp-dsh-kernel-pin': pinHeader } : {}),
        },
        body: '{}',
      });

    const validPin = JSON.stringify({
      upstreamTag: 'up',
      version: '0.2.2-rc.4',
      commit: 'a'.repeat(40),
      pluginInterfaceVersion: 3,
    });
    const ok = await postWithPin(validPin);
    expect(ok.status).toBe(200);
    const okBody: unknown = parseSafeJson(await ok.text());
    expect(okBody).toEqual(
      expect.objectContaining({
        dshKernel: expect.objectContaining({ upstreamTag: 'up', pluginInterfaceVersion: 3 }),
      }),
    );

    const expectPinRefused = async (pinHeader: string): Promise<void> => {
      const res = await postWithPin(pinHeader);
      expect(res.status).toBe(400);
      expect(res.headers.get('x-aiapp-business-invoked')).toBe('0');
      await expect(res.json()).resolves.toEqual({ error: 'invalid dsh kernel pin' });
    };

    await expectPinRefused('{not json');
    await expectPinRefused('{"upstreamTag":"a","upstreamTag":"b"}');
    await expectPinRefused('{"__proto__":{"x":1}}');
    await expectPinRefused(
      JSON.stringify({ upstreamTag: 'up', version: '0.2.2-rc.4', commit: 'a'.repeat(40), pluginInterfaceVersion: '3' }),
    );
    await expectPinRefused(
      JSON.stringify({ upstreamTag: 'up', version: '0.2.2-rc.4', commit: 'a'.repeat(40), pluginInterfaceVersion: 1.5 }),
    );
    await expectPinRefused(JSON.stringify({ version: '0.2.2-rc.4' }));
    await expectPinRefused(JSON.stringify({ upstreamTag: ['up'] }));
    await expectPinRefused('['.repeat(70) + ']'.repeat(70));
  } finally {
    await mf.dispose();
  }
});

test('Wave K15: dsh wrapper refuses unsafe and shape-mismatched executed module graphs', async () => {
  const mf = new Miniflare({
    modules: [
      { type: 'ESModule', path: 'main.js', contents: DSH_WRAPPER_SOURCE },
      { type: 'ESModule', path: 'dsh-kernel-base.js', contents: DSH_KERNEL_BASE_FAKE },
      { type: 'ESModule', path: 'host.js', contents: 'export default { name: "p", apply() {} };' },
    ],
    compatibilityDate: '2026-07-12',
    compatibilityFlags: ['nodejs_compat'],
    outboundService: () => {
      throw new Error('External network prohibited');
    },
  });
  try {
    const postWithGraph = async (graphHeader: string): Promise<Response> =>
      mf.dispatchFetch('https://host.invalid/echo', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-executed-module-graph': graphHeader,
        },
        body: '{}',
      });

    const expectGraphRefused = async (graphHeader: string, expectedError: string): Promise<void> => {
      const res = await postWithGraph(graphHeader);
      expect(res.status).toBe(500);
      expect(res.headers.get('x-aiapp-business-invoked')).toBe('0');
      await expect(res.json()).resolves.toEqual({ error: expectedError });
    };

    const ok = await postWithGraph(DSH_VALID_EXECUTED_GRAPH);
    expect(ok.status).toBe(200);

    const digest = `"executedKernelDigest":"sha256:${'d'.repeat(64)}"`;
    await expectGraphRefused(
      `{"schema":"aiapp-kernel-module-graph-v1","target":"workerd","mainModule":"main.js","modules":[{"name":"main.js","role":"wrapper","sha256":"sha256:${'a'.repeat(64)}","byteSize":10}],"graphDigest":"sha256:${'b'.repeat(64)}","adapterGraphDigest":"sha256:${'c'.repeat(64)}","executedKernelByteSize":100,${digest},${digest}}`,
      'invalid executed module graph header',
    );
    await expectGraphRefused(
      `{"executedKernelDigest":1,"modules":[],"graphDigest":"g","adapterGraphDigest":"a","executedKernelByteSize":1}`,
      'missing gateway-verified executed module graph',
    );
    await expectGraphRefused(
      `{"executedKernelDigest":"sha256:${'d'.repeat(64)}","modules":{"name":"main.js"},"graphDigest":"g","adapterGraphDigest":"a","executedKernelByteSize":1}`,
      'missing gateway-verified executed module graph',
    );
    await expectGraphRefused(
      `{"executedKernelDigest":"sha256:${'d'.repeat(64)}","modules":[{"name":"main.js","role":"wrapper","sha256":"sha256:${'a'.repeat(64)}"}],"graphDigest":"g","adapterGraphDigest":"a","executedKernelByteSize":1}`,
      'missing gateway-verified executed module graph',
    );
    await expectGraphRefused(
      `{"executedKernelDigest":"sha256:${'d'.repeat(64)}","modules":[{"name":"main.js","role":"wrapper","sha256":"sha256:${'a'.repeat(64)}","byteSize":10}],"graphDigest":7,"adapterGraphDigest":"a","executedKernelByteSize":1}`,
      'missing gateway-verified executed module graph',
    );
    await expectGraphRefused(
      '{"constructor":1,"executedKernelDigest":"sha256:' + 'd'.repeat(64) + '","modules":[],"graphDigest":"g","adapterGraphDigest":"a","executedKernelByteSize":1}',
      'invalid executed module graph header',
    );
    await expectGraphRefused('['.repeat(70) + ']'.repeat(70), 'invalid executed module graph header');
  } finally {
    await mf.dispose();
  }
});

test('Wave K16: the injected worker JSON readers pin budget equality and stream cancellation', async () => {
  const helpers = WRAPPER_SOURCE.slice(0, WRAPPER_SOURCE.indexOf('export default'));
  const helpersModule: {
    readJsonBodyBounded: (stream: ReadableStream, maxBytes: number) => Promise<unknown>;
    readBodyBytesBounded: (stream: ReadableStream, maxBytes: number) => Promise<Uint8Array>;
    parseJsonBounded: (text: string) => unknown;
  } = await import(
    `data:text/javascript;base64,${Buffer.from(
      `${helpers}\nexport { readJsonBodyBounded, readBodyBytesBounded, parseJsonBounded };`,
      'utf8',
    ).toString('base64')}`
  );

  const budget = 64;
  const jsonOfLength = (length: number): string => {
    const body = '{"pad":"' + 'x'.repeat(length - 10) + '"}';
    expect(Buffer.byteLength(body, 'utf8')).toBe(length);
    return body;
  };
  const exactStream = (chunks: Uint8Array[]): { stream: ReadableStream<Uint8Array>; wasCancelled(): boolean } => {
    let cancelled = false;
    let next = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[next];
        next += 1;
        if (chunk === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, wasCancelled: () => cancelled };
  };
  const overStream = (chunk: Uint8Array[]): { stream: ReadableStream<Uint8Array>; wasCancelled(): boolean } => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const item of chunk) controller.enqueue(item);
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, wasCancelled: () => cancelled };
  };

  let dupCaught: unknown;
  try {
    helpersModule.parseJsonBounded('{"a":1,"a":2}');
  } catch (err) {
    dupCaught = err;
  }
  expect(dupCaught).toBeInstanceOf(Error);

  const exact = jsonOfLength(budget);
  const exactBody = exactStream([Buffer.from(exact, 'utf8')]);
  await expect(helpersModule.readJsonBodyBounded(exactBody.stream, budget)).resolves.toEqual({
    pad: 'x'.repeat(budget - 10),
  });
  expect(exactBody.wasCancelled()).toBe(false);

  const over = jsonOfLength(budget + 1);
  const overBody = overStream([Buffer.from(over, 'utf8')]);
  await expect(helpersModule.readJsonBodyBounded(overBody.stream, budget)).rejects.toThrow();
  expect(overBody.wasCancelled()).toBe(true);

  const exactBytes = exactStream([Buffer.from(exact, 'utf8')]);
  const read = await helpersModule.readBodyBytesBounded(exactBytes.stream, budget);
  expect(read.byteLength).toBe(budget);
  expect(exactBytes.wasCancelled()).toBe(false);

  const overBytes = overStream([Buffer.from(over, 'utf8')]);
  await expect(helpersModule.readBodyBytesBounded(overBytes.stream, budget)).rejects.toThrow();
  expect(overBytes.wasCancelled()).toBe(true);

  const ipcExact = exactStream([Buffer.from(exact, 'utf8')]);
  const ipcResponse = new Response(ipcExact.stream);
  const ipcBytes = await readResponseBodyBounded(ipcResponse, budget);
  expect(ipcBytes.byteLength).toBe(budget);
  expect(ipcExact.wasCancelled()).toBe(false);

  const ipcOver = overStream([Buffer.from(over, 'utf8')]);
  await expect(readResponseBodyBounded(new Response(ipcOver.stream), budget)).rejects.toThrow();
  expect(ipcOver.wasCancelled()).toBe(true);

  for (const badCl of ['10abc', '-1', '01', '9007199254740993', String(budget + 1)]) {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readResponseBodyBounded(
        new Response(stream, { status: 200, headers: { 'content-length': badCl } }),
        budget,
      ),
    ).rejects.toThrow();
    expect(cancelled).toBe(true);
  }
});

function deepJsonContainers(depth: number): string {
  return '['.repeat(depth) + ']'.repeat(depth);
}
