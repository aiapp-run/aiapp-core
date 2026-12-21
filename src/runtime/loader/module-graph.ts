import { readFileSync } from 'node:fs';

import { digestOf, digestOfJson } from '../../contracts/index.js';
import type { Digest } from '../../contracts/index.js';

/**
 * Role of a finalized module inside the workerd Dynamic Worker module graph.
 * Aligned 1:1 with Z1's `contracts/kernel-v1.json` (`layer3_finalModules.moduleRoles`).
 */
export type WorkerModuleRole =
  | 'kernel-base'
  | 'wrapper'
  | 'shim'
  | 'bridge'
  | 'plugin-host'
  | 'plugin-dep';

/**
 * Digest metadata for one finalized module passed to `env.LOADER.get`.
 * Carries Z1's `sha256` field plus `digest` alias for backward compatibility.
 */
export interface WorkerModuleSnapshot {
  /** Canonical POSIX relative module specifier inside workerd (e.g. `"main.js"`, `"host.js"`, `"dsh-kernel-base.js"`). */
  name: string;
  /** Structural role in `kernel-v1` (`kernel-base | wrapper | shim | bridge | plugin-host | plugin-dep`). */
  role: WorkerModuleRole;
  /** SHA-256 of the exact UTF-8 bytes passed to `env.LOADER.get` (`sha256:<64hex>`). */
  sha256: Digest;
  /** Alias equal to `sha256` for consumers reading `.digest`. */
  digest: Digest;
  /** Exact UTF-8 byte length passed to `env.LOADER.get`. */
  byteSize: number;
}

/** Deterministic digest summary over the complete final workerd module graph. */
export interface WorkerModuleGraphDigest {
  schema: 'aiapp-kernel-module-graph-v1';
  target: 'workerd';
  mainModule: 'main.js';
  /** Deterministically sorted by `name` (strict code-point / code-unit order). */
  modules: WorkerModuleSnapshot[];
  /**
   * Canonical SHA-256 matching Z1's `contracts/kernel-v1.json`:
   * `digestOfJson({ schema: "aiapp-kernel-module-graph-v1", modules: sorted.map(m => ({ name, role, sha256, byteSize })) })`.
   */
  graphDigest: Digest;
  /**
   * Canonical SHA-256 over all non-host, non-kernel semantic adapter/wrapper/shim/bridge/dep modules.
   * Commits cache keys to every runtime module that can affect execution semantics.
   */
  adapterGraphDigest: Digest;
  /** Exact SHA-256 of `dsh-kernel-base.js` handed to `env.LOADER.get`, or null in HostModule mode. */
  executedKernelDigest: Digest | null;
  /** Exact UTF-8 byte length of `dsh-kernel-base.js` handed to `env.LOADER.get`, or null in HostModule mode. */
  executedKernelByteSize: number | null;
  /** Exact SHA-256 of `host.js` handed to `env.LOADER.get`. */
  hostModuleDigest: Digest;
  /** Exact UTF-8 byte length of `host.js` handed to `env.LOADER.get`. */
  hostModuleByteSize: number;
}

/** Z1 kernel-v1 transform identifier for legacy unadapted workerd kernel normalization. */
export const WORKERD_IMPORT_META_URL_TRANSFORM_ID =
  'workerd-create-require-import-meta-url-fallback-v1';

/** Result of pre-load DSH kernel workerd materialization. */
export interface MaterializedKernelResult {
  /** Final UTF-8 source placed verbatim into `workerCode.modules['dsh-kernel-base.js']`. */
  source: string;
  /** SHA-256 of the input artifact bytes before materialization. */
  inputDigest: Digest;
  /** Byte size of the input artifact bytes before materialization. */
  inputByteSize: number;
  /** SHA-256 of the final `source` actually handed to `env.LOADER.get`. */
  executedDigest: Digest;
  /** Byte size of the final `source` actually handed to `env.LOADER.get`. */
  executedByteSize: number;
  /** True only when a legacy unadapted kernel input required pre-load workerd normalization. */
  transformedForWorkerd: boolean;
  /** Explicit kernel-v1 target transforms applied (`[]` when input was already workerd-ready). */
  targetTransforms: string[];
}

/** Complete finalized module map ready for verbatim handoff to `env.LOADER.get`. */
export interface MaterializedWorkerdGraph {
  mainModule: 'main.js';
  isDsh: boolean;
  /** Exact UTF-8 source per module specifier; never mutated by the gateway at dispatch time. */
  modules: Record<string, string>;
  /** Role per module specifier. */
  moduleRoles: Record<string, WorkerModuleRole>;
  /** Per-module and whole-graph deterministic digest manifest. */
  digest: WorkerModuleGraphDigest;
  /** Pre-load kernel materialization record (null in non-DSH HostModule mode). */
  kernelMaterialization: MaterializedKernelResult | null;
}

