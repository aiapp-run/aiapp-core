import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { pickPort } from './helpers/pickPort.js';
import { canonicalJson, digestOfJson, parseCompositionLock } from '../src/contracts/index.js';
import type { D1DatabaseLike } from '../src/runtime/d1-catalog.js';
import { putVerifiedR2Artifact, type R2BucketLike } from '../src/runtime/r2-artifacts.js';
import { mintWebSessionToken } from '../src/runtime/web-session-token.js';

const COMPATIBILITY_DATE = '2026-07-12';
const SESSION_SECRET = 'workerd-e2e-hmac-secret-0123456789';

const PROVIDER_MODULE_JS = `
export default {
  async fetch(request, env) {
    const payload = await request.json();
    let appDataResult = null;
    if (env.APP_DATA && typeof env.APP_DATA.fetch === 'function') {
      if (payload.input && payload.input.op === 'write-and-read') {
        await env.APP_DATA.fetch('https://app-data.internal/kv/state', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ step: 1, by: env.APP_ID }),
        });
        const getRes = await env.APP_DATA.fetch('https://app-data.internal/kv/state');
        const listRes = await env.APP_DATA.fetch('https://app-data.internal/kv?prefix=st');
        let egressBlocked = false;
        try {
          await fetch('https://example.com/');
        } catch {
          egressBlocked = true;
        }
        appDataResult = {
          getStatus: getRes.status,
          getBody: await getRes.json(),
          listBody: await listRes.json(),
          egressBlocked,
        };
      } else if (payload.input && payload.input.op === 'read-state') {
        const getRes = await env.APP_DATA.fetch('https://app-data.internal/kv/state');
        appDataResult = {
          getStatus: getRes.status,
          getBody: await getRes.json(),
        };
      }
    }
    return Response.json({
      ok: true,
      echo: payload.input,
      context: payload.context,
      service: payload.service,
      envAppId: env.APP_ID ?? null,
      hasAppDataBinding: Boolean(env.APP_DATA && typeof env.APP_DATA.fetch === 'function'),
      appDataResult,
      hasCookieHeader: request.headers.has('cookie'),
      hasAuthHeader: request.headers.has('authorization'),
    });
  },
};
`;

async function bundleDefaultHostedWorker(outDir: string): Promise<{ workerPath: string; nodeSpecifiers: string[] }> {
  const repoRoot = process.cwd();
  const result = await build({
    entryPoints: { worker: join(repoRoot, 'src/runtime/hosted-worker-cf.ts') },
    bundle: true,
    entryNames: '[name]',
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
    target: 'es2022',
    outdir: outDir,
    write: true,
    metafile: true,
  });
  const nodeSpecifiers = new Set<string>();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imp of output.imports) {
      if (imp.path.startsWith('node:')) nodeSpecifiers.add(imp.path);
    }
  }
  return { workerPath: join(outDir, 'worker.js'), nodeSpecifiers: [...nodeSpecifiers] };
}

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

async function sendWorkerdRequest(
  mf: Miniflare,
  hostHeader: string,
  pathname: string,
  options: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string } = {},
): Promise<Response> {
  const bound = await mf.ready;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: Number(bound.port),
        path: pathname,
        method: options.method ?? 'POST',
        headers: { ...options.headers, host: hostHeader },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        incoming.on('end', () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(incoming.headers)) {
            if (typeof v === 'string') headers.set(k, v);
          }
          resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode ?? 500, headers }));
        });
        incoming.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function applyMigrations(db: D1DatabaseLike): Promise<void> {
  for (const file of ['0001_hosted_catalog.sql', '0002_managed_services_and_appdata.sql']) {
    const sql = readFileSync(join(process.cwd(), 'db', 'd1', 'migrations', file), 'utf8');
    const statements = sql
      .replace(/^\s*--.*$/gm, '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await db.prepare(stmt).run();
    }
  }
}

