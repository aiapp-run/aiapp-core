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
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import type { Digest, DshKernelPin } from '../src/contracts/types.js';
import { SUPPORTED_DSH_KERNELS } from '../src/control/kernel-admin.js';
import type { D1DatabaseLike } from '../src/runtime/d1-catalog.js';
import {
  handleHostedDispatchRequest,
  handleHostedServiceDispatchRequest,
  type HostedLoaderBinding,
  type HostedLoaderWorkerConfig,
} from '../src/runtime/hosted-dispatch.js';
import type { HostedEntryResolution, HostedManagedServiceResolution } from '../src/runtime/hosted-entry.js';
import { DUPLICATE_JSON_PARSER_SOURCE } from '../src/runtime/loader/duplicate-json-source.js';
import { putVerifiedR2Artifact, type R2BucketLike } from '../src/runtime/r2-artifacts.js';
import { mintWebSessionToken } from '../src/runtime/web-session-token.js';

const COMPATIBILITY_DATE = '2026-07-12';
const SESSION_SECRET = 'dsh-kernel-hosted-workerd-secret-0123456789';

const DSH_PLUGIN_HOST_JS = `
import { Context } from './cordis.js';

export const name = 'hosted-dsh-echo';
export function apply(ctx) {
  ctx.provide('aiappHost');
  ctx.aiappHost = {
    services: {
      echo(input, trustedContext) {
        return {
          ok: true,
          fromCordis: typeof Context === 'function',
          echo: input,
          sawContext: trustedContext,
        };
      },
    },
  };
}
`;

function isD1DatabaseLike(value: unknown): value is D1DatabaseLike {
  if (typeof value !== 'object' || value === null) return false;
  return (
    typeof Reflect.get(value, 'prepare') === 'function' &&
    typeof Reflect.get(value, 'batch') === 'function' &&
    typeof Reflect.get(value, 'exec') === 'function'
  );
}

function isR2BucketLike(value: unknown): value is R2BucketLike {
  if (typeof value !== 'object' || value === null) return false;
  return (
    typeof Reflect.get(value, 'get') === 'function' &&
    typeof Reflect.get(value, 'put') === 'function' &&
    typeof Reflect.get(value, 'head') === 'function'
  );
}

function requireD1Database(value: unknown): D1DatabaseLike {
  if (!isD1DatabaseLike(value)) throw new Error('Expected D1DatabaseLike');
  return value;
}

function requireR2Bucket(value: unknown): R2BucketLike {
  if (!isR2BucketLike(value)) throw new Error('Expected R2BucketLike');
  return value;
}