export interface MaterializeWorkerdGraphInput {
  hostSource: string;
  dshKernelSource?: string;
  /**
   * Optional pre-built final module map (e.g. Z3's `WorkerdModuleMap.byName`).
   * When supplied, modules are used verbatim with zero transformation.
   */
  preBuiltModules?: Record<string, string>;
  /** Optional explicit role map when `preBuiltModules` or `extraModules` are provided. */
  moduleRoles?: Record<string, WorkerModuleRole>;
  /** Optional additional semantic modules (e.g. VFS assets or custom adapters) included in the graph. */
  extraModules?: Record<string, string>;
  /**
   * When true (default), legacy unadapted DSH kernel inputs containing bare
   * `createRequire(import.meta.url)` are deterministically normalized ONCE
   * before module-graph hashing and dispatch; when false, such inputs are
   * rejected so only pre-distilled workerd targets are accepted.
   */
  allowKernelWorkerdCompat?: boolean;
}

/**
 * Generic HostModule (`default.services`) entrypoint wrapper.
 * Zero business special-casing; signals whether a registered handler actually ran
 * via `x-aiapp-business-invoked`.
 */
export const CONTRACT_VIOLATION_PREFIX = '{"error":"host bundle violates the HostModule contract:';

/**
 * The duplicate-aware JSON parser text of src/contracts/duplicate-json.mjs,
 * inlined verbatim (exports stripped) into every generated worker source so the
 * workerd face shares the exact Node-face parsing semantics without adding a
 * module to the workerd graph.
 */
const DUPLICATE_JSON_PARSER_SOURCE = readFileSync(
  new URL('../../contracts/duplicate-json.mjs', import.meta.url),
  'utf8',
)
  .replaceAll('export class ', 'class ')
  .replaceAll('export function ', 'function ');

/** Byte ceilings for generated-worker JSON reads (request bodies, gateway payloads, response bodies). */
export const WORKER_JSON_BODY_BYTE_BUDGET = 16 * 1024 * 1024;
export const WORKER_JSON_GATEWAY_PAYLOAD_BYTE_BUDGET = 64 * 1024 * 1024;

/**
 * Safe-parse + bounded-read helpers interpolated into every generated worker
 * source: duplicate keys, forbidden prototype keys, and nesting past 64 are
 * rejected before any value is consumed; every JSON read is byte-budgeted and
 * decoded with strict UTF-8.
 */
export const WORKER_SAFE_JSON_HELPERS = `
${DUPLICATE_JSON_PARSER_SOURCE}
const AIAPP_FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function assertJsonShapeBounded(value) {
  const pending = [{ v: value, d: 1 }];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item.v === null || typeof item.v !== 'object') continue;
    if (item.d > 64) throw new Error('unsafe JSON payload: too deep');
    if (Array.isArray(item.v)) {
      for (const element of item.v) pending.push({ v: element, d: item.d + 1 });
      continue;
    }
    for (const key of Object.getOwnPropertyNames(item.v)) {
      if (AIAPP_FORBIDDEN_JSON_KEYS.has(key)) throw new Error('unsafe JSON payload: forbidden key');
      pending.push({ v: Reflect.get(item.v, key), d: item.d + 1 });
    }
  }
}
function parseJsonBounded(text) {
  const value = parseJsonRejectingDuplicateKeys(text);
  assertJsonShapeBounded(value);
  return value;
}
async function readBodyBytesBounded(stream, maxBytes) {
  if (stream === null || stream === undefined) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      total += read.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('json body exceeds the byte budget');
      }
      chunks.push(read.value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
async function readJsonBodyBounded(stream, maxBytes) {
  if (stream === null || stream === undefined) return parseJsonBounded('');
  return parseJsonBounded(new TextDecoder('utf-8', { fatal: true }).decode(await readBodyBytesBounded(stream, maxBytes)));
}
`;

export const WRAPPER_SOURCE = `${WORKER_SAFE_JSON_HELPERS}export default {
  async fetch(req) {
    const url = new URL(req.url);
    let service;
    try {
      service = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));
    } catch {
      return Response.json(
        { error: 'malformed service path' },
        { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }
    let host;
    try {
      const mod = await import('./host.js');
      host = mod.default;
    } catch {
      return Response.json(
        {
          error:
            'host bundle violates the HostModule contract: default export must expose a "services" record (artifact import rejected)',
        },
        { status: 500, headers: { 'x-aiapp-business-invoked': '0' } },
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
        { status: 500, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }
    const fn = Object.hasOwn(host.services, service) ? host.services[service] : undefined;
    if (typeof fn !== 'function') {
      return Response.json(
        {
          error: 'host service not found: ' + service,
          code: 'host_service_not_found',
          service,
          businessHandlerInvoked: false,
        },
        { status: 404, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }
    let input;
    try {
      input = await readJsonBodyBounded(req.body, ${WORKER_JSON_BODY_BYTE_BUDGET});
    } catch {
      return Response.json(
        { error: 'invalid JSON body' },
        { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }
    const rawContext = req.headers.get('x-aiapp-internal-context');
    let trustedContext = null;
    if (rawContext) {
      try {
        trustedContext = parseJsonBounded(rawContext);
        if (trustedContext !== null && (typeof trustedContext !== 'object' || Array.isArray(trustedContext))) {
          throw new Error('internal context must be a JSON object or null');
        }
      } catch {
        return Response.json(
          { error: 'invalid internal context' },
          { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
        );
      }
    }
    try {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
      const result = await fn(input, trustedContext);
      if (result === undefined) {
        return new Response('', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-aiapp-business-invoked': '1',
          },
        });
      }
      return Response.json(result, {
        status: 200,
        headers: { 'x-aiapp-business-invoked': '1' },
      });
    } catch {
      return Response.json(
        { error: 'host service error' },
        { status: 500, headers: { 'x-aiapp-business-invoked': '1' } },
      );
    } finally {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
    }
  },
};
`;

