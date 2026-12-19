// Build-time module map assembly and target boundary definitions.
//
// Guarantees:
// - The final workerd module graph (module name -> exact UTF-8 bytes) is
//   determined at build time, never mutated at runtime by the loader.
// - `node:fs/promises` is NOT globally replaced; legitimate Worker VFS
//   operations (e.g. `/dev/null` or Worker-declared assets) use workerd's
//   native `nodejs_compat` VFS.
// - Device-exclusive capabilities (`aiapp:device/fs`) are explicitly layered:
//   on `workerd` they bind to a structured `unsupported` stub; on `device`
//   they remain external for the native host bridge.
// - Closed-source cloud host artifacts and workerd module maps are never
//   emitted into browser or device-target static outputs.
import { digestOf, digestOfJson } from '../contracts/index.js';
import type { Digest } from '../contracts/index.js';
// Shared module-graph sources: the build-time map and the runtime loader must
// materialize byte-identical shims, so the source constants live in one place.
import {
  createVfsAssetsModuleSource,
  HOST_NODE_FS_PROMISES_GUARD,
} from '../runtime/loader/module-graph.js';

export { createVfsAssetsModuleSource, HOST_NODE_FS_PROMISES_GUARD };

/** Build target: Cloudflare workerd isolate or native device host (e.g. Tauri). */
export type BuildTarget = 'workerd' | 'device';

/** Explicit filesystem capability layer. */
export type CapabilityLayer = 'worker-vfs' | 'device-fs';

/** Role of a module inside the final workerd module graph. */
export type WorkerdModuleRole =
  | 'entrypoint'
  | 'host'
  | 'kernel'
  | 'shim'
  | 'device-stub'
  | 'vfs-asset';

/** One finalized module in the workerd module graph. */
export interface WorkerdModuleEntry {
  /** Module specifier inside workerd (e.g. "main.js", "host.js", "dsh-kernel-base.js"). */
  name: string;
  /** Exact UTF-8 bytes executed by workerd. */
  bytes: Buffer;
  /** SHA-256 digest of `bytes` (`sha256:<hex>`). */
  digest: Digest;
  /** Byte length of `bytes`. */
  byteSize: number;
  /** Structural role in the workerd module graph. */
  role: WorkerdModuleRole;
}

/**
 * Deterministic, build-time workerd module map.
 * - Z4 (loader) loads `modules` / `byName` directly into workerd without
 *   rewriting bytes at runtime.
 * - Z1 (contracts) can verify or record `graphDigest` as the canonical
 *   module-graph identity.
 */
export interface WorkerdModuleMap {
  schemaVersion: 1;
  target: 'workerd';
  mainModule: 'main.js';
  /** Deterministically sorted by `name` (code-unit order). */
  modules: WorkerdModuleEntry[];
  /** Convenience lookup: module name -> exact UTF-8 Buffer. */
  byName: Record<string, Buffer>;
  /** Canonical SHA-256 digest over `{ schemaVersion, target, mainModule, modules: [{ name, digest, byteSize, role }] }`. */
  graphDigest: Digest;
}

/**
 * Device-target build manifest for A5 (native/Tauri consumer).
 * Explicitly excludes closed-source cloud host modules and workerd module maps.
 */
export interface DeviceTargetManifest {
  schemaVersion: 1;
  target: 'device';
  appId: string;
  /** True: closed-source cloud host bundles and workerd module maps are excluded from browser/device static output. */
  cloudHostExcluded: true;
  /** Browser-safe static artifact roles included in this device build. */
  browserArtifactRoles: string[];
  /** Local plugin host export rebuilt for the device target (if any; never a closed-source cloud host). */
  deviceHost?: {
    pluginId: string;
    pluginVersion: string;
    exportName: string;
    digest: Digest;
    byteSize: number;
    externalCapabilities: string[];
  };
}

export interface AssembleWorkerdModuleMapParams {
  /** Bundled host module bytes (`host.js`). */
  hostBytes: Buffer;
  /** Optional distilled DSH kernel base bytes (`dsh-kernel-base.js`). */
  dshKernelBytes?: Buffer;
  /** Include `./aiapp-device-fs.js` structured unsupported stub (default: auto-detected from host imports or DSH mode). */
  includeDeviceFsStub?: boolean;
  /** Optional Worker-declared VFS text/JS assets to include in the module map. */
  vfsAssets?: Record<string, Buffer>;
}

/** Shim re-exporting Cordis primitives from the bundled DSH kernel base. */
export const CORDIS_SHIM_SOURCE =
  "export { Context, Service, symbols } from './dsh-kernel-base.js';\n";