async function seedRelease(
  db: D1DatabaseLike,
  bucket: R2BucketLike,
  opts: {
    appId: string;
    origin: string;
    hostModuleJs?: string;
    serviceRefs?: Array<{
      alias: string;
      providerAppId: string;
      exportName: string;
      interfaceVersion: number;
      scopes?: readonly string[];
    }>;
    devOnly?: boolean;
  },
): Promise<string> {
  const encoder = new TextEncoder();
  const indexBytes = encoder.encode('<!doctype html><html><body>ok</body></html>');
  const indexDigest = sha256Digest(indexBytes);
  const artifacts: Array<{ role: string; digest: string; mediaType: string; byteSize: number }> = [
    { role: 'index-html', digest: indexDigest, mediaType: 'text/html', byteSize: indexBytes.byteLength },
  ];
  await putVerifiedR2Artifact(bucket, indexDigest, indexBytes, { contentType: 'text/html' });

  if (opts.hostModuleJs !== undefined) {
    const hostBytes = encoder.encode(opts.hostModuleJs);
    const hostDigest = sha256Digest(hostBytes);
    artifacts.push({ role: 'host-module', digest: hostDigest, mediaType: 'text/javascript', byteSize: hostBytes.byteLength });
    await putVerifiedR2Artifact(bucket, hostDigest, hostBytes, { contentType: 'text/javascript' });
  }

  const lock = parseCompositionLock(
    {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: opts.appId, environment: 'local', domains: [opts.origin] },
      plugins: [],
      hostInterfaceVersion: 1,
      artifacts,
      ...(opts.serviceRefs !== undefined ? { serviceRefs: opts.serviceRefs } : {}),
    },
    { admitPublishedHostedOrigins: true },
  );
  const lockJson = canonicalJson(lock);
  const releaseId = digestOfJson(lock);
  const now = '2026-12-13T00:00:00.000Z';

  await db.prepare('INSERT OR IGNORE INTO apps(id, name, created_at) VALUES (?, ?, ?)').bind(opts.appId, opts.appId, now).run();
  await db
    .prepare(
      `INSERT OR REPLACE INTO entries(origin, app_id, environment, revoked, binding_generation, is_canonical, created_at)
       VALUES (?, ?, 'local', 0, 1, 1, ?)`,
    )
    .bind(opts.origin, opts.appId, now)
    .run();
  await db
    .prepare(
      `INSERT OR REPLACE INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, revoked, created_at)
       VALUES (?, ?, 'local', '0.1.0', ?, ?, 0, ?)`,
    )
    .bind(releaseId, opts.appId, releaseId, lockJson, now)
    .run();
  await db
    .prepare(
      `INSERT OR REPLACE INTO app_environments(app_id, environment, active_release_id, release_generation)
       VALUES (?, 'local', ?, 1)`,
    )
    .bind(opts.appId, releaseId)
    .run();
  if (opts.devOnly === true) {
    await db
      .prepare('INSERT OR REPLACE INTO release_runtime_metadata(release_id, dev_only, updated_at) VALUES (?, 1, ?)')
      .bind(releaseId, now)
      .run();
  }
  return releaseId;
}