/** Cordis re-export shim bound to the distilled DSH kernel base. */
export const CORDIS_SHIM_SOURCE =
  "export { Context, Service, symbols } from './dsh-kernel-base.js';\n";

/**
 * Explicit workerd stub for device-exclusive filesystem capabilities (`aiapp:device/fs`).
 * Aligned with Z3's `DEVICE_FS_UNSUPPORTED_STUB_SOURCE`.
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

/** Default empty VFS assets module when a host declares no bundled read-only assets. */
const EMPTY_VFS_ASSETS_MODULE_SOURCE =
  'export const VFS_ASSETS = Object.freeze({});\nexport default VFS_ASSETS;\n';

function normalizeDeclaredVfsAssetPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/');
  const prefixed = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const segments: string[] = [];
  for (const part of prefixed.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw new Error(`aiapp-core: vfs-asset path "${raw}" must not contain ".." traversal`);
    }
    segments.push(part);
  }
  if (segments.length === 0) {
    throw new Error(`aiapp-core: vfs-asset path "${raw}" must not be empty`);
  }
  const normalized = `/${segments.join('/')}`;
  if (normalized === '/dev/null' || normalized.startsWith('/dev/null/')) {
    throw new Error(`aiapp-core: vfs-asset path "${raw}" conflicts with reserved /dev/null`);
  }
  if (normalized === '/tmp' || normalized.startsWith('/tmp/')) {
    throw new Error(`aiapp-core: vfs-asset path "${raw}" conflicts with ephemeral /tmp`);
  }
  return normalized;
}

/**
 * Build the deterministic read-only VFS asset registry module (`host-vfs-assets.js`)
 * for a host's own declared bundled assets.
 */
export function createVfsAssetsModuleSource(vfsAssets?: Record<string, Buffer>): string {
  if (vfsAssets === undefined) {
    return EMPTY_VFS_ASSETS_MODULE_SOURCE;
  }
  const normalizedEntries: Array<[string, string]> = [];
  for (const [rawPath, bytes] of Object.entries(vfsAssets)) {
    const canonicalPath = normalizeDeclaredVfsAssetPath(rawPath);
    normalizedEntries.push([canonicalPath, Buffer.from(bytes).toString('base64')]);
  }
  if (normalizedEntries.length === 0) {
    return EMPTY_VFS_ASSETS_MODULE_SOURCE;
  }
  normalizedEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const obj = Object.fromEntries(normalizedEntries);
  return `export const VFS_ASSETS = Object.freeze(${JSON.stringify(obj)});\nexport default VFS_ASSETS;\n`;
}

/**
 * Capability-limited `node:fs/promises` bridge for workerd:
 * 1. `/dev/null`: forwards to workerd's native `node:fs/promises` VFS.
 * 2. Worker's own declared read-only bundled assets (`./host-vfs-assets.js`):
 *    exact bytes readable via `readFile` / `stat`; writes rejected with `EROFS`.
 * 3. Request-scoped ephemeral `/tmp`: writable and readable within the same
 *    request, cleared before and after every `fetch()` so the next independent
 *    request sees `ENOENT` (never stale data, never 501).
 * 4. Everything else (including `aiapp-file-ref://` device handles, `/etc/*`,
 *    `/bundle/*`, other plugins' files): throws `host_unsupported` (HTTP 501).
 */