/**
 * Explicit workerd stub for device-exclusive filesystem capabilities (`aiapp:device/fs`).
 * Returns a structured `unsupported` payload (never forwards to a device, never
 * exposes unauthorized host files, and never globally replaces `node:fs/promises`).
 */
export const DEVICE_FS_UNSUPPORTED_STUB_SOURCE = `export const CAPABILITY = 'device-fs';
export const HOST_TARGET = 'workerd';

export function createUnsupportedResult(operation, detail) {
  return {
    ok: false,
    supported: false,
    status: 'unsupported',
    code: 'host_unsupported',
    error: 'host_unsupported',
    host: 'cloudflare-workers',
    target: 'workerd',
    capability: 'device-fs',
    operation,
    message: detail || ('device capability "aiapp:device/fs.' + operation + '" is unsupported on workerd'),
  };
}

export async function pickFile() {
  return createUnsupportedResult('pickFile');
}

export async function readSelectedFile(fileRef) {
  return createUnsupportedResult(
    'readSelectedFile',
    typeof fileRef === 'string' && fileRef.length > 0
      ? 'device fileRef "' + fileRef + '" is unsupported on workerd (device-only capability)'
      : undefined,
  );
}

export async function readFileRef(fileRef) {
  return readSelectedFile(fileRef);
}

export async function statFileRef(fileRef) {
  return createUnsupportedResult(
    'statFileRef',
    typeof fileRef === 'string' && fileRef.length > 0
      ? 'device fileRef "' + fileRef + '" is unsupported on workerd (device-only capability)'
      : undefined,
  );
}

export default {
  CAPABILITY,
  HOST_TARGET,
  createUnsupportedResult,
  pickFile,
  readSelectedFile,
  readFileRef,
  statFileRef,
};
`;

const WORKERD_LEGACY_WRAPPER_SOURCE = `export default {
  async fetch(req) {
    const url = new URL(req.url);
    let service;
    try {
      service = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));
    } catch {
      return Response.json({ error: 'malformed service path' }, { status: 400 });
    }
    const redactErr = (err) => {
      const raw = (err && err.message) || String(err);
      return raw
        .replace(/\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]')
        .replace(/\\b(?:sk-(?:ant-|proj-)?|ghp_|gho_|whsec_)[A-Za-z0-9_-]{6,}\\b/g, '[redacted]')
        .replace(/https?:\\/\\/[^\\s/@]+:[^\\s/@]+@/gi, '[redacted-url]@')
        .replace(/(?:\\/(?:h[o]me|Users|root|var|etc|tmp|opt|srv|private)\\/[^\\s:'")]+|[A-Za-z]:\\\\[^\\s:'")]+)/g, '[redacted-path]')
        .replace(/[\\u0000-\\u001f\\u007f\\u202a-\\u202e\\u2066-\\u2069]/g, ' ')
        .trim()
        .slice(0, 256);
    };
    let host;
    try {
      const mod = await import('./host.js');
      host = mod.default;
    } catch (err) {
      return Response.json(
        {
          error:
            'host bundle violates the HostModule contract: default export must expose a "services" record (artifact import failed: ' +
            redactErr(err) +
            ')',
        },
        { status: 500 },
      );
    }
    if (
      !host ||
      typeof host !== 'object' ||
      typeof host.services !== 'object' ||
      host.services === null ||
      Array.isArray(host.services)
    ) {
      return Response.json(
        { error: 'host bundle violates the HostModule contract: default export must expose a "services" record' },
        { status: 500 },
      );
    }
    const fn = Object.hasOwn(host.services, service) ? host.services[service] : undefined;
    if (typeof fn !== 'function') {
      return Response.json({ error: 'host service not found: ' + service }, { status: 404 });
    }
    let input;
    try {
      input = await req.json();
    } catch {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    const hasUnsafeJson = (root) => {
      const stack = [{ v: root, d: 0 }];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || !cur.v || typeof cur.v !== 'object') continue;
        if (cur.d > 64) return true;
        if (Array.isArray(cur.v)) {
          for (let i = 0; i < cur.v.length; i += 1) stack.push({ v: cur.v[i], d: cur.d + 1 });
          continue;
        }
        for (const k of Object.getOwnPropertyNames(cur.v)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
          if (Object.prototype.propertyIsEnumerable.call(cur.v, k)) {
            stack.push({ v: cur.v[k], d: cur.d + 1 });
          }
        }
      }
      return false;
    };
    if (input && typeof input === 'object' && hasUnsafeJson(input)) {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    const rawContext = req.headers.get('x-aiapp-internal-context');
    let trustedContext = null;
    if (rawContext) {
      try {
        trustedContext = JSON.parse(rawContext);
        if (trustedContext && typeof trustedContext === 'object' && hasUnsafeJson(trustedContext)) {
          return Response.json({ error: 'invalid internal context' }, { status: 400 });
        }
      } catch {
        return Response.json({ error: 'invalid internal context' }, { status: 400 });
      }
    }
    try {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
      const result = await fn(input, trustedContext);
      if (result === undefined) {
        return new Response('', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return Response.json(result);
    } catch (err) {
      return Response.json(
        { error: 'host service error: ' + redactErr(err) },
        { status: 500 },
      );
    } finally {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
    }
  },
};
`;

