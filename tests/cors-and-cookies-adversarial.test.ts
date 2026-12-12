import { test, expect } from '@playwright/test';

import http from 'node:http';
import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntimeState, handleRequest, type HostExecutorLike, type RuntimeState } from '../src/runtime/server.js';
import type { EntryResolution } from '../src/runtime/catalog.js';
import { computeExecutorHostKey } from '../src/runtime/execute.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';
import { digestOf, parseCompositionLock } from '../src/contracts/index.js';
import { runMigrations } from '../src/control/index.js';
import { pickPort, releasePorts, testPortBand } from './helpers/pickPort.js';

const KERNEL = 'aiapp-core@0.1.0';
const SHELL_HTML = '<!doctype html><html><head><title>cors-cookies</title></head><body>ok</body></html>';
const HOST_JS = 'export default { services: { greet: () => ({ ok: true }) } };';

function makeEchoExecutor(calls: string[]): HostExecutorLike {
  let dispatches = 0;
  return {
    async dispatch(service: string) {
      dispatches += 1;
      calls.push(service);
      return { ok: true, service };
    },
    info() {
      return { loads: 1, dispatches };
    },
  };
}

function makeZeroDispatchGateway(): LoaderGateway {
  return {
    async dispatch() {
      throw new Error('LoaderGateway.dispatch should not be called');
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

async function postRaw(
  port: number,
  hostOrigin: string,
  path: string,
  headers: Record<string, string | string[]>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const host = new URL(hostOrigin).host;
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/json',
          'content-length': '2',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

test.describe('CORS / Sec-Fetch-Site / Set-Cookie adversarial checks', () => {
  let rootDir = '';
  let serverPort = 0;
  let server: http.Server | null = null;
  const sockets = new Set<net.Socket>();
  let entryOrigin = '';
  const dispatchCalls: string[] = [];

  test.beforeAll(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'aiapp-cors-cookies-'));
    const dbPath = join(rootDir, 'catalog.db');
    const workDir = join(rootDir, 'work');
    mkdirSync(workDir, { recursive: true });
    runMigrations(dbPath);

    serverPort = await pickPort(testPortBand({ min: 19910, max: 19919 }));
    entryOrigin = `http://127.0.0.1:${serverPort}`;

    const htmlDigest = digestOf(SHELL_HTML);
    const hostDigest = digestOf(HOST_JS);
    const lockRaw = {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: 'demo', environment: 'local', domains: [entryOrigin] },
      plugins: [{ id: 'demo-plugin', version: '1.0.0', source: { kind: 'local' }, selectedExports: ['shell', 'greet'] }],
      hostInterfaceVersion: 1,
      artifacts: [
        { role: 'index-html', digest: htmlDigest, mediaType: 'text/html', byteSize: Buffer.byteLength(SHELL_HTML) },
        { role: 'host-module', digest: hostDigest, mediaType: 'text/javascript', byteSize: Buffer.byteLength(HOST_JS) },
      ],
    };
    const resolution: EntryResolution = {
      status: 'ok',
      appId: 'demo',
      environment: 'local',
      releaseId: 'rel-1',
      lock: parseCompositionLock(lockRaw),
      canonicalOrigin: entryOrigin,
      publicOrigins: [entryOrigin],
      hostDepsRevoked: false,
    };

    const hostKey = computeExecutorHostKey({
      appId: 'demo',
      environment: 'local',
      kernel: KERNEL,
      hostArtifactDigest: hostDigest,
      hostInterfaceVersion: 1,
    });

    const state: RuntimeState = createRuntimeState({
      dbPath,
      workDir,
      kernel: KERNEL,
      gateway: makeZeroDispatchGateway(),
      ownsGateway: false,
      isLoopback: true,
      demoSessionUser: { id: 'demo-user', scopes: ['read'] },
      resolveEntry: () => resolution,
    });
    state.executors.set(hostKey, makeEchoExecutor(dispatchCalls));

    server = http.createServer((req, res) => {
      void handleRequest(state, req, res);
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => {
      server!.listen(serverPort, '127.0.0.1', () => resolve());
    });
  });

  test.afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    if (server !== null) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    releasePorts([serverPort]);
    if (rootDir.length > 0) rmSync(rootDir, { recursive: true, force: true });
  });

  test('refuses comma-joined or multi-header sec-fetch-site containing cross-site', async () => {
    const callsBefore = dispatchCalls.length;
    const commaJoined = await postRaw(serverPort, entryOrigin, '/host/greet', {
      origin: entryOrigin,
      'sec-fetch-site': 'same-origin, cross-site',
    });
    expect(commaJoined.status).toBe(403);
    expect(commaJoined.body).toContain('sec-fetch-site: cross-site');

    const multiHeader = await postRaw(serverPort, entryOrigin, '/_aiapp/demo-session', {
      origin: entryOrigin,
      'sec-fetch-site': ['same-origin', 'cross-site'],
    });
    expect(multiHeader.status).toBe(403);
    expect(multiHeader.body).toContain('sec-fetch-site: cross-site');
    expect(dispatchCalls.length).toBe(callsBefore);
  });

  test('fails closed when sec-fetch-site is empty and origin is omitted', async () => {
    const callsBefore = dispatchCalls.length;
    const res = await postRaw(serverPort, entryOrigin, '/host/greet', {
      'sec-fetch-site': '',
    });
    expect(res.status).toBe(403);
    expect(res.body).toContain('missing origin');
    expect(dispatchCalls.length).toBe(callsBefore);
  });

  test('demo-session Set-Cookie pins HttpOnly, SameSite=Lax, and adds Secure under https proxy', async () => {
    const httpRes = await postRaw(serverPort, entryOrigin, '/_aiapp/demo-session', {
      origin: entryOrigin,
    });
    expect(httpRes.status).toBe(200);
    const httpCookie = httpRes.headers['set-cookie']?.[0] ?? '';
    expect(httpCookie).toContain('aiapp_session=');
    expect(httpCookie).toContain('HttpOnly');
    expect(httpCookie).toContain('SameSite=Lax');
    expect(httpCookie).not.toContain('Secure');

    const httpsRes = await postRaw(serverPort, entryOrigin, '/_aiapp/demo-session', {
      origin: entryOrigin,
      'x-forwarded-proto': 'https',
    });
    expect(httpsRes.status).toBe(200);
    const httpsCookie = httpsRes.headers['set-cookie']?.[0] ?? '';
    expect(httpsCookie).toContain('aiapp_session=');
    expect(httpsCookie).toContain('HttpOnly');
    expect(httpsCookie).toContain('SameSite=Lax');
    expect(httpsCookie).toContain('Secure');
  });
});