export const HOST_NODE_FS_PROMISES_GUARD = `import { VFS_ASSETS } from './host-vfs-assets.js';

const MAX_TMP_FILES = 64;
const MAX_TMP_TOTAL_BYTES = 4 * 1024 * 1024;
let tmpFiles = new Map();
globalThis.__aiappResetRequestTmpVfs = () => {
  tmpFiles = new Map();
};

function unsupported(op, target) {
  const err = new Error('node:fs/promises.' + op + ' on "' + String(target) + '" is not supported on cloudflare-workers: device-only file capability');
  err.code = 'host_unsupported';
  err.host = 'cloudflare-workers';
  err.capability = 'device-file-read';
  throw err;
}

function enoent(op, target) {
  const err = new Error("ENOENT: no such file or directory, " + op + " '" + String(target) + "'");
  err.code = 'ENOENT';
  err.path = String(target);
  throw err;
}

function erofs(op, target) {
  const err = new Error("EROFS: read-only file system, " + op + " '" + String(target) + "'");
  err.code = 'EROFS';
  err.path = String(target);
  throw err;
}

function normalizePath(target) {
  if (typeof target !== 'string' || !target.startsWith('/')) {
    return null;
  }
  const parts = [];
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

function isDevNull(norm) {
  return norm === '/dev/null' || norm.startsWith('/dev/null/');
}

function isTmpFile(norm) {
  return norm.startsWith('/tmp/') && norm.length > 5;
}

function isUtf8Encoding(options) {
  const enc = typeof options === 'string' ? options : (options && typeof options === 'object' ? options.encoding : null);
  if (typeof enc !== 'string') return false;
  const lower = enc.toLowerCase();
  return lower === 'utf8' || lower === 'utf-8';
}

function decodeBase64(b64) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(b64, 'base64');
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toBytes(data) {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return new TextEncoder().encode(String(data));
}

function formatReadResult(bytes, options) {
  if (isUtf8Encoding(options)) {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes);
  }
  return new Uint8Array(bytes);
}

async function nativeFs() { return import('node:fs/' + 'promises'); }

export async function readFile(target, options) {
  const norm = normalizePath(target);
  if (norm === null) unsupported('readFile', target);
  if (isDevNull(norm)) {
    return (await nativeFs()).readFile(norm, options);
  }
  if (Object.hasOwn(VFS_ASSETS, norm)) {
    const bytes = decodeBase64(VFS_ASSETS[norm]);
    return formatReadResult(bytes, options);
  }
  if (isTmpFile(norm)) {
    const bytes = tmpFiles.get(norm);
    if (bytes === undefined) enoent('open', norm);
    return formatReadResult(bytes, options);
  }
  unsupported('readFile', target);
}

export async function writeFile(target, data) {
  const norm = normalizePath(target);
  if (norm === null) unsupported('writeFile', target);
  if (Object.hasOwn(VFS_ASSETS, norm)) {
    erofs('open', norm);
  }
  if (isTmpFile(norm)) {
    const nextBytes = toBytes(data);
    if (!tmpFiles.has(norm) && tmpFiles.size >= MAX_TMP_FILES) {
      const err = new Error('ENOSPC: no space left on /tmp');
      err.code = 'ENOSPC';
      throw err;
    }
    let totalBytes = nextBytes.byteLength;
    for (const [k, v] of tmpFiles.entries()) {
      if (k !== norm) totalBytes += v.byteLength;
    }
    if (totalBytes > MAX_TMP_TOTAL_BYTES) {
      const err = new Error('ENOSPC: /tmp byte budget exceeded');
      err.code = 'ENOSPC';
      throw err;
    }
    tmpFiles.set(norm, nextBytes);
    return;
  }
  unsupported('writeFile', target);
}

export async function unlink(target) {
  const norm = normalizePath(target);
  if (norm === null) unsupported('unlink', target);
  if (Object.hasOwn(VFS_ASSETS, norm)) {
    erofs('unlink', norm);
  }
  if (isTmpFile(norm)) {
    if (!tmpFiles.has(norm)) enoent('unlink', norm);
    tmpFiles.delete(norm);
    return;
  }
  unsupported('unlink', target);
}

export async function stat(target, options) {
  const norm = normalizePath(target);
  if (norm === null) unsupported('stat', target);
  if (isDevNull(norm)) {
    return (await nativeFs()).stat(norm, options);
  }
  if (Object.hasOwn(VFS_ASSETS, norm)) {
    const bytes = decodeBase64(VFS_ASSETS[norm]);
    return { isFile: () => true, isDirectory: () => false, size: bytes.byteLength };
  }
  if (norm === '/tmp') {
    return { isFile: () => false, isDirectory: () => true, size: 0 };
  }
  if (isTmpFile(norm)) {
    const bytes = tmpFiles.get(norm);
    if (bytes === undefined) enoent('stat', norm);
    return { isFile: () => true, isDirectory: () => false, size: bytes.byteLength };
  }
  unsupported('stat', target);
}

export async function readdir(target, options) {
  const norm = normalizePath(target);
  if (norm === null) unsupported('readdir', target);
  if (isDevNull(norm)) {
    return (await nativeFs()).readdir(norm, options);
  }
  if (norm === '/tmp') {
    const names = [];
    for (const key of tmpFiles.keys()) {
      const rest = key.slice('/tmp/'.length);
      if (rest.length > 0 && !rest.includes('/')) {
        names.push(rest);
      }
    }
    return names.sort();
  }
  unsupported('readdir', target);
}

export default { readFile, writeFile, unlink, stat, readdir };
`;

/**
 * Generic DSH minimal-kernel wrapper.
 * - Mounts the plugin via `openTrustedAppBaseContext()` + `mount.batch(...)`.
 * - Dispatches strictly by registered `ctx.aiappHost.services[service]` exports.
 * - ZERO plugin-specific or platform-capability business branches in the wrapper.
 * - ZERO fallback to legacy `default.services` or Node execution.
 * - Unknown operations always return HTTP 404 with `x-aiapp-business-invoked: '0'`
 *   and execute zero business handlers.
 * - Execution digests in `dshKernel` are populated strictly from the gateway's
 *   verified `x-aiapp-executed-module-graph` header (never echoed from `dshKernelPin`).
 */