const WORKERD_DSH_WRAPPER_SOURCE = `import { openTrustedAppBaseContext, hostLoaderStatus } from './dsh-kernel-base.js';

export default {
  async fetch(req) {
    const url = new URL(req.url);
    let service;
    try {
      service = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));
    } catch {
      return Response.json({ error: 'malformed service path' }, { status: 400 });
    }
    let input;
    try {
      input = await req.json();
    } catch {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    const hasUnsafeJson = (root) => {
      const stack = [{ v: root, d: 0 }];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || !cur.v || typeof cur.v !== 'object') continue;
        if (cur.d > 64) return true;
        if (Array.isArray(cur.v)) {
          for (let i = 0; i < cur.v.length; i += 1) stack.push({ v: cur.v[i], d: cur.d + 1 });
          continue;
        }
        for (const k of Object.getOwnPropertyNames(cur.v)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
          if (Object.prototype.propertyIsEnumerable.call(cur.v, k)) {
            stack.push({ v: cur.v[k], d: cur.d + 1 });
          }
        }
      }
      return false;
    };
    if (input && typeof input === 'object' && hasUnsafeJson(input)) {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    const rawContext = req.headers.get('x-aiapp-internal-context');
    let trustedContext = null;
    if (rawContext) {
      try {
        trustedContext = JSON.parse(rawContext);
        if (trustedContext && typeof trustedContext === 'object' && hasUnsafeJson(trustedContext)) {
          return Response.json({ error: 'invalid internal context' }, { status: 400 });
        }
      } catch {
        return Response.json({ error: 'invalid internal context' }, { status: 400 });
      }
    }
    const rawPin = req.headers.get('x-aiapp-dsh-kernel-pin');
    let dshKernelPin = null;
    if (rawPin) {
      try {
        dshKernelPin = JSON.parse(rawPin);
        if (dshKernelPin && typeof dshKernelPin === 'object' && hasUnsafeJson(dshKernelPin)) {
          return Response.json({ error: 'invalid dsh kernel pin' }, { status: 400 });
        }
      } catch {
        return Response.json({ error: 'invalid dsh kernel pin' }, { status: 400 });
      }
    }

    const redactErr = (err) => {
      const raw = (err && err.message) || String(err);
      return raw
        .replace(/\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]')
        .replace(/\\b(?:sk-(?:ant-|proj-)?|ghp_|gho_|whsec_)[A-Za-z0-9_-]{6,}\\b/g, '[redacted]')
        .replace(/https?:\\/\\/[^\\s/@]+:[^\\s/@]+@/gi, '[redacted-url]@')
        .replace(/(?:\\/(?:h[o]me|Users|root|var|etc|tmp|opt|srv|private)\\/[^\\s:'")]+|[A-Za-z]:\\\\[^\\s:'")]+)/g, '[redacted-path]')
        .replace(/[\\u0000-\\u001f\\u007f\\u202a-\\u202e\\u2066-\\u2069]/g, ' ')
        .trim()
        .slice(0, 256);
    };

    let plugin;
    try {
      plugin = await import('./host.js');
    } catch (err) {
      return Response.json(
        { error: 'dsh plugin import failed: ' + redactErr(err) },
        { status: 500 },
      );
    }

    const { ctx, mount } = await openTrustedAppBaseContext();
    try {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
      await mount.batch([{ id: 'app-host', plugin }]);
      const loaderStatus = hostLoaderStatus(ctx);
      const loaderActive = Array.isArray(loaderStatus && loaderStatus.entries)
        ? loaderStatus.entries.some((entry) => entry && entry.id === 'app-host' && entry.active === true)
        : false;
      const dshKernel = dshKernelPin
        ? {
            upstreamTag: dshKernelPin.upstreamTag,
            version: dshKernelPin.version,
            commit: dshKernelPin.commit,
            pluginInterfaceVersion: dshKernelPin.pluginInterfaceVersion,
            runtimeArtifactSha256: dshKernelPin.runtimeArtifactSha256,
            loaderActive,
          }
        : { loaderActive };

      const aiappHost = ctx.aiappHost;
      if (aiappHost && typeof aiappHost.services === 'object' && aiappHost.services !== null) {
        const fn = Object.hasOwn(aiappHost.services, service) ? aiappHost.services[service] : undefined;
        if (typeof fn !== 'function') {
          return Response.json({ error: 'host service not found: ' + service }, { status: 404 });
        }
        try {
          const result = await fn(input, trustedContext);
          if (result && typeof result === 'object' && !Array.isArray(result)) {
            return Response.json({ ...result, dshKernel });
          }
          return Response.json({ result: result === undefined ? null : result, dshKernel });
        } catch (err) {
          if (err && err.code === 'host_unsupported') {
            return Response.json(
              {
                ok: false,
                supported: false,
                status: 'unsupported',
                code: 'host_unsupported',
                error: 'host_unsupported',
                host: err.host || 'cloudflare-workers',
                capability: err.capability || 'device-fs',
                message: redactErr(err),
                dshKernel,
              },
              { status: 501 },
            );
          }
          return Response.json(
            { error: 'host service error: ' + redactErr(err) },
            { status: 500 },
          );
        }
      }

      return Response.json(
        { error: 'dsh_plugin_service_not_registered: ' + service },
        { status: 404 },
      );
    } finally {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
      await ctx.fiber.dispose();
    }
  },
};
`;