function sha256Digest(bytes: Uint8Array): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}` as Digest;
}

function loadDistilledCfKernel(version: '0.3.0-rc.5' | '0.4.0-alpha.2'): {
  bytes: Uint8Array;
  digest: Digest;
  pin: DshKernelPin;
} {
  const kernelMeta = SUPPORTED_DSH_KERNELS.find((k) => k.version === version);
  if (kernelMeta === undefined) {
    throw new Error(`Missing SUPPORTED_DSH_KERNELS entry for ${version}`);
  }
  const bytes = new Uint8Array(
    readFileSync(
      join(process.cwd(), 'vendor', 'dsh-kernel', version, 'targets', 'cloudflare-workers', 'dsh-kernel-base.js'),
    ),
  );
  const digest = sha256Digest(bytes);
  return {
    bytes,
    digest,
    pin: {
      upstreamTag: kernelMeta.upstreamTag,
      version: kernelMeta.version,
      commit: kernelMeta.commit,
      pluginInterfaceVersion: kernelMeta.pluginInterfaceVersion,
      runtimeArtifactSha256: digest,
      sdkSha256: kernelMeta.sdkSha256,
    },
  };
}

async function bundleHostedWorkerCf(outDir: string): Promise<{ workerPath: string; nodeSpecifiers: string[] }> {
  const result = await build({
    entryPoints: { worker: join(process.cwd(), 'src/runtime/hosted-worker-cf.ts') },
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

async function applyD1Sql(db: D1DatabaseLike, sql: string): Promise<void> {
  const statements = sql
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

async function seedDshRelease(
  db: D1DatabaseLike,
  bucket: R2BucketLike,
  opts: {
    appId: string;
    origin: string;
    hostModuleJs: string;
    kernel?: { bytes: Uint8Array; pin: DshKernelPin; uploadToR2?: boolean };
    serviceRefs?: Array<{
      alias: string;
      providerAppId: string;
      exportName: string;
      interfaceVersion: number;
      scopes?: readonly string[];
    }>;
  },
): Promise<{ releaseId: string; hostDigest: Digest }> {
  const encoder = new TextEncoder();
  const indexBytes = encoder.encode('<!doctype html><html><body>dsh-hosted</body></html>');
  const indexDigest = sha256Digest(indexBytes);
  const hostBytes = encoder.encode(opts.hostModuleJs);
  const hostDigest = sha256Digest(hostBytes);

  const artifacts: Array<{ role: string; digest: Digest; mediaType: string; byteSize: number }> = [
    { role: 'index-html', digest: indexDigest, mediaType: 'text/html', byteSize: indexBytes.byteLength },
    { role: 'host-module', digest: hostDigest, mediaType: 'text/javascript', byteSize: hostBytes.byteLength },
  ];
  await putVerifiedR2Artifact(bucket, indexDigest, indexBytes, { contentType: 'text/html' });
  await putVerifiedR2Artifact(bucket, hostDigest, hostBytes, { contentType: 'text/javascript' });

  if (opts.kernel !== undefined) {
    artifacts.push({
      role: 'dsh-kernel-base',
      digest: opts.kernel.pin.runtimeArtifactSha256,
      mediaType: 'text/javascript',
      byteSize: opts.kernel.bytes.byteLength,
    });
    if (opts.kernel.uploadToR2 !== false) {
      await putVerifiedR2Artifact(bucket, opts.kernel.pin.runtimeArtifactSha256, opts.kernel.bytes, {
        contentType: 'text/javascript',
      });
    }
  }

  const lock = parseCompositionLock(
    {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: { id: opts.appId, environment: 'local', domains: [opts.origin] },
      plugins: [],
      hostInterfaceVersion: 1,
      artifacts,
      ...(opts.kernel !== undefined ? { dshKernel: opts.kernel.pin } : {}),
      ...(opts.serviceRefs !== undefined ? { serviceRefs: opts.serviceRefs } : {}),
    },
    { admitPublishedHostedOrigins: true },
  );
  const lockJson = canonicalJson(lock);
  const releaseId = digestOfJson(lock);
  const now = '2026-12-27T00:00:00.000Z';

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

  return { releaseId, hostDigest };
}

function makeHostDispatchBody(pluginId: string, hostDigest: Digest, input: unknown): string {
  return JSON.stringify({
    pluginId,
    environment: 'production',
    handle: { key: `aiapp-isolate:${pluginId}`, artifactDigest: hostDigest },
    consent: {
      pluginId,
      artifactDigest: hostDigest,
      decision: 'granted',
      token: deriveIsolateConsentToken({ pluginId, artifactDigest: hostDigest }),
    },
    declaredCapabilities: ['appdata'],
    requestedCapabilities: ['appdata'],
    limits: { cpuMs: 250, subRequests: 5 },
    service: 'echo',
    input,
  });
}

test('DUPLICATE_JSON_PARSER_SOURCE stays byte-identical to src/contracts/duplicate-json.mjs', () => {
  const expected = readFileSync(join(process.cwd(), 'src/contracts/duplicate-json.mjs'), 'utf8')
    .replaceAll('export class ', 'class ')
    .replaceAll('export function ', 'function ');
  expect(DUPLICATE_JSON_PARSER_SOURCE).toBe(expected);
});

test('hostedWorker executes concurrent 0.3.0-rc.5 and 0.4.0-alpha.2 DSH kernels in real workerd env.LOADER, supports atomic kernel_target_pointers switch, and rejects forged headers and tampered R2 bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-dsh-kernel-workerd-'));
  let mf: Miniflare | undefined;
  try {
    const bundle = await bundleHostedWorkerCf(join(root, 'bundle'));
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
      d1Databases: { CATALOG_DB: 'hosted-dsh-kernel-db' },
      r2Buckets: { ARTIFACTS_BUCKET: 'hosted-dsh-kernel-r2' },
      workerLoaders: { LOADER: {} },
      bindings: {
        AIAPP_SESSION_SECRET: SESSION_SECRET,
        HOSTED_ORIGIN_SCHEME: 'https',
      },
    });

    const db = requireD1Database(await mf.getD1Database('CATALOG_DB'));
    const bucket = requireR2Bucket(await mf.getR2Bucket('ARTIFACTS_BUCKET'));

    for (const file of ['0001_hosted_catalog.sql', '0002_managed_services_and_appdata.sql']) {
      await applyD1Sql(db, readFileSync(join(process.cwd(), 'db', 'd1', 'migrations', file), 'utf8'));
    }
    await applyD1Sql(
      db,
      readFileSync(join(process.cwd(), 'db', 'migrations', '0006_kernel_execution_targets.sql'), 'utf8'),
    );

    const kRc5 = loadDistilledCfKernel('0.3.0-rc.5');
    const kAlpha2 = loadDistilledCfKernel('0.4.0-alpha.2');
    expect(kRc5.digest).not.toBe(kAlpha2.digest);
    expect(kRc5.digest).not.toBe(kRc5.pin.sdkSha256);
    expect(kAlpha2.digest).not.toBe(kAlpha2.pin.sdkSha256);

    const rc5Release = await seedDshRelease(db, bucket, {
      appId: 'app-rc5',
      origin: 'https://rc5.aiapp.run',
      hostModuleJs: DSH_PLUGIN_HOST_JS,
      kernel: { bytes: kRc5.bytes, pin: kRc5.pin },
    });
    const alpha2Release = await seedDshRelease(db, bucket, {
      appId: 'app-alpha2',
      origin: 'https://alpha2.aiapp.run',
      hostModuleJs: DSH_PLUGIN_HOST_JS,
      kernel: { bytes: kAlpha2.bytes, pin: kAlpha2.pin },
    });
    await seedDshRelease(db, bucket, {
      appId: 'caller-app',
      origin: 'https://caller.aiapp.run',
      hostModuleJs: 'export default { fetch() { return new Response("caller"); } };\n',
      serviceRefs: [
        { alias: 'svc-rc5', providerAppId: 'app-rc5', exportName: 'echo', interfaceVersion: 1 },
        { alias: 'svc-alpha2', providerAppId: 'app-alpha2', exportName: 'echo', interfaceVersion: 1 },
      ],
    });

    const forgedHeaders = {
      'content-type': 'application/json',
      'x-aiapp-dsh-kernel-pin': JSON.stringify({
        upstreamTag: 'dsh-v9.9.9-forged',
        version: '9.9.9-forged',
        commit: 'f'.repeat(40),
        pluginInterfaceVersion: 1,
      }),
      'x-aiapp-executed-module-graph': JSON.stringify({
        executedKernelDigest: `sha256:${'f'.repeat(64)}`,
        executedKernelByteSize: 1,
        graphDigest: `sha256:${'f'.repeat(64)}`,
        adapterGraphDigest: `sha256:${'f'.repeat(64)}`,
        modules: [],
      }),
    };

    // 1. Concurrent POST /host across 0.3.0-rc.5 and 0.4.0-alpha.2 isolates
    const [resRc5, resAlpha2] = await Promise.all([
      sendWorkerdRequest(mf, 'rc5.aiapp.run', '/host', {
        method: 'POST',
        headers: forgedHeaders,
        body: makeHostDispatchBody('app-rc5-host', rc5Release.hostDigest, { who: 'rc5' }),
      }),
      sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
        method: 'POST',
        headers: forgedHeaders,
        body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2' }),
      }),
    ]);

    expect(resRc5.status).toBe(200);
    expect(resAlpha2.status).toBe(200);
    const bodyRc5 = (await resRc5.json()) as {
      ok: boolean;
      fromCordis: boolean;
      echo: { who: string };
      dshKernel: {
        version: string;
        runtimeArtifactSha256: string;
        moduleGraphDigest: string;
        adapterGraphDigest: string;
        loaderActive: boolean;
      };
    };
    const bodyAlpha2 = (await resAlpha2.json()) as typeof bodyRc5;

    expect(bodyRc5.ok).toBe(true);
    expect(bodyRc5.fromCordis).toBe(true);
    expect(bodyRc5.echo).toEqual({ who: 'rc5' });
    expect(bodyRc5.dshKernel.version).toBe('0.3.0-rc.5');
    expect(bodyRc5.dshKernel.runtimeArtifactSha256).toBe(kRc5.digest);
    expect(bodyRc5.dshKernel.loaderActive).toBe(true);

    expect(bodyAlpha2.ok).toBe(true);
    expect(bodyAlpha2.fromCordis).toBe(true);
    expect(bodyAlpha2.echo).toEqual({ who: 'alpha2' });
    expect(bodyAlpha2.dshKernel.version).toBe('0.4.0-alpha.2');
    expect(bodyAlpha2.dshKernel.runtimeArtifactSha256).toBe(kAlpha2.digest);
    expect(bodyAlpha2.dshKernel.loaderActive).toBe(true);
    expect(bodyRc5.dshKernel.moduleGraphDigest).not.toBe(bodyAlpha2.dshKernel.moduleGraphDigest);

    // 2. Concurrent POST /service/:alias across both DSH kernel versions
    const sessionToken = await mintWebSessionToken(
      { id: 'user-dual-kernel', scopes: [], exp: Math.floor(Date.now() / 1000) + 300 },
      SESSION_SECRET,
    );
    const serviceHeaders = {
      ...forgedHeaders,
      'x-aiapp-session': sessionToken,
    };
    const [svcRc5Res, svcAlpha2Res] = await Promise.all([
      sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/svc-rc5', {
        method: 'POST',
        headers: serviceHeaders,
        body: JSON.stringify({ call: 'svc-rc5' }),
      }),
      sendWorkerdRequest(mf, 'caller.aiapp.run', '/service/svc-alpha2', {
        method: 'POST',
        headers: serviceHeaders,
        body: JSON.stringify({ call: 'svc-alpha2' }),
      }),
    ]);
    expect(svcRc5Res.status).toBe(200);
    expect(svcAlpha2Res.status).toBe(200);
    const svcRc5Body = (await svcRc5Res.json()) as typeof bodyRc5 & { sawContext: { userId: string } };
    const svcAlpha2Body = (await svcAlpha2Res.json()) as typeof bodyRc5 & { sawContext: { userId: string } };
    expect(svcRc5Body.dshKernel.version).toBe('0.3.0-rc.5');
    expect(svcRc5Body.dshKernel.runtimeArtifactSha256).toBe(kRc5.digest);
    expect(svcRc5Body.sawContext.userId).toBe('user-dual-kernel');
    expect(svcAlpha2Body.dshKernel.version).toBe('0.4.0-alpha.2');
    expect(svcAlpha2Body.dshKernel.runtimeArtifactSha256).toBe(kAlpha2.digest);
    expect(svcAlpha2Body.sawContext.userId).toBe('user-dual-kernel');

    // 3. Atomic kernel_target_pointers switch for 0.4.0-alpha.2 -> new target isolate
    const v2KernelText = `${new TextDecoder('utf-8', { fatal: true }).decode(kAlpha2.bytes)}\n/* pointer-v2 */\n`;
    const v2KernelBytes = new TextEncoder().encode(v2KernelText);
    const v2KernelDigest = sha256Digest(v2KernelBytes);
    expect(v2KernelDigest).not.toBe(kAlpha2.digest);
    await putVerifiedR2Artifact(bucket, v2KernelDigest, v2KernelBytes, { contentType: 'text/javascript' });

    const targetV2Id = `sha256:${'2'.repeat(64)}`;
    await db
      .prepare(
        `INSERT INTO kernel_execution_targets(
           id, kernel_version, upstream_tag, commit_sha, plugin_interface_version,
           base_artifact_sha256, sdk_sha256, target_host, transform_id, params_json,
           module_graph_digest, execution_sha256, total_byte_size, manifest_sha256, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'cloudflare-workers', 'pointer-v2', '{}', ?, ?, ?, ?, 'verified', ?)`,
      )
      .bind(
        targetV2Id,
        kAlpha2.pin.version,
        kAlpha2.pin.upstreamTag,
        kAlpha2.pin.commit,
        kAlpha2.pin.pluginInterfaceVersion,
        kAlpha2.digest,
        kAlpha2.pin.sdkSha256!,
        `sha256:${'3'.repeat(64)}`,
        v2KernelDigest,
        v2KernelBytes.byteLength,
        `sha256:${'4'.repeat(64)}`,
        '2026-12-27T00:00:00.000Z',
      )
      .run();
    await db
      .prepare(
        `INSERT OR REPLACE INTO kernel_target_pointers(kernel_version, target_host, active_target_id, generation, updated_at)
         VALUES (?, 'cloudflare-workers', ?, 2, ?)`,
      )
      .bind(kAlpha2.pin.version, targetV2Id, '2026-12-27T00:00:00.000Z')
      .run();

    const switchedRes = await sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2-v2' }),
    });
    expect(switchedRes.status).toBe(200);
    const switchedBody = (await switchedRes.json()) as typeof bodyAlpha2;
    expect(switchedBody.dshKernel.runtimeArtifactSha256).toBe(v2KernelDigest);
    expect(switchedBody.dshKernel.moduleGraphDigest).not.toBe(bodyAlpha2.dshKernel.moduleGraphDigest);

    // 4. Unverified pointer target fails closed with 503
    await db.prepare(`UPDATE kernel_execution_targets SET status = 'revoked' WHERE id = ?`).bind(targetV2Id).run();
    const unverifiedRes = await sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2-revoked' }),
    });
    expect(unverifiedRes.status).toBe(503);

    // 4b. ABI/version mismatched pointer target fails closed with 503
    await db
      .prepare(`UPDATE kernel_execution_targets SET status = 'verified', plugin_interface_version = 99 WHERE id = ?`)
      .bind(targetV2Id)
      .run();
    const abiMismatchRes = await sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2-abi' }),
    });
    expect(abiMismatchRes.status).toBe(503);

    // 4c. Pointer execution_sha256 spoofing sdk_sha256 fails closed with 503
    await db
      .prepare(
        `UPDATE kernel_execution_targets SET plugin_interface_version = 1, execution_sha256 = sdk_sha256 WHERE id = ?`,
      )
      .bind(targetV2Id)
      .run();
    const pointerSpoofRes = await sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2-ptr-spoof' }),
    });
    expect(pointerSpoofRes.status).toBe(503);

    // 4d. Cross-host pointer (target_host != 'cloudflare-workers') fails closed with 503
    await db
      .prepare(`UPDATE kernel_execution_targets SET execution_sha256 = ?, target_host = 'tauri-desktop' WHERE id = ?`)
      .bind(v2KernelDigest, targetV2Id)
      .run();
    const wrongHostRes = await sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2-wrong-host' }),
    });
    expect(wrongHostRes.status).toBe(503);

    // Restore verified status + cloudflare-workers target_host + valid execution_sha256, then tamper R2 bytes -> fail closed 503
    await db
      .prepare(`UPDATE kernel_execution_targets SET target_host = 'cloudflare-workers', execution_sha256 = ? WHERE id = ?`)
      .bind(v2KernelDigest, targetV2Id)
      .run();
    const hexKey = v2KernelDigest.slice('sha256:'.length);
    await bucket.put(`artifacts/${hexKey}`, new TextEncoder().encode('/* tampered kernel */'));
    const tamperedRes = await sendWorkerdRequest(mf, 'alpha2.aiapp.run', '/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeHostDispatchBody('app-alpha2-host', alpha2Release.hostDigest, { who: 'alpha2-tampered' }),
    });
    expect(tamperedRes.status).toBe(503);
  } finally {
    await mf?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('hosted-dispatch rejects sdkSha256 spoofing, missing/tampered kernel bytes, and isolates cache keys per executedKernelDigest', async () => {
  const kRc5 = loadDistilledCfKernel('0.3.0-rc.5');
  const kAlpha2 = loadDistilledCfKernel('0.4.0-alpha.2');
  const hostBytes = new TextEncoder().encode(DSH_PLUGIN_HOST_JS);
  const hostDigest = sha256Digest(hostBytes);
  const releaseId = `sha256:${'a'.repeat(64)}`;

  const loaderKeys: string[] = [];
  const capturedModuleSets: Array<string[]> = [];
  const capturedHeaders: Array<Record<string, string>> = [];

  const recordingLoader: HostedLoaderBinding = {
    async get(key, factory) {
      const config: HostedLoaderWorkerConfig = await factory({});
      loaderKeys.push(key);
      capturedModuleSets.push(Object.keys(config.modules).sort());
      return {
        getEntrypoint: () => ({
          fetch: async (req: Request) => {
            const hdrs: Record<string, string> = {};
            req.headers.forEach((v, k) => {
              hdrs[k] = v;
            });
            capturedHeaders.push(hdrs);
            return Response.json({ ok: true });
          },
        }),
      };
    },
  };

  const makeEntryResolution = (pin: DshKernelPin): HostedEntryResolution => ({
    status: 'ok',
    appId: 'demo',
    environment: 'local',
    releaseId,
    canonicalOrigin: 'https://demo.aiapp.run',
    publicOrigins: ['https://demo.aiapp.run'],
    hostDepsRevoked: false,
    artifacts: [
      { role: 'host-module', digest: hostDigest, mediaType: 'text/javascript' },
      { role: 'dsh-kernel-base', digest: pin.runtimeArtifactSha256, mediaType: 'text/javascript' },
    ],
    dshKernel: pin,
  });

  // 1. sdkSha256 spoofing runtimeArtifactSha256 fails closed BEFORE loader.get
  const spoofedPin: DshKernelPin = {
    ...kRc5.pin,
    sdkSha256: kRc5.pin.runtimeArtifactSha256,
  };
  const spoofRes = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://demo.aiapp.run/host',
    bodyText: makeHostDispatchBody('demo-host', hostDigest, { test: 'spoof' }),
    catalog: { resolveEntry: () => makeEntryResolution(spoofedPin) },
    artifacts: {
      async loadArtifact(digest) {
        if (digest === hostDigest) return hostBytes;
        if (digest === kRc5.digest) return kRc5.bytes;
        return null;
      },
    },
    loader: recordingLoader,
  });
  expect(spoofRes.status).toBe(503);
  expect(loaderKeys).toHaveLength(0);

  // 2. Tampered kernel bytes returned by custom artifact face fail closed BEFORE loader.get
  const tamperedRes = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://demo.aiapp.run/host',
    bodyText: makeHostDispatchBody('demo-host', hostDigest, { test: 'tamper' }),
    catalog: { resolveEntry: () => makeEntryResolution(kRc5.pin) },
    artifacts: {
      async loadArtifact(digest) {
        if (digest === hostDigest) return hostBytes;
        if (digest === kRc5.digest) return new TextEncoder().encode('// tampered kernel');
        return null;
      },
    },
    loader: recordingLoader,
  });
  expect(tamperedRes.status).toBe(503);
  expect(loaderKeys).toHaveLength(0);

  // 3. Missing kernel artifact fails closed on BOTH /host and /service/:alias
  const missingHostRes = await handleHostedDispatchRequest({
    method: 'POST',
    url: 'https://demo.aiapp.run/host',
    bodyText: makeHostDispatchBody('demo-host', hostDigest, { test: 'missing' }),
    catalog: { resolveEntry: () => makeEntryResolution(kRc5.pin) },
    artifacts: {
      async loadArtifact(digest) {
        return digest === hostDigest ? hostBytes : null;
      },
    },
    loader: recordingLoader,
  });
  expect(missingHostRes.status).toBe(503);
  expect(loaderKeys).toHaveLength(0);

  const missingSvcRes = await handleHostedServiceDispatchRequest({
    method: 'POST',
    url: 'https://demo.aiapp.run/service/echo',
    alias: 'echo',
    bodyText: JSON.stringify({ hi: 1 }),
    verifiedUser: { id: 'u1', scopes: [] },
    catalog: {
      resolveEntry: () => ({
        status: 'ok',
        appId: 'caller',
        environment: 'local',
        releaseId,
        canonicalOrigin: 'https://demo.aiapp.run',
        publicOrigins: ['https://demo.aiapp.run'],
        hostDepsRevoked: false,
        artifacts: [],
        serviceRefs: [{ alias: 'echo', providerAppId: 'provider', exportName: 'echo', interfaceVersion: 1 }],
      }),
      resolveManagedService: (): HostedManagedServiceResolution => ({
        status: 'ok',
        providerAppId: 'provider',
        environment: 'local',
        releaseId,
        exportName: 'echo',
        interfaceVersion: 1,
        hostModuleDigest: hostDigest,
        devOnly: false,
        dshKernel: kRc5.pin,
      }),
    },
    artifacts: {
      async loadArtifact(digest) {
        return digest === hostDigest ? hostBytes : null;
      },
    },
    loader: recordingLoader,
  });
  expect(missingSvcRes.status).toBe(503);
  expect(loaderKeys).toHaveLength(0);

  // 4. Same releaseId + hostDigest with 0.3.0-rc.5 vs 0.4.0-alpha.2 produces distinct cache keys and stripped pin header
  for (const k of [kRc5, kAlpha2]) {
    const res = await handleHostedDispatchRequest({
      method: 'POST',
      url: 'https://demo.aiapp.run/host',
      bodyText: makeHostDispatchBody('demo-host', hostDigest, { ver: k.pin.version }),
      catalog: { resolveEntry: () => makeEntryResolution(k.pin) },
      artifacts: {
        async loadArtifact(digest) {
          if (digest === hostDigest) return hostBytes;
          if (digest === k.digest) return k.bytes;
          return null;
        },
      },
      loader: recordingLoader,
    });
    expect(res.status).toBe(200);
  }
  expect(loaderKeys).toHaveLength(2);
  expect(loaderKeys[0]).not.toBe(loaderKeys[1]);
  expect(capturedModuleSets[0]).toEqual(['cordis.js', 'dsh-kernel-base.js', 'host.js', 'main.js']);
  expect(capturedModuleSets[1]).toEqual(['cordis.js', 'dsh-kernel-base.js', 'host.js', 'main.js']);

  // Verify x-aiapp-dsh-kernel-pin strips digests and x-aiapp-executed-module-graph carries attested digests
  const pinHeader0 = JSON.parse(capturedHeaders[0]!['x-aiapp-dsh-kernel-pin']!) as Record<string, unknown>;
  expect(pinHeader0['version']).toBe('0.3.0-rc.5');
  expect('runtimeArtifactSha256' in pinHeader0).toBe(false);
  expect('sdkSha256' in pinHeader0).toBe(false);
  const graphHeader0 = JSON.parse(capturedHeaders[0]!['x-aiapp-executed-module-graph']!) as Record<string, unknown>;
  expect(graphHeader0['executedKernelDigest']).toBe(kRc5.digest);
  const graphHeader1 = JSON.parse(capturedHeaders[1]!['x-aiapp-executed-module-graph']!) as Record<string, unknown>;
  expect(graphHeader1['executedKernelDigest']).toBe(kAlpha2.digest);
});