export const DSH_WRAPPER_SOURCE = `${WORKER_SAFE_JSON_HELPERS}import { openTrustedAppBaseContext, hostLoaderStatus } from './dsh-kernel-base.js';

export default {
  async fetch(req) {
    const url = new URL(req.url);
    let service;
    try {
      service = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));
    } catch {
      return Response.json(
        { error: 'malformed service path' },
        { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }
    let input;
    try {
      input = await readJsonBodyBounded(req.body, ${WORKER_JSON_BODY_BYTE_BUDGET});
    } catch {
      return Response.json(
        { error: 'invalid JSON body' },
        { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }
    const rawContext = req.headers.get('x-aiapp-internal-context');
    let trustedContext = null;
    if (rawContext) {
      try {
        trustedContext = parseJsonBounded(rawContext);
        if (trustedContext !== null && (typeof trustedContext !== 'object' || Array.isArray(trustedContext))) {
          throw new Error('internal context must be a JSON object or null');
        }
      } catch {
        return Response.json(
          { error: 'invalid internal context' },
          { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
        );
      }
    }
    const rawPin = req.headers.get('x-aiapp-dsh-kernel-pin');
    let dshKernelPin = null;
    if (rawPin) {
      try {
        dshKernelPin = parseJsonBounded(rawPin);
        const pinShapeValid =
          dshKernelPin !== null &&
          typeof dshKernelPin === 'object' &&
          !Array.isArray(dshKernelPin) &&
          typeof dshKernelPin.upstreamTag === 'string' &&
          typeof dshKernelPin.version === 'string' &&
          typeof dshKernelPin.commit === 'string' &&
          typeof dshKernelPin.pluginInterfaceVersion === 'number' &&
          Number.isSafeInteger(dshKernelPin.pluginInterfaceVersion);
        if (!pinShapeValid) {
          throw new Error('dsh kernel pin shape mismatch');
        }
      } catch {
        return Response.json(
          { error: 'invalid dsh kernel pin' },
          { status: 400, headers: { 'x-aiapp-business-invoked': '0' } },
        );
      }
    }
    const rawExecutedGraph = req.headers.get('x-aiapp-executed-module-graph');
    let executedGraph = null;
    if (rawExecutedGraph) {
      try {
        executedGraph = parseJsonBounded(rawExecutedGraph);
      } catch {
        return Response.json(
          { error: 'invalid executed module graph header' },
          { status: 500, headers: { 'x-aiapp-business-invoked': '0' } },
        );
      }
    }
    const executedGraphShapeValid =
      executedGraph !== null &&
      typeof executedGraph === 'object' &&
      !Array.isArray(executedGraph) &&
      typeof executedGraph.executedKernelDigest === 'string' &&
      typeof executedGraph.executedKernelByteSize === 'number' &&
      Number.isSafeInteger(executedGraph.executedKernelByteSize) &&
      typeof executedGraph.graphDigest === 'string' &&
      typeof executedGraph.adapterGraphDigest === 'string' &&
      Array.isArray(executedGraph.modules) &&
      executedGraph.modules.every((m) => (
        m !== null &&
        typeof m === 'object' &&
        !Array.isArray(m) &&
        typeof m.name === 'string' &&
        typeof m.role === 'string' &&
        typeof m.sha256 === 'string' &&
        typeof m.byteSize === 'number' &&
        Number.isSafeInteger(m.byteSize)
      ));
    if (!executedGraphShapeValid) {
      return Response.json(
        { error: 'missing gateway-verified executed module graph' },
        { status: 500, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }

    let plugin;
    try {
      plugin = await import('./host.js');
    } catch {
      return Response.json(
        { error: 'dsh plugin import failed' },
        { status: 500, headers: { 'x-aiapp-business-invoked': '0' } },
      );
    }

    const { ctx, mount } = await openTrustedAppBaseContext();
    if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
      globalThis.__aiappResetRequestTmpVfs();
    }
    try {
      await mount.batch([{ id: 'app-host', plugin }]);
      const loaderStatus = hostLoaderStatus(ctx);
      const loaderActive = Array.isArray(loaderStatus && loaderStatus.entries)
        ? loaderStatus.entries.some((entry) => entry && entry.id === 'app-host' && entry.active === true)
        : false;

      const dshKernel = {
        ...(dshKernelPin
          ? {
              upstreamTag: dshKernelPin.upstreamTag,
              version: dshKernelPin.version,
              commit: dshKernelPin.commit,
              pluginInterfaceVersion: dshKernelPin.pluginInterfaceVersion,
            }
          : {}),
        runtimeArtifactSha256: executedGraph.executedKernelDigest,
        executedKernelSha256: executedGraph.executedKernelDigest,
        executedKernelByteSize: executedGraph.executedKernelByteSize,
        moduleGraphDigest: executedGraph.graphDigest,
        adapterGraphDigest: executedGraph.adapterGraphDigest,
        modules: executedGraph.modules,
        finalModules: executedGraph.modules.map((m) => ({
          name: m.name,
          role: m.role,
          sha256: m.sha256,
          byteSize: m.byteSize,
        })),
        targetTransforms: Array.isArray(executedGraph.targetTransforms)
          ? executedGraph.targetTransforms
          : [],
        transformedForWorkerd: Boolean(executedGraph.transformedForWorkerd),
        ...(executedGraph.transformedForWorkerd && executedGraph.sourceArtifactSha256
          ? { sourceArtifactSha256: executedGraph.sourceArtifactSha256 }
          : {}),
        loaderActive,
      };

      const aiappHost = ctx.aiappHost;
      const services =
        aiappHost &&
        typeof aiappHost.services === 'object' &&
        aiappHost.services !== null &&
        !Array.isArray(aiappHost.services)
          ? aiappHost.services
          : null;
      const fn = services && Object.hasOwn(services, service) ? services[service] : undefined;
      if (typeof fn !== 'function') {
        return Response.json(
          {
            error: 'host service not found: ' + service,
            code: 'host_service_not_found',
            service,
            businessHandlerInvoked: false,
            dshKernel,
          },
          { status: 404, headers: { 'x-aiapp-business-invoked': '0' } },
        );
      }

      try {
        const result = await fn(input, trustedContext);
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          return Response.json(
            { ...result, dshKernel },
            { status: 200, headers: { 'x-aiapp-business-invoked': '1' } },
          );
        }
        return Response.json(
          { result: result === undefined ? null : result, dshKernel },
          { status: 200, headers: { 'x-aiapp-business-invoked': '1' } },
        );
      } catch (err) {
        if (err && err.code === 'host_unsupported') {
          const rawMessage = (err && err.message) || String(err);
          const safeMessage = String(rawMessage)
            .replace(/\\b(?:Bearer\\s+[A-Za-z0-9._-]+|sk-(?:ant-)?[A-Za-z0-9_-]{6,})\\b/gi, '[redacted]')
            .replace(/(?:\\/[A-Za-z0-9._-]+){2,}/g, '<redacted-path>')
            .replace(/[A-Za-z]:\\\\[^\\s'"]+/g, '<redacted-path>')
            .slice(0, 256);
          return Response.json(
            {
              ok: false,
              supported: false,
              status: 'unsupported',
              code: 'host_unsupported',
              error: 'host_unsupported',
              host: err.host || 'cloudflare-workers',
              capability: err.capability || 'device-file-read',
              message: safeMessage,
              dshKernel,
            },
            { status: 501, headers: { 'x-aiapp-business-invoked': '1' } },
          );
        }
        return Response.json(
          { error: 'host service error' },
          { status: 500, headers: { 'x-aiapp-business-invoked': '1' } },
        );
      }
    } finally {
      if (typeof globalThis.__aiappResetRequestTmpVfs === 'function') {
        globalThis.__aiappResetRequestTmpVfs();
      }
      await ctx.fiber.dispose();
    }
  },
};
`;