test('default hostedWorker executes POST /service/<alias> in real workerd env.LOADER with HMAC auth, D1 dev_only, and revocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-service-workerd-'));
  let mf: Miniflare | undefined;
  try {
    const bundle = await bundleDefaultHostedWorker(join(root, 'bundle'));
    expect(bundle.nodeSpecifiers).toEqual([]);

    const port = await pickPort();
    mf = new Miniflare({
      modules: true,
      modulesRoot: dirname(bundle.workerPath),
      scriptPath: bundle.workerPath,
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: ['nodejs_compat', 'experimental'],
      host: '127.0.0.1',
      port,
      d1Databases: { CATALOG_DB: 'hosted-service-workerd-db' },
      r2Buckets: { ARTIFACTS_BUCKET: 'hosted-service-workerd-r2' },
      workerLoaders: { LOADER: {} },
      bindings: { AIAPP_SESSION_SECRET: SESSION_SECRET },
    });

    const db = (await mf.getD1Database('CATALOG_DB')) as unknown as D1DatabaseLike;
    const bindings = await mf.getBindings();
    const bucket = bindings['ARTIFACTS_BUCKET'] as unknown as R2BucketLike;
    await applyMigrations(db);

    const callerOrigin = 'https://caller.aiapp.run';
    const callerReleaseId = await seedRelease(db, bucket, {
      appId: 'caller-app',
      origin: callerOrigin,
      serviceRefs: [
        { alias: 'comfyui', providerAppId: 'provider-comfyui', exportName: 'l3', interfaceVersion: 1 },
        { alias: 'other', providerAppId: 'provider-other', exportName: 'l3', interfaceVersion: 1 },
        { alias: 'devtool', providerAppId: 'provider-devonly', exportName: 'dev', interfaceVersion: 1 },
        {
          alias: 'scoped',
          providerAppId: 'provider-comfyui',
          exportName: 'l3',
          interfaceVersion: 1,
          scopes: ['workflow:run', 'artifact:read'],
        },
      ],
    });
    const providerReleaseId = await seedRelease(db, bucket, {
      appId: 'provider-comfyui',
      origin: 'https://comfyui.aiapp.run',
      hostModuleJs: PROVIDER_MODULE_JS,
    });
    await seedRelease(db, bucket, {
      appId: 'provider-other',
      origin: 'https://other.aiapp.run',
      hostModuleJs: PROVIDER_MODULE_JS,
    });
    await seedRelease(db, bucket, {
      appId: 'provider-devonly',
      origin: 'https://devtool.aiapp.run',
      hostModuleJs: PROVIDER_MODULE_JS,
      devOnly: true,
    });

    const validToken = await mintWebSessionToken(
      { id: 'user-workerd-1', scopes: ['service'], exp: Math.floor(Date.now() / 1000) + 120 },
      SESSION_SECRET,
    );

    // 1. Valid HMAC token -> executes inside real workerd env.LOADER with live APP_DATA + globalOutbound: null
    const okRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/comfyui', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': validToken,
        cookie: 'domon_session=raw-secret',
        authorization: 'Bearer raw-secret',
      },
      body: JSON.stringify({ op: 'write-and-read' }),
    });
    expect(okRes.status, await okRes.clone().text()).toBe(200);
    expect(okRes.headers.get('x-aiapp-provider-release')).toBe(providerReleaseId);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      envAppId: string;
      hasAppDataBinding: boolean;
      appDataResult: {
        getStatus: number;
        getBody: { appId: string; key: string; value: { step: number; by: string } };
        listBody: { appId: string; keys: string[] };
        egressBlocked: boolean;
      };
      hasCookieHeader: boolean;
      hasAuthHeader: boolean;
      context: { userId: string; callerAppId: string; callerReleaseId: string; callId: string };
    };
    expect(okJson.ok).toBe(true);
    expect(okJson.envAppId).toBe('provider-comfyui');
    expect(okJson.hasAppDataBinding).toBe(true);
    expect(okJson.appDataResult.getStatus).toBe(200);
    expect(okJson.appDataResult.getBody).toEqual({
      appId: 'provider-comfyui',
      key: 'state',
      value: { step: 1, by: 'provider-comfyui' },
    });
    expect(okJson.appDataResult.listBody).toEqual({ appId: 'provider-comfyui', keys: ['state'] });
    expect(okJson.appDataResult.egressBlocked).toBe(true);
    expect(okJson.hasCookieHeader).toBe(false);
    expect(okJson.hasAuthHeader).toBe(false);
    expect(okJson.context.userId).toBe('user-workerd-1');
    expect(okJson.context.callerAppId).toBe('caller-app');
    expect(okJson.context.callerReleaseId).toBe(callerReleaseId);
    expect((okJson.context as { grantedScopes?: string[] }).grantedScopes).toEqual([]);
    expect(okRes.headers.get('x-aiapp-call-id')).toBe(okJson.context.callId);
    expect(okRes.headers.get('x-aiapp-provider-app')).toBe('provider-comfyui');

    // 1a. Scoped serviceRef + tenantId + excess session scope stripped to intersection
    const scopedToken = await mintWebSessionToken(
      {
        id: 'user-workerd-1',
        tenantId: 'org-acme',
        scopes: ['artifact:read', 'workflow:run', 'admin:secret'],
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      SESSION_SECRET,
    );
    const scopedRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/scoped', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': scopedToken,
      },
      body: JSON.stringify({ op: 'read-state' }),
    });
    expect(scopedRes.status).toBe(200);
    expect(scopedRes.headers.get('x-aiapp-provider-app')).toBe('provider-comfyui');
    expect(scopedRes.headers.get('x-aiapp-call-id')).toBeTruthy();
    const scopedJson = (await scopedRes.json()) as {
      context: {
        userId: string;
        tenantId?: string;
        grantedScopes: string[];
        callId: string;
      };
    };
    expect(scopedJson.context.tenantId).toBe('org-acme');
    expect(scopedJson.context.grantedScopes).toEqual(['artifact:read', 'workflow:run']);
    expect(scopedRes.headers.get('x-aiapp-call-id')).toBe(scopedJson.context.callId);

    // 1a-2. Missing required scope -> fail-closed 403 with attribution headers
    const insufficientToken = await mintWebSessionToken(
      {
        id: 'user-workerd-1',
        scopes: ['artifact:read'],
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      SESSION_SECRET,
    );
    const insufficientRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/scoped', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': insufficientToken,
      },
      body: JSON.stringify({ op: 'read-state' }),
    });
    expect(insufficientRes.status).toBe(403);
    expect(insufficientRes.headers.get('x-aiapp-call-id')).toBeTruthy();
    expect(insufficientRes.headers.get('x-aiapp-provider-app')).toBe('provider-comfyui');
    expect((await insufficientRes.json() as { code: string }).code).toBe('insufficient_scope');

    // 1a-3. Call depth limit -> 429 at depth 4, 400 on negative/non-numeric depth
    const depthLimitRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/scoped', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': scopedToken,
        'x-aiapp-call-depth': '4',
      },
      body: '{}',
    });
    expect(depthLimitRes.status).toBe(429);
    expect(depthLimitRes.headers.get('x-aiapp-call-id')).toBeTruthy();
    expect(depthLimitRes.headers.get('x-aiapp-provider-app')).toBe('provider-comfyui');
    expect((await depthLimitRes.json() as { code: string }).code).toBe('call_depth_exceeded');

    for (const badDepth of ['-1', 'abc']) {
      const badDepthRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/scoped', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-session': scopedToken,
          'x-aiapp-call-depth': badDepth,
        },
        body: '{}',
      });
      expect(badDepthRes.status).toBe(400);
    }

    // 1b. Second provider cannot read provider-comfyui's app_scoped_kv key
    const otherRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/other', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': validToken,
      },
      body: JSON.stringify({ op: 'read-state' }),
    });
    expect(otherRes.status).toBe(200);
    const otherJson = (await otherRes.json()) as {
      envAppId: string;
      appDataResult: { getStatus: number; getBody: { error: string } };
    };
    expect(otherJson.envAppId).toBe('provider-other');
    expect(otherJson.appDataResult.getStatus).toBe(404);
    expect(otherJson.appDataResult.getBody.error).toBe('not_found');

    // 1c. Cross-origin HTTP proxy: Host is core-proxy.aiapp.run, signed origin is https://caller.aiapp.run
    const crossOriginToken = await mintWebSessionToken(
      {
        id: 'user-workerd-1',
        scopes: ['service'],
        origin: 'https://caller.aiapp.run',
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      SESSION_SECRET,
    );
    const crossRes = await sendWorkerdRequest(mf, 'core-proxy.aiapp.run', '/service/comfyui', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': crossOriginToken,
      },
      body: JSON.stringify({ op: 'read-state' }),
    });
    expect(crossRes.status).toBe(200);
    const crossJson = (await crossRes.json()) as {
      context: { callerAppId: string };
      appDataResult: { getStatus: number };
    };
    expect(crossJson.context.callerAppId).toBe('caller-app');
    expect(crossJson.appDataResult.getStatus).toBe(200);

    // 1d. Loopback Host (e.g. 127.0.0.1:8788) with signed origin succeeds 200; without signed origin stays 404
    const loopbackOkRes = await sendWorkerdRequest(mf, '127.0.0.1:8788', '/service/comfyui', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': crossOriginToken,
      },
      body: JSON.stringify({ op: 'read-state' }),
    });
    expect(loopbackOkRes.status).toBe(200);

    const loopbackNoTokenRes = await sendWorkerdRequest(mf, '127.0.0.1:8788', '/service/comfyui', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(loopbackNoTokenRes.status).toBe(404);

    // 2. Missing / forged / expired token -> 401
    const noTokenRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/comfyui', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noTokenRes.status).toBe(401);

    const expiredToken = await mintWebSessionToken(
      { id: 'user-workerd-1', scopes: ['service'], exp: Math.floor(Date.now() / 1000) - 60 },
      SESSION_SECRET,
    );
    const expRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/comfyui', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aiapp-session': expiredToken },
      body: '{}',
    });
    expect(expRes.status).toBe(401);

    // 3. Spoofed x-aiapp-user -> 403
    const spoofRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/comfyui', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aiapp-session': validToken,
        'x-aiapp-user': 'attacker',
      },
      body: '{}',
    });
    expect(spoofRes.status).toBe(403);

    // 4. Real D1 dev_only=1 on non-dev environment -> 403 dev-only-artifact-outside-dev
    const devRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/devtool', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aiapp-session': validToken },
      body: '{}',
    });
    expect(devRes.status).toBe(403);
    expect((await devRes.json() as { code: string }).code).toBe('dev-only-artifact-outside-dev');

    // 5. Real D1 revoked_app_services -> immediate 410
    await db
      .prepare(
        `INSERT INTO revoked_app_services(app_id, environment, export_name, interface_version, revoked_at)
         VALUES ('provider-comfyui', 'local', 'l3', 1, '2026-12-13T04:00:00.000Z')`,
      )
      .run();
    const revRes = await sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/comfyui', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aiapp-session': validToken },
      body: '{}',
    });
    expect(revRes.status).toBe(410);
  } finally {
    await mf?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