/**
 * Normalize a distilled DSH kernel base for workerd at build time so the
 * loader never mutates kernel bytes at runtime.
 */
export function normalizeDshKernelForWorkerd(dshKernelBytes: Buffer): Buffer {
  const source = dshKernelBytes.toString('utf8');
  const normalized = source.replace(
    'createRequire(import.meta.url)',
    'createRequire(import.meta.url || "file:///dsh-kernel-base.js")',
  );
  return Buffer.from(normalized, 'utf8');
}

/**
 * Assemble the final, deterministic workerd module map at build time.
 * Every module's exact bytes and SHA-256 digest are fixed here, and
 * `graphDigest` commits to the entire module graph.
 */
export function assembleWorkerdModuleMap(params: AssembleWorkerdModuleMapParams): WorkerdModuleMap {
  const entries: WorkerdModuleEntry[] = [];
  const add = (name: string, bytes: Buffer, role: WorkerdModuleRole): void => {
    entries.push({
      name,
      bytes,
      digest: digestOf(bytes),
      byteSize: bytes.byteLength,
      role,
    });
  };

  const isDsh = params.dshKernelBytes !== undefined && params.dshKernelBytes.byteLength > 0;
  const hostText = params.hostBytes.toString('utf8');
  const hostReferencesDeviceFs = hostText.includes('./aiapp-device-fs.js');
  const includeDeviceFsStub = params.includeDeviceFsStub ?? (hostReferencesDeviceFs || isDsh);

  add('host.js', Buffer.from(params.hostBytes), 'host');
  add(
    'main.js',
    Buffer.from(isDsh ? WORKERD_DSH_WRAPPER_SOURCE : WORKERD_LEGACY_WRAPPER_SOURCE, 'utf8'),
    'entrypoint',
  );

  if (isDsh && params.dshKernelBytes !== undefined) {
    add('dsh-kernel-base.js', normalizeDshKernelForWorkerd(params.dshKernelBytes), 'kernel');
    add('cordis.js', Buffer.from(CORDIS_SHIM_SOURCE, 'utf8'), 'shim');
  }

  if (includeDeviceFsStub) {
    add('aiapp-device-fs.js', Buffer.from(DEVICE_FS_UNSUPPORTED_STUB_SOURCE, 'utf8'), 'device-stub');
  }

  // Capability-limited fs bridge: bundle.ts rewrites `node:fs/promises` imports
  // on the workerd target to `./host-node-fs-promises.js`, so the shim and its
  // read-only VFS asset registry belong to the deterministic module graph.
  const usesNodeFsBridge = hostText.includes('./host-node-fs-promises.js');
  if (usesNodeFsBridge) {
    add('host-node-fs-promises.js', Buffer.from(HOST_NODE_FS_PROMISES_GUARD, 'utf8'), 'shim');
  }

  if (usesNodeFsBridge || params.vfsAssets !== undefined) {
    add(
      'host-vfs-assets.js',
      Buffer.from(createVfsAssetsModuleSource(params.vfsAssets), 'utf8'),
      'vfs-asset',
    );
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const byName: Record<string, Buffer> = {};
  for (const entry of entries) {
    byName[entry.name] = entry.bytes;
  }

  const graphDigest = digestOfJson({
    schemaVersion: 1,
    target: 'workerd',
    mainModule: 'main.js',
    modules: entries.map((e) => ({
      name: e.name,
      digest: e.digest,
      byteSize: e.byteSize,
      role: e.role,
    })),
  });

  return {
    schemaVersion: 1,
    target: 'workerd',
    mainModule: 'main.js',
    modules: entries,
    byName,
    graphDigest,
  };
}