const LEGACY_CREATE_REQUIRE_PATTERN = 'createRequire(import.meta.url)';
const WORKERD_CREATE_REQUIRE_REPLACEMENT =
  'createRequire(import.meta.url || "file:///dsh-kernel-base.js")';

/**
 * Deterministically prepare a DSH kernel base source for workerd BEFORE
 * module-graph hashing and BEFORE entering the loader gateway.
 */
export function materializeDshKernelForWorkerd(
  source: string,
  opts?: { allowWorkerdCompat?: boolean },
): MaterializedKernelResult {
  const inputBytes = Buffer.from(source, 'utf8');
  const inputDigest = digestOf(inputBytes);
  const inputByteSize = inputBytes.byteLength;

  if (!source.includes(LEGACY_CREATE_REQUIRE_PATTERN)) {
    return {
      source,
      inputDigest,
      inputByteSize,
      executedDigest: inputDigest,
      executedByteSize: inputByteSize,
      transformedForWorkerd: false,
      targetTransforms: [],
    };
  }

  if (opts?.allowWorkerdCompat === false) {
    throw new Error(
      `aiapp-core: dsh-kernel-base artifact (${inputDigest}) is not workerd-ready ` +
        `(contains unadapted "${LEGACY_CREATE_REQUIRE_PATTERN}"); pre-distill for target "workerd"`,
    );
  }

  const transformed = source.replaceAll(
    LEGACY_CREATE_REQUIRE_PATTERN,
    WORKERD_CREATE_REQUIRE_REPLACEMENT,
  );
  const finalBytes = Buffer.from(transformed, 'utf8');
  return {
    source: transformed,
    inputDigest,
    inputByteSize,
    executedDigest: digestOf(finalBytes),
    executedByteSize: finalBytes.byteLength,
    transformedForWorkerd: true,
    targetTransforms: [WORKERD_IMPORT_META_URL_TRANSFORM_ID],
  };
}

/** Deterministic code-point / code-unit sort for module names. */
function compareModuleName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Infer default Z1 kernel-v1 role for a module specifier when not explicitly supplied. */
export function inferWorkerModuleRole(name: string): WorkerModuleRole {
  if (name === 'main.js') return 'wrapper';
  if (name === 'host.js') return 'plugin-host';
  if (name === 'dsh-kernel-base.js') return 'kernel-base';
  if (name === 'cordis.js') return 'shim';
  if (
    name === 'aiapp-device-fs.js' ||
    name === 'host-node-fs-promises.js' ||
    name === 'host-device-fs-guard.js'
  ) {
    return 'bridge';
  }
  return 'plugin-dep';
}

/**
 * Compute the canonical module-graph digest aligned 1:1 with Z1's
 * `contracts/kernel-v1.json` (`aiapp-kernel-module-graph-v1`).
 */
export function computeGraphDigest(modules: readonly WorkerModuleSnapshot[]): Digest {
  const sorted = [...modules].sort((a, b) => compareModuleName(a.name, b.name));
  return digestOfJson({
    schema: 'aiapp-kernel-module-graph-v1',
    modules: sorted.map((entry) => ({
      name: entry.name,
      role: entry.role,
      sha256: entry.sha256,
      byteSize: entry.byteSize,
    })),
  });
}

/**
 * Compute the canonical digest over all semantic adapter/wrapper/shim/bridge/dep
 * modules (every module except `plugin-host` and `kernel-base`).
 */
export function computeAdapterGraphDigest(modules: readonly WorkerModuleSnapshot[]): Digest {
  const adapters = modules
    .filter((entry) => entry.role !== 'plugin-host' && entry.role !== 'kernel-base')
    .sort((a, b) => compareModuleName(a.name, b.name));
  return digestOfJson({
    schema: 'aiapp-kernel-adapter-graph-v1',
    adapters: adapters.map((entry) => ({
      name: entry.name,
      role: entry.role,
      sha256: entry.sha256,
      byteSize: entry.byteSize,
    })),
  });
}

function snapshotOf(name: string, source: string, role: WorkerModuleRole): WorkerModuleSnapshot {
  const bytes = Buffer.from(source, 'utf8');
  const sha256 = digestOf(bytes);
  return {
    name,
    role,
    sha256,
    digest: sha256,
    byteSize: bytes.byteLength,
  };
}

/** Default adapter graph digest for HostModule mode (`main.js`). */
export const DEFAULT_HOST_MODULE_ADAPTER_GRAPH_DIGEST: Digest = computeAdapterGraphDigest([
  snapshotOf('main.js', WRAPPER_SOURCE, 'wrapper'),
]);

/** Default adapter graph digest for DSH mode (`cordis.js` + `main.js`). */
export const DEFAULT_DSH_ADAPTER_GRAPH_DIGEST: Digest = computeAdapterGraphDigest([
  snapshotOf('cordis.js', CORDIS_SHIM_SOURCE, 'shim'),
  snapshotOf('main.js', DSH_WRAPPER_SOURCE, 'wrapper'),
]);

/**
 * Materialize the final workerd module map and its per-module + whole-graph
 * digests BEFORE passing anything to the loader gateway.
 *
 * The resulting `modules` record is passed verbatim to `env.LOADER.get` with
 * zero further text transformation.
 */
const FORBIDDEN_MODULE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const LOCKED_RUNTIME_MODULES = new Set([
  'dsh-kernel-base.js',
  'host.js',
  'main.js',
  'cordis.js',
  'aiapp-device-fs.js',
  'host-node-fs-promises.js',
]);
const MODULE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function assertSafeWorkerdModuleName(name: string, field: string): void {
  if (FORBIDDEN_MODULE_NAMES.has(name)) {
    throw new Error(`aiapp-core: ${field} carries forbidden module name "${name}"`);
  }
  if (
    name.length === 0 ||
    name.trim() !== name ||
    MODULE_CONTROL_CHAR_RE.test(name) ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('\\')
  ) {
    throw new Error(`aiapp-core: ${field} carries invalid module specifier "${name}"`);
  }
  const segments = name.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    throw new Error(`aiapp-core: ${field} carries non-canonical or traversal module specifier "${name}"`);
  }
}

export function materializeWorkerdModuleGraph(
  input: MaterializeWorkerdGraphInput,
): MaterializedWorkerdGraph {
  const modules: Record<string, string> = {};
  const moduleRoles: Record<string, WorkerModuleRole> = {};
  let kernelMaterialization: MaterializedKernelResult | null = null;
  let isDsh: boolean;

  if (input.preBuiltModules !== undefined) {
    for (const name of Object.getOwnPropertyNames(input.preBuiltModules)) {
      assertSafeWorkerdModuleName(name, 'preBuiltModules');
      const source = input.preBuiltModules[name]!;
      modules[name] = source;
      moduleRoles[name] =
        (input.moduleRoles !== undefined && Object.hasOwn(input.moduleRoles, name)
          ? input.moduleRoles[name]
          : undefined) ?? inferWorkerModuleRole(name);
    }
    if (modules['host.js'] === undefined) {
      modules['host.js'] = input.hostSource;
      moduleRoles['host.js'] = 'plugin-host';
    }
    isDsh = typeof modules['dsh-kernel-base.js'] === 'string' && modules['dsh-kernel-base.js'].length > 0;
    if (modules['main.js'] === undefined) {
      modules['main.js'] = isDsh ? DSH_WRAPPER_SOURCE : WRAPPER_SOURCE;
      moduleRoles['main.js'] = 'wrapper';
    }
    if (isDsh) {
      const kernelBytes = Buffer.from(modules['dsh-kernel-base.js']!, 'utf8');
      const kernelDigest = digestOf(kernelBytes);
      kernelMaterialization = {
        source: modules['dsh-kernel-base.js']!,
        inputDigest: kernelDigest,
        inputByteSize: kernelBytes.byteLength,
        executedDigest: kernelDigest,
        executedByteSize: kernelBytes.byteLength,
        transformedForWorkerd: false,
        targetTransforms: [],
      };
    }
  } else {
    isDsh = typeof input.dshKernelSource === 'string' && input.dshKernelSource.length > 0;
    modules['host.js'] = input.hostSource;
    moduleRoles['host.js'] = 'plugin-host';
    modules['main.js'] = isDsh ? DSH_WRAPPER_SOURCE : WRAPPER_SOURCE;
    moduleRoles['main.js'] = 'wrapper';

    if (isDsh && input.dshKernelSource !== undefined) {
      kernelMaterialization = materializeDshKernelForWorkerd(input.dshKernelSource, {
        allowWorkerdCompat: input.allowKernelWorkerdCompat,
      });
      modules['dsh-kernel-base.js'] = kernelMaterialization.source;
      moduleRoles['dsh-kernel-base.js'] = 'kernel-base';
      modules['cordis.js'] = CORDIS_SHIM_SOURCE;
      moduleRoles['cordis.js'] = 'shim';
    }

    if (input.hostSource.includes('./aiapp-device-fs.js')) {
      modules['aiapp-device-fs.js'] = DEVICE_FS_UNSUPPORTED_STUB_SOURCE;
      moduleRoles['aiapp-device-fs.js'] = 'bridge';
    }
    if (input.hostSource.includes('./host-node-fs-promises.js')) {
      modules['host-node-fs-promises.js'] = HOST_NODE_FS_PROMISES_GUARD;
      moduleRoles['host-node-fs-promises.js'] = 'bridge';
    }
  }

  if (input.extraModules !== undefined) {
    for (const name of Object.getOwnPropertyNames(input.extraModules)) {
      assertSafeWorkerdModuleName(name, 'extraModules');
      if (LOCKED_RUNTIME_MODULES.has(name)) {
        throw new Error(
          `aiapp-core: extraModules must not override locked "${name}" module`,
        );
      }
      modules[name] = input.extraModules[name]!;
      moduleRoles[name] =
        (input.moduleRoles !== undefined && Object.hasOwn(input.moduleRoles, name)
          ? input.moduleRoles[name]
          : undefined) ?? inferWorkerModuleRole(name);
    }
  }

  // Ensure the read-only VFS asset registry module exists whenever the
  // capability-limited node:fs/promises guard is part of the module graph.
  if (
    modules['host-node-fs-promises.js'] !== undefined &&
    modules['host-vfs-assets.js'] === undefined
  ) {
    modules['host-vfs-assets.js'] = EMPTY_VFS_ASSETS_MODULE_SOURCE;
    moduleRoles['host-vfs-assets.js'] = 'plugin-dep';
  }

  const sortedNames = Object.keys(modules).sort(compareModuleName);
  const snapshots: WorkerModuleSnapshot[] = sortedNames.map((name) =>
    snapshotOf(name, modules[name]!, moduleRoles[name] ?? inferWorkerModuleRole(name)),
  );
  const kernelSnap = snapshots.find((s) => s.name === 'dsh-kernel-base.js') ?? null;
  const hostSnap = snapshots.find((s) => s.name === 'host.js');
  if (hostSnap === undefined) {
    throw new Error('aiapp-core: materialized workerd module graph is missing "host.js"');
  }

  const graphDigest = computeGraphDigest(snapshots);
  const adapterGraphDigest = computeAdapterGraphDigest(snapshots);

  const orderedModules: Record<string, string> = {};
  const orderedRoles: Record<string, WorkerModuleRole> = {};
  for (const name of sortedNames) {
    orderedModules[name] = modules[name]!;
    orderedRoles[name] = moduleRoles[name] ?? inferWorkerModuleRole(name);
  }

  return {
    mainModule: 'main.js',
    isDsh,
    modules: orderedModules,
    moduleRoles: orderedRoles,
    digest: {
      schema: 'aiapp-kernel-module-graph-v1',
      target: 'workerd',
      mainModule: 'main.js',
      modules: snapshots,
      graphDigest,
      adapterGraphDigest,
      executedKernelDigest: kernelSnap?.sha256 ?? null,
      executedKernelByteSize: kernelSnap?.byteSize ?? null,
      hostModuleDigest: hostSnap.sha256,
      hostModuleByteSize: hostSnap.byteSize,
    },
    kernelMaterialization,
  };
}
