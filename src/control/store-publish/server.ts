/**
 * Store-Publish Control-Plane HTTP Server (`store-publish/1`, loopback-only).
 *
 * Exposes a narrow, authenticated, fail-closed loopback HTTP boundary over the
 * store-publish control-plane core (`./operate.js`, loaded dynamically so this
 * module typechecks independently during parallel development and links to the
 * real implementation at integration time).
 *
 * `server-config.json` Schema (trusted operator-supplied scope configuration)
 * ALL authorization scope is sourced strictly from this file and server
 * environment variables (`STORE_PUBLISH_IDENTITY`, `STORE_PUBLISH_TOKEN`).
 * Request fields are NEVER trusted to expand scope, pick paths, or override
 * identity/origins.
 *
 * ```json
 * {
 *   "appId": "hello-app",
 *   "environment": "local",
 *   "allowedOrigins": ["http://127.0.0.1:8787"],
 *   "workRoot": "/abs/path/to/store-candidates",
 *   "candidates": [
 *     {
 *       "releaseId": "sha256:<64 lowercase hex chars>",
 *       "workDir": "/abs/path/to/store-candidates/v1"
 *     }
 *   ],
 *   "dbPath": "/abs/path/to/catalog.sqlite"
 * }
 * ```
 *
 * Field rules:
 * - `appId` (required string): single pinned appId allowed by this server.
 * - `environment` (required string): single pinned environment allowed.
 * - `allowedOrigins` (required string[]): non-empty list of normalized
 *   `http(s)://<host>[:port]` entry origins (no path/query/hash/duplicates).
 * - `workRoot` (required string): root directory containing all admitted
 *   candidate workDirs; relative paths resolve against the config file's dir.
 * - `candidates` (required array): admitted `{ releaseId, workDir, lockDigest? }`
 *   entries. Each `releaseId` must be a `sha256:<64 hex>` digest (unique); if
 *   `lockDigest` is present it must equal `releaseId`. Each `workDir` resolves
 *   within `workRoot` (path traversal and symlink escape are rejected).
 * - `dbPath` (optional string): default catalog sqlite path when CLI `--db` is
 *   not supplied.
 *
 * HTTP Surface (`store-publish/1`, bound exclusively to `127.0.0.1`)
 * Every endpoint requires matching `X-Store-Identity` and `X-Store-Token`
 * headers (constant-time verified; mismatch -> 401). Non-whitelisted paths
 * return 404. Every response carries the four headers in
 * `STORE_PUBLISH_SECURITY_HEADERS` (`nosniff`, `DENY`, `no-referrer`,
 * `no-store`); they cannot be overridden by route-specific headers. Request
 * body size limit is 64 KiB (65536 bytes). Internal SQL, file paths, stack
 * traces, and database handles are never exposed.
 *
 * - `POST /store-publish/1/publish`
 *     Body JSON (exact 5 fields):
 *       `{ operationId, appId, environment, candidateReleaseId, expectedGeneration }`
 *     Responses: 200 | 400 | 401 | 403 | 404 | 405 | 409 | 413 | 422 | 500 | 504
 *     409 distinguishes `operation-conflict` vs `generation-conflict`
 *     (the latter includes `currentGeneration` and `currentPointer`).
 * - `GET /store-publish/1/operations/:operationId`
 *     Returns terminal publish result (200) or 404 `unknown-operation`.
 * - `GET /store-publish/1/status?appId=<id>&environment=<env>`
 *     Read-only catalog snapshot (`activeReleaseId`, `releaseGeneration`,
 *     `generation`, `releases`, `entries`). Out-of-scope app/env -> 403.
 * - `GET /v1/apps/:appId/releases?environment=<env>&limit=<1..100>`
 *     Newest-first release list via the Wave 11 `listReleases` snapshot, each
 *     record flagged `revoked`/`active`. Every 200 carries a deterministic weak
 *     `ETag` (sha256 of the exact response payload) and honors `If-None-Match`
 *     with 304. Invalid `limit` or query parameters -> 400; out-of-scope
 *     app/environment -> 403. Responses: 200 | 304 | 400 | 401 | 403 | 405 | 500 | 504
 * - `POST /v1/apps/:appId/rollback`
 *     Body JSON (strict, `unknown`-parsed): `{ environment, expectedGeneration,
 *     targetReleaseId? }`. Calls the Wave 11 `rollbackRelease` guarded CAS.
 *     Responses: 200 (`rolled-back` | idempotent `already-at-target`) | 400
 *     (revoked target, no default target available) | 401 | 403 | 404 (unknown
 *     target) | 405 | 409 (`generation-conflict`) | 413 | 422 | 500 | 504
 *
 * Every route that reaches the operate backend runs it under a bounded
 * upstream deadline (`upstreamDeadlineMs`, default
 * {@link DEFAULT_STORE_PUBLISH_UPSTREAM_DEADLINE_MS}): a backend that never
 * settles is answered the deterministic `504 upstream-timeout` envelope, its
 * injected `AbortSignal` is aborted so a cooperative backend can unwind, the
 * deadline timer is cleared the moment the backend settles, and a late
 * backend settle/reject after the deadline is a no-op (never forwarded, never
 * an unhandled rejection).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { forbiddenJsonKeyOf, parseSafeJson, UnsafeJsonError } from '../../contracts/safe-json.js';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { StorePublishListedRelease, StorePublishReleaseList, StoreRollbackResult } from './types.js';

export const STORE_PUBLISH_API_VERSION = 'store-publish/1' as const;
export const STORE_PUBLISH_LOOPBACK_HOST = '127.0.0.1' as const;
export const STORE_PUBLISH_MAX_BODY_BYTES = 64 * 1024;
/** Bounded wall-clock deadline for one operate-backend call (the upstream face). */
export const DEFAULT_STORE_PUBLISH_UPSTREAM_DEADLINE_MS = 10_000 as const;

export const STORE_PUBLISH_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
});

const DEFAULT_OPERATE_MODULE_SPECIFIER: string = './operate.js';
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const OPERATIONS_ROUTE_RE = /^\/store-publish\/1\/operations\/([^/]+)$/;
const RELEASES_ROUTE_RE = /^\/v1\/apps\/([^/]+)\/releases$/;
const ROLLBACK_ROUTE_RE = /^\/v1\/apps\/([^/]+)\/rollback$/;
const RELEASE_LIST_QUERY_KEYS = new Set(['environment', 'limit']);
const RELEASE_LIST_LIMIT_RE = /^\d+$/;
const RELEASE_LIST_MIN_LIMIT = 1;
const RELEASE_LIST_MAX_LIMIT = 100;
const PUBLISH_ALLOWED_KEYS = new Set([
  'operationId',
  'appId',
  'environment',
  'candidateReleaseId',
  'expectedGeneration',
]);
const ROLLBACK_ALLOWED_KEYS = new Set(['environment', 'expectedGeneration', 'targetReleaseId']);
const CONFIG_ALLOWED_KEYS = new Set([
  'appId',
  'environment',
  'allowedOrigins',
  'workRoot',
  'candidates',
  'dbPath',
]);
const CANDIDATE_ALLOWED_KEYS = new Set(['releaseId', 'workDir', 'lockDigest']);

// Local structural types for `server-config.json` & `./operate.ts` bridge

export interface ServerCandidateConfig {
  releaseId: string;
  workDir: string;
  lockDigest?: string;
}

export interface ServerConfig {
  appId: string;
  environment: string;
  allowedOrigins: string[];
  workRoot: string;
  candidates: ServerCandidateConfig[];
  dbPath?: string;
}

export interface ResolvedServerCandidate {
  readonly releaseId: string;
  readonly workDir: string;
}

export interface ResolvedServerConfig {
  readonly appId: string;
  readonly environment: string;
  readonly allowedOrigins: readonly string[];
  readonly workRoot: string;
  readonly candidates: readonly ResolvedServerCandidate[];
  readonly candidateById: ReadonlyMap<string, ResolvedServerCandidate>;
  readonly dbPath?: string;
}

export interface StorePublishInput {
  dbPath: string;
  publisher: string;
  operationId: string;
  appId: string;
  environment: string;
  candidateReleaseId: string;
  workDir: string;
  workRoot: string;
  allowedOrigins: readonly string[];
  allowedCandidateReleaseIds?: readonly string[];
  expectedGeneration: number;
  /**
   * Aborted by the server when the bounded upstream deadline fires, so a
   * cooperative backend can unwind instead of holding the request forever.
   */
  signal?: AbortSignal;
}

export interface StorePublishSuccess {
  status: 'published';
  duplicate: boolean;
  releaseId: string;
  generation: number;
  origin: string;
  activatedAt: string;
}

export interface StoreGetResultInput {
  dbPath: string;
  publisher: string;
  operationId: string;
  /** Aborted by the bounded upstream deadline (see {@link StorePublishInput}). */
  signal?: AbortSignal;
}

export interface StoreStatusInput {
  dbPath: string;
  appId: string;
  environment: string;
  /** Aborted by the bounded upstream deadline (see {@link StorePublishInput}). */
  signal?: AbortSignal;
}

export interface StoreStatusRelease {
  releaseId: string;
  revoked: boolean;
}

export interface StoreStatusEntry {
  origin: string;
  revoked: boolean;
}

export interface StoreStatusResult {
  activeReleaseId: string | null;
  releaseGeneration?: number;
  generation?: number;
  releases: StoreStatusRelease[];
  entries: StoreStatusEntry[];
}

export interface StoreReleaseListQuery {
  dbPath: string;
  appId: string;
  environment: string;
  /** Bounded 1..100; omitted reads as the operate-layer default (20). */
  limit?: number;
  /** Aborted by the bounded upstream deadline (see {@link StorePublishInput}). */
  signal?: AbortSignal;
}

export interface StoreRollbackCommand {
  dbPath: string;
  appId: string;
  environment: string;
  expectedGeneration: number;
  /** Explicit target release; omitted selects the newest unrevoked release that is not active. */
  targetReleaseId?: string;
  /** Aborted by the bounded upstream deadline (see {@link StorePublishInput}). */
  signal?: AbortSignal;
}

export interface StorePublishFailStage {
  stage: string;
  reason?: string;
}

export interface StorePublishBackend {
  publish(input: StorePublishInput): Promise<StorePublishSuccess> | StorePublishSuccess;
  getResult(input: StoreGetResultInput): Promise<StorePublishSuccess | null | undefined> | StorePublishSuccess | null | undefined;
  status(input: StoreStatusInput): Promise<StoreStatusResult> | StoreStatusResult;
  /** Optional: without it the `/v1/apps/:appId/releases` route fails closed (500). */
  listReleases?(input: StoreReleaseListQuery): Promise<StorePublishReleaseList> | StorePublishReleaseList;
  /** Optional: without it the `/v1/apps/:appId/rollback` route fails closed (500). */
  rollback?(input: StoreRollbackCommand): Promise<StoreRollbackResult> | StoreRollbackResult;
}

export interface StorePublishScopeSummary {
  readonly appId: string;
  readonly environment: string;
  readonly candidateCount: number;
  readonly allowedOrigins: readonly string[];
}

export interface StorePublishServerOptions {
  /** Catalog SQLite database path (overrides `config.dbPath` if both exist). */
  dbPath?: string;
  /** Validated or raw server scope configuration. */
  config: ServerConfig | ResolvedServerConfig;
  /** Base directory for resolving relative paths when `config` is raw. */
  configBaseDir?: string;
  /**
   * Bounded wall-clock deadline in milliseconds for one operate-backend call
   * (publish / getResult / status / listReleases / rollback). Must be a
   * positive safe integer; defaults to
   * {@link DEFAULT_STORE_PUBLISH_UPSTREAM_DEADLINE_MS}. When the deadline
   * fires, the route answers the deterministic `504 upstream-timeout`
   * envelope and the AbortSignal injected into the backend input is aborted.
   */
  upstreamDeadlineMs?: number;
  /** Authenticated publisher identity (from `STORE_PUBLISH_IDENTITY`). */
  identity: string;
  /** Shared secret token (from `STORE_PUBLISH_TOKEN`). */
  token: string;
  /**
   * Loopback listen port.
   * - `undefined` or `0`: OS picks a free loopback port.
   * - `1..65535`: bind this exact port (never silently rewritten on conflict).
   */
  port?: number;
  /**
   * Optional path to an operate module (e.g. a stub during self-test).
   * Defaults to dynamic import of `./operate.js`.
   */
  operateModulePath?: string;
  /** Optional pre-bound backend (takes precedence over dynamic import). */
  backend?: StorePublishBackend;
}

export interface StorePublishServer {
  readonly url: string;
  readonly host: typeof STORE_PUBLISH_LOOPBACK_HOST;
  readonly port: number;
  readonly apiVersion: typeof STORE_PUBLISH_API_VERSION;
  readonly identity: string;
  readonly scope: StorePublishScopeSummary;
  close(): Promise<void>;
}

// Path containment & config validation (fail-closed)

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObjectShape(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObjectShape(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function isRelativeContained(rootAbs: string, targetAbs: string): boolean {
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Verify that `targetAbs` stays inside `rootAbs` both lexically and (when both
 * paths exist on disk) after resolving symlinks via `realpathSync`.
 */
function isPathWithinRoot(rootAbs: string, targetAbs: string): boolean {
  if (!isRelativeContained(rootAbs, targetAbs)) return false;
  try {
    if (existsSync(rootAbs) && existsSync(targetAbs)) {
      const realRoot = realpathSync(rootAbs);
      const realTarget = realpathSync(targetAbs);
      return isRelativeContained(realRoot, realTarget);
    }
  } catch {
    return false;
  }
  return true;
}

function normalizeOrigin(raw: unknown, index: number): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`server-config: allowedOrigins[${index}] must be a non-empty origin string`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`server-config: allowedOrigins[${index}] is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`server-config: allowedOrigins[${index}] must use http: or https:`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`server-config: allowedOrigins[${index}] must not contain credentials`);
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`server-config: allowedOrigins[${index}] must be a pure origin without path/query/hash`);
  }
  return parsed.origin;
}

function isResolvedServerConfig(cfg: ServerConfig | ResolvedServerConfig): cfg is ResolvedServerConfig {
  return 'candidateById' in cfg && cfg.candidateById instanceof Map;
}

export function validateServerConfig(raw: unknown, baseDir?: string): ResolvedServerConfig {
  if (!isPlainObjectShape(raw)) {
    throw new Error('server-config: root must be a JSON object');
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!CONFIG_ALLOWED_KEYS.has(key)) {
      throw new Error(`server-config: unknown property "${key}"`);
    }
  }

  const appId = typeof raw['appId'] === 'string' ? raw['appId'].trim() : '';
  if (appId.length === 0 || CONTROL_CHAR_RE.test(appId)) {
    throw new Error('server-config: appId must be a non-empty string');
  }

  const environment = typeof raw['environment'] === 'string' ? raw['environment'].trim() : '';
  if (environment.length === 0 || CONTROL_CHAR_RE.test(environment)) {
    throw new Error('server-config: environment must be a non-empty string');
  }

  const rawOrigins = raw['allowedOrigins'];
  if (!Array.isArray(rawOrigins) || rawOrigins.length === 0) {
    throw new Error('server-config: allowedOrigins must be a non-empty array');
  }
  const seenOrigins = new Set<string>();
  const allowedOrigins: string[] = [];
  for (let i = 0; i < rawOrigins.length; i++) {
    const origin = normalizeOrigin(rawOrigins[i], i);
    if (seenOrigins.has(origin)) {
      throw new Error(`server-config: duplicate origin "${origin}" in allowedOrigins`);
    }
    seenOrigins.add(origin);
    allowedOrigins.push(origin);
  }

  const rawWorkRoot = raw['workRoot'];
  if (typeof rawWorkRoot !== 'string' || rawWorkRoot.trim().length === 0) {
    throw new Error('server-config: workRoot must be a non-empty path string');
  }
  const resolveBase = baseDir ? path.resolve(baseDir) : process.cwd();
  const workRoot = path.resolve(resolveBase, rawWorkRoot.trim());

  const rawCandidates = raw['candidates'];
  if (!Array.isArray(rawCandidates)) {
    throw new Error('server-config: candidates must be an array');
  }
  const candidates: ResolvedServerCandidate[] = [];
  const candidateById = new Map<string, ResolvedServerCandidate>();
  for (let i = 0; i < rawCandidates.length; i++) {
    const entry = rawCandidates[i];
    if (!isPlainObjectShape(entry)) {
      throw new Error(`server-config: candidates[${i}] must be an object`);
    }
    for (const key of Object.getOwnPropertyNames(entry)) {
      if (!CANDIDATE_ALLOWED_KEYS.has(key)) {
        throw new Error(`server-config: candidates[${i}] has unknown property "${key}"`);
      }
    }
    const releaseId = typeof entry['releaseId'] === 'string' ? entry['releaseId'].trim() : '';
    if (!SHA256_DIGEST_RE.test(releaseId)) {
      throw new Error(`server-config: candidates[${i}].releaseId must match sha256:<64 lowercase hex>`);
    }
    if (entry['lockDigest'] !== undefined) {
      if (typeof entry['lockDigest'] !== 'string' || entry['lockDigest'].trim() !== releaseId) {
        throw new Error(`server-config: candidates[${i}].lockDigest must match releaseId`);
      }
    }
    if (candidateById.has(releaseId)) {
      throw new Error(`server-config: duplicate candidate releaseId "${releaseId}"`);
    }
    const rawWorkDir = entry['workDir'];
    if (typeof rawWorkDir !== 'string' || rawWorkDir.trim().length === 0) {
      throw new Error(`server-config: candidates[${i}].workDir must be a non-empty path string`);
    }
    const resolvedWorkDir = path.resolve(workRoot, rawWorkDir.trim());
    if (!isPathWithinRoot(workRoot, resolvedWorkDir)) {
      throw new Error(`server-config: candidates[${i}].workDir escapes workRoot`);
    }
    const resolvedCandidate: ResolvedServerCandidate = Object.freeze({
      releaseId,
      workDir: resolvedWorkDir,
    });
    candidates.push(resolvedCandidate);
    candidateById.set(releaseId, resolvedCandidate);
  }

  let dbPath: string | undefined;
  if (raw['dbPath'] !== undefined) {
    if (typeof raw['dbPath'] !== 'string' || raw['dbPath'].trim().length === 0) {
      throw new Error('server-config: dbPath must be a non-empty string when provided');
    }
    dbPath = path.resolve(resolveBase, raw['dbPath'].trim());
  }

  return {
    appId,
    environment,
    allowedOrigins: Object.freeze(allowedOrigins),
    workRoot,
    candidates: Object.freeze(candidates),
    candidateById,
    dbPath,
  };
}

export function loadServerConfig(configPath: string): ResolvedServerConfig {
  const absPath = path.resolve(configPath);
  let text: string;
  try {
    text = readFileSync(absPath, 'utf8');
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'IO_ERROR';
    throw new Error(`failed to read server-config (${code}): ${absPath}`);
  }
  let parsed: unknown;
  try {
    parsed = parseSafeJson(text);
  } catch {
    throw new Error(`server-config is not valid JSON: ${absPath}`);
  }
  return validateServerConfig(parsed, path.dirname(absPath));
}

// Dynamic import loader for `./operate.js` (or external stub during self-test)

function pickFn(mod: Record<string, unknown>, names: readonly string[]): ((...args: never[]) => unknown) | undefined {
  for (const name of names) {
    const candidate = mod[name];
    if (typeof candidate === 'function') {
      return candidate as (...args: never[]) => unknown;
    }
  }
  return undefined;
}

export async function loadOperateBackend(operateModulePath?: string): Promise<StorePublishBackend> {
  const specifier: string = operateModulePath
    ? pathToFileURL(path.resolve(operateModulePath)).href
    : DEFAULT_OPERATE_MODULE_SPECIFIER;

  const loaded = (await import(specifier)) as Record<string, unknown>;
  const root: Record<string, unknown> =
    isPlainObject(loaded['default']) ? loaded['default'] : loaded;

  const canonicalPublish = root['storePublishOperation'];
  const canonicalGetOperation = root['getOperation'];
  const canonicalStatus = root['getStorePublishStatus'];
  if (
    typeof canonicalPublish === 'function' &&
    typeof canonicalGetOperation === 'function' &&
    typeof canonicalStatus === 'function'
  ) {
    return {
      publish: (input: StorePublishInput) =>
        (canonicalPublish as (op: unknown) => StorePublishSuccess)({
          dbPath: input.dbPath,
          publisher: input.publisher,
          operationId: input.operationId,
          appId: input.appId,
          environment: input.environment,
          candidateReleaseId: input.candidateReleaseId,
          expectedGeneration: input.expectedGeneration,
          scope: {
            appId: input.appId,
            environment: input.environment,
            allowedOrigins: input.allowedOrigins,
            workRoot: input.workRoot,
            allowedCandidateReleaseIds: input.allowedCandidateReleaseIds ?? [input.candidateReleaseId],
          },
          candidateWorkDirResolver: (releaseId: string) =>
            releaseId === input.candidateReleaseId ? input.workDir : undefined,
        }),
      getResult: (input: StoreGetResultInput) => {
        const outcome = (canonicalGetOperation as (...a: unknown[]) => { status?: string })(
          input.dbPath,
          input.publisher,
          input.operationId,
        );
        return outcome === null || outcome === undefined || outcome.status === 'unknown-operation'
          ? null
          : (outcome as StorePublishSuccess);
      },
      status: (input: StoreStatusInput) =>
        (canonicalStatus as (i: unknown) => StoreStatusResult)({
          dbPath: input.dbPath,
          appId: input.appId,
          environment: input.environment,
        }),
      ...(typeof root['listStoreReleases'] === 'function'
        ? {
            listReleases: (input: StoreReleaseListQuery) =>
              (root['listStoreReleases'] as (q: unknown) => StorePublishReleaseList)({
                dbPath: input.dbPath,
                appId: input.appId,
                environment: input.environment,
                limit: input.limit,
              }),
          }
        : {}),
      ...(typeof root['rollbackStoreRelease'] === 'function'
        ? {
            rollback: (input: StoreRollbackCommand) =>
              (root['rollbackStoreRelease'] as (c: unknown) => StoreRollbackResult)({
                dbPath: input.dbPath,
                appId: input.appId,
                environment: input.environment,
                expectedGeneration: input.expectedGeneration,
                targetReleaseId: input.targetReleaseId,
              }),
          }
        : {}),
    };
  }

  const publishFn = pickFn(root, ['publish', 'storePublish', 'publishRelease']) as
    | StorePublishBackend['publish']
    | undefined;
  const getResultFn = pickFn(root, ['getResult', 'getOperationResult', 'getPublishResult']) as
    | StorePublishBackend['getResult']
    | undefined;
  const statusFn = pickFn(root, ['status', 'getStatus', 'getStoreStatus']) as
    | StorePublishBackend['status']
    | undefined;
  const listFn = pickFn(root, ['listReleases', 'listStoreReleases']) as
    | StorePublishBackend['listReleases']
    | undefined;
  const rollbackFn = pickFn(root, ['rollback', 'rollbackStoreRelease']) as
    | StorePublishBackend['rollback']
    | undefined;

  const missing: string[] = [];
  if (!publishFn) missing.push('publish');
  if (!getResultFn) missing.push('getResult');
  if (!statusFn) missing.push('status');
  if (missing.length > 0) {
    throw new Error(`operate module missing required exports: ${missing.join(', ')}`);
  }

  return {
    publish: (input) => publishFn!(input),
    getResult: (input) => getResultFn!(input),
    status: (input) => statusFn!(input),
    ...(listFn ? { listReleases: (input: StoreReleaseListQuery) => listFn(input) } : {}),
    ...(rollbackFn ? { rollback: (input: StoreRollbackCommand) => rollbackFn(input) } : {}),
  };
}

// Constant-time authentication & HTTP helpers

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function readSingleHeader(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name];
  if (typeof raw !== 'string') return null;
  if (raw.length === 0) return null;
  return raw;
}

function authenticateRequest(req: IncomingMessage, expectedIdentity: string, expectedToken: string): boolean {
  const gotIdentity = readSingleHeader(req, 'x-store-identity');
  const gotToken = readSingleHeader(req, 'x-store-token');
  if (gotIdentity === null || gotToken === null) return false;
  // Evaluate both comparisons before combining to avoid short-circuit timing hints.
  const idOk = constantTimeEquals(gotIdentity, expectedIdentity);
  const tokenOk = constantTimeEquals(gotToken, expectedToken);
  return idOk && tokenOk;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
  headOnly = false,
): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    ...extraHeaders,
    ...STORE_PUBLISH_SECURITY_HEADERS,
  };
  res.writeHead(statusCode, headers);
  if (headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

const MAX_HEADER_COUNT = 100;
const MAX_SINGLE_HEADER_BYTES = 8192;
const MAX_TOTAL_HEADER_BYTES = 16384;

function headersExceedLimit(rawHeaders: readonly string[]): boolean {
  const pairCount = Math.floor(rawHeaders.length / 2);
  if (pairCount > MAX_HEADER_COUNT) return true;
  let totalBytes = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const nameBytes = Buffer.byteLength(rawHeaders[i] ?? '', 'utf8');
    const valueBytes = Buffer.byteLength(rawHeaders[i + 1] ?? '', 'utf8');
    if (nameBytes > MAX_SINGLE_HEADER_BYTES || valueBytes > MAX_SINGLE_HEADER_BYTES) {
      return true;
    }
    totalBytes += nameBytes + valueBytes;
    if (totalBytes > MAX_TOTAL_HEADER_BYTES) return true;
  }
  return false;
}

/** Deterministic weak ETag over the exact serialized response payload. */
function weakEtagFor(payload: string): string {
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex');
  return `W/"${digest}"`;
}

function ifNoneMatchMatches(headerValue: string | null, etag: string): boolean {
  if (headerValue === null) return false;
  const bare = etag.replace(/^W\//, '');
  for (const part of headerValue.split(',')) {
    const candidate = part.trim();
    if (candidate === '*') return true;
    if (candidate.replace(/^W\//, '') === bare) return true;
  }
  return false;
}

function sendNotModified(res: ServerResponse, etag: string): void {
  if (res.writableEnded) return;
  res.writeHead(304, { etag, ...STORE_PUBLISH_SECURITY_HEADERS });
  res.end();
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('request body exceeds maximum size');
    this.name = 'PayloadTooLargeError';
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const contentLengthHeader = req.headers['content-length'];
  if (Array.isArray(contentLengthHeader)) {
    throw new Error('invalid Content-Length header');
  }
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim().length > 0) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      throw new Error('invalid Content-Length header');
    }
    const declared = Number(trimmedLength);
    if (!Number.isSafeInteger(declared)) {
      throw new Error('invalid Content-Length header');
    }
    if (declared > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  return await new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(err);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolveBody(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)));
      } catch (err) {
        rejectBody(err instanceof Error ? err : new Error('invalid UTF-8 body'));
      }
    };

    const onError = (err: Error): void => fail(err);
    const onAborted = (): void => fail(new Error('request aborted'));
    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(new Error('request body stream truncated'));
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

// Bounded upstream deadline (the operate-backend seam must never hang a route)

type StorePublishBackendOp = 'publish' | 'getResult' | 'status' | 'listReleases' | 'rollback';

/**
 * Thrown when an operate-backend call outlives the bounded upstream deadline.
 * The route maps it to the deterministic `504 upstream-timeout` envelope; the
 * backend's injected AbortSignal is aborted at the same moment.
 */
class UpstreamDeadlineError extends Error {
  readonly op: StorePublishBackendOp;
  readonly deadlineMs: number;

  constructor(op: StorePublishBackendOp, deadlineMs: number) {
    super(`store-publish upstream ${op} did not settle within ${String(deadlineMs)}ms`);
    this.name = 'UpstreamDeadlineError';
    this.op = op;
    this.deadlineMs = deadlineMs;
  }
}

/**
 * Race one backend call against the bounded deadline. On deadline fire the
 * injected signal is aborted first, then the named error rejects. A backend
 * that throws SYNCHRONOUSLY still clears the deadline timer before the named
 * error propagates. The losing backend promise gets a no-op rejection handler
 * (defense-in-depth symmetry with the P22 gateway race; the race's own
 * handlers already cover a late settle/reject) and the deadline timer is
 * always cleared.
 */
function withUpstreamDeadline<T>(
  op: StorePublishBackendOp,
  deadlineMs: number,
  work: (signal: AbortSignal) => Promise<T> | T,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new UpstreamDeadlineError(op, deadlineMs));
    }, deadlineMs);
    timer.unref?.();
  });
  let workPromise: Promise<T>;
  try {
    workPromise = Promise.resolve(work(controller.signal));
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
  workPromise.catch(() => {});
  return Promise.race([workPromise, deadline]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Wrap every backend seam under the bounded upstream deadline: each call gets
 * an `AbortSignal` injected into its input DTO and races the deadline. The
 * optional seams stay optional (absent methods stay absent on the bounded view).
 */
function composeAbortSignal(callerSignal: AbortSignal | undefined, deadlineSignal: AbortSignal): AbortSignal {
  return callerSignal !== undefined ? AbortSignal.any([callerSignal, deadlineSignal]) : deadlineSignal;
}

function boundStorePublishBackend(backend: StorePublishBackend, deadlineMs: number): StorePublishBackend {
  const listReleases = backend.listReleases;
  const rollback = backend.rollback;
  return {
    publish: (input: StorePublishInput) =>
      withUpstreamDeadline('publish', deadlineMs, (signal) =>
        backend.publish({ ...input, signal: composeAbortSignal(input.signal, signal) }),
      ),
    getResult: (input: StoreGetResultInput) =>
      withUpstreamDeadline('getResult', deadlineMs, (signal) =>
        backend.getResult({ ...input, signal: composeAbortSignal(input.signal, signal) }),
      ),
    status: (input: StoreStatusInput) =>
      withUpstreamDeadline('status', deadlineMs, (signal) =>
        backend.status({ ...input, signal: composeAbortSignal(input.signal, signal) }),
      ),
    ...(typeof listReleases === 'function'
      ? {
          listReleases: (input: StoreReleaseListQuery) =>
            withUpstreamDeadline('listReleases', deadlineMs, (signal) =>
              listReleases({ ...input, signal: composeAbortSignal(input.signal, signal) }),
            ),
        }
      : {}),
    ...(typeof rollback === 'function'
      ? {
          rollback: (input: StoreRollbackCommand) =>
            withUpstreamDeadline('rollback', deadlineMs, (signal) =>
              rollback({ ...input, signal: composeAbortSignal(input.signal, signal) }),
            ),
        }
      : {}),
  };
}

// Sanitization & contract error mapping (never leak SQL/paths/handles)

function redactPathLikeText(input: string): string {
  // Replace absolute Unix/Windows path-like substrings to guarantee no host paths leak.
  return input
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '<redacted-path>')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<redacted-path>');
}

function sanitizeFailStages(raw: unknown): Array<StorePublishFailStage | string> {
  if (!Array.isArray(raw)) return [];
  const out: Array<StorePublishFailStage | string> = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const cleaned = redactPathLikeText(item.trim());
      if (cleaned.length > 0) out.push(cleaned);
    } else if (isPlainObject(item)) {
      const stage = typeof item['stage'] === 'string' ? redactPathLikeText(item['stage'].trim()) : '';
      const reason = typeof item['reason'] === 'string' ? redactPathLikeText(item['reason'].trim()) : undefined;
      if (stage.length > 0) {
        out.push(reason ? { stage, reason } : { stage });
      }
    }
  }
  return out;
}

interface MappedHttpError {
  statusCode: number;
  body: Record<string, unknown>;
}

function readErrorField(err: unknown, key: string): unknown {
  if (err === null || typeof err !== 'object') return undefined;
  return Reflect.get(err, key);
}

function mapOperateError(
  err: unknown,
  op: 'publish' | 'getResult' | 'status' | 'listReleases' | 'rollback',
): MappedHttpError {
  const name = err instanceof Error ? err.name : typeof readErrorField(err, 'name') === 'string' ? String(readErrorField(err, 'name')) : '';
  const code = typeof readErrorField(err, 'code') === 'string' ? String(readErrorField(err, 'code')) : '';
  const rawStatus = readErrorField(err, 'statusCode') ?? readErrorField(err, 'httpStatus');
  const statusCode = typeof rawStatus === 'number' && Number.isSafeInteger(rawStatus) ? rawStatus : undefined;

  // 504 bounded upstream deadline (never a hang, never backend internals)
  if (err instanceof UpstreamDeadlineError) {
    return {
      statusCode: 504,
      body: {
        error: 'upstream-timeout',
        message: 'the store-publish operation did not settle within the bounded upstream deadline',
      },
    };
  }

  // 409 generation-conflict (also matches aiapp-core's ReleaseGenerationConflict)
  if (code === 'generation-conflict' || name === 'ReleaseGenerationConflict') {
    const rawGen = readErrorField(err, 'currentGeneration');
    const currentGeneration = typeof rawGen === 'number' && Number.isSafeInteger(rawGen) ? rawGen : null;
    const rawPtr = readErrorField(err, 'currentPointer') ?? readErrorField(err, 'activeReleaseId');
    const currentPointer = typeof rawPtr === 'string' ? rawPtr : null;
    return {
      statusCode: 409,
      body: {
        error: 'generation-conflict',
        message: 'expectedGeneration does not match current catalog generation',
        currentGeneration,
        currentPointer,
      },
    };
  }

  // 400/404 rollback target gates
  if (code === 'rollback-target-revoked') {
    return {
      statusCode: 400,
      body: {
        error: 'target-revoked',
        message: 'target release is revoked and cannot be rolled back to',
      },
    };
  }
  if (code === 'rollback-target-not-found') {
    return {
      statusCode: 404,
      body: {
        error: 'target-not-found',
        message: 'target release is not registered for this app environment',
      },
    };
  }
  if (code === 'rollback-target-unavailable') {
    return {
      statusCode: 400,
      body: {
        error: 'rollback-target-unavailable',
        message: 'no unrevoked release is available to roll back to',
      },
    };
  }

  // 409 operation-conflict
  if (code === 'operation-conflict' || name === 'OperationConflictError') {
    return {
      statusCode: 409,
      body: {
        error: 'operation-conflict',
        message: 'operationId already exists with a different request payload',
      },
    };
  }

  // 403 scope / revoked errors
  if (
    code === 'scope-forbidden' ||
    code === 'candidate-revoked' ||
    code === 'forbidden' ||
    statusCode === 403
  ) {
    const normalized = code === 'candidate-revoked' ? 'candidate-revoked' : 'scope-forbidden';
    const message =
      normalized === 'candidate-revoked'
        ? 'candidate release is revoked'
        : 'request is outside authorized server scope';
    return {
      statusCode: 403,
      body: { error: normalized, message },
    };
  }

  // 404 unknown-operation / candidate-not-found
  if (code === 'unknown-operation' || (op === 'getResult' && statusCode === 404)) {
    return {
      statusCode: 404,
      body: {
        error: 'unknown-operation',
        message: 'operation not found',
      },
    };
  }
  if (code === 'candidate-not-found' || statusCode === 404) {
    return {
      statusCode: 404,
      body: {
        error: 'candidate-not-found',
        message: 'candidate release not found',
      },
    };
  }

  // 422 candidate verification failure
  if (code === 'candidate-invalid' || code === 'validation-failed' || statusCode === 422) {
    const failStages = sanitizeFailStages(readErrorField(err, 'failStages'));
    return {
      statusCode: 422,
      body: {
        error: 'candidate-invalid',
        message: 'candidate verification failed',
        failStages,
      },
    };
  }

  // 500 internal error — never expose raw exception text, SQL, or paths
  return {
    statusCode: 500,
    body: {
      error: 'internal-error',
      message: 'internal server error',
    },
  };
}

// Response whitelisting (strict contract fields only)

function formatPublishResponse(raw: StorePublishSuccess): Record<string, unknown> {
  if (
    !isPlainObject(raw) ||
    typeof raw.releaseId !== 'string' ||
    typeof raw.generation !== 'number' ||
    !Number.isSafeInteger(raw.generation) ||
    raw.generation < 0 ||
    typeof raw.origin !== 'string' ||
    typeof raw.activatedAt !== 'string'
  ) {
    throw new Error('operate backend returned malformed publish response');
  }
  return {
    status: raw.status ?? 'published',
    duplicate: Boolean(raw.duplicate),
    releaseId: raw.releaseId,
    generation: raw.generation,
    origin: raw.origin,
    activatedAt: raw.activatedAt,
  };
}

function formatStatusResponse(
  appId: string,
  environment: string,
  raw: StoreStatusResult,
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new Error('operate backend returned malformed status response');
  }
  const gen = raw.releaseGeneration ?? raw.generation;
  if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 0) {
    throw new Error('operate backend returned malformed releaseGeneration');
  }
  const activeReleaseId = typeof raw.activeReleaseId === 'string' ? raw.activeReleaseId : null;
  const releases = Array.isArray(raw.releases)
    ? raw.releases
        .filter((r): r is StoreStatusRelease => isPlainObject(r) && typeof r['releaseId'] === 'string')
        .map((r) => ({ releaseId: r.releaseId, revoked: Boolean(r.revoked) }))
    : [];
  const entries = Array.isArray(raw.entries)
    ? raw.entries
        .filter((e): e is StoreStatusEntry => isPlainObject(e) && typeof e['origin'] === 'string')
        .map((e) => ({ origin: e.origin, revoked: Boolean(e.revoked) }))
    : [];

  return {
    appId,
    environment,
    activeReleaseId,
    releaseGeneration: gen,
    generation: gen,
    releases,
    entries,
  };
}

function formatReleaseListResponse(
  appId: string,
  environment: string,
  raw: StorePublishReleaseList,
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new Error('operate backend returned malformed release list response');
  }
  const gen = raw.releaseGeneration;
  if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 0) {
    throw new Error('operate backend returned malformed releaseGeneration');
  }
  const activeReleaseId = typeof raw.activeReleaseId === 'string' ? raw.activeReleaseId : null;
  const releases = Array.isArray(raw.releases)
    ? raw.releases
        .filter(
          (r): r is StorePublishListedRelease =>
            isPlainObject(r) && typeof r['releaseId'] === 'string' && typeof r['createdAt'] === 'string',
        )
        .map((r) => ({
          releaseId: r.releaseId,
          hostInterfaceVersion:
            typeof r.hostInterfaceVersion === 'number' &&
            Number.isSafeInteger(r.hostInterfaceVersion) &&
            r.hostInterfaceVersion >= 1
              ? r.hostInterfaceVersion
              : null,
          createdAt: r.createdAt,
          revoked: Boolean(r.revoked),
          active: Boolean(r.active),
        }))
    : [];
  return {
    appId,
    environment,
    activeReleaseId,
    releaseGeneration: gen,
    releases,
  };
}

function formatRollbackResponse(raw: StoreRollbackResult): Record<string, unknown> {
  const malformed = (): Error => new Error('operate backend returned malformed rollback response');
  if (!isPlainObject(raw)) throw malformed();
  const isGeneration = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (raw['status'] === 'rolled-back') {
    const previous = raw['previousActiveReleaseId'];
    if (typeof raw['releaseId'] !== 'string' || !isGeneration(raw['releaseGeneration'])) throw malformed();
    if (previous !== null && typeof previous !== 'string') throw malformed();
    return {
      status: 'rolled-back',
      releaseId: raw['releaseId'],
      releaseGeneration: raw['releaseGeneration'],
      previousActiveReleaseId: typeof previous === 'string' ? previous : null,
    };
  }
  if (raw['status'] === 'already-at-target') {
    if (typeof raw['releaseId'] !== 'string' || !isGeneration(raw['releaseGeneration'])) throw malformed();
    return {
      status: 'already-at-target',
      releaseId: raw['releaseId'],
      releaseGeneration: raw['releaseGeneration'],
    };
  }
  throw malformed();
}

// Request payload validation

interface ValidatedPublishRequest {
  operationId: string;
  appId: string;
  environment: string;
  candidateReleaseId: string;
  expectedGeneration: number;
}

function validatePublishBody(
  parsed: unknown,
): { ok: true; value: ValidatedPublishRequest } | { ok: false; message: string } {
  if (!isPlainObjectShape(parsed)) {
    return { ok: false, message: 'request body must be a JSON object' };
  }
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (!PUBLISH_ALLOWED_KEYS.has(key)) {
      return { ok: false, message: `unexpected field: ${key}` };
    }
  }

  const operationId = parsed['operationId'];
  if (
    typeof operationId !== 'string' ||
    operationId.trim().length === 0 ||
    operationId.length > 256 ||
    CONTROL_CHAR_RE.test(operationId)
  ) {
    return { ok: false, message: 'operationId must be a non-empty string (1..256 chars)' };
  }

  const appId = parsed['appId'];
  if (typeof appId !== 'string' || appId.trim().length === 0 || CONTROL_CHAR_RE.test(appId)) {
    return { ok: false, message: 'appId must be a non-empty string' };
  }

  const environment = parsed['environment'];
  if (typeof environment !== 'string' || environment.trim().length === 0 || CONTROL_CHAR_RE.test(environment)) {
    return { ok: false, message: 'environment must be a non-empty string' };
  }

  const candidateReleaseId = parsed['candidateReleaseId'];
  if (
    typeof candidateReleaseId !== 'string' ||
    candidateReleaseId.trim().length === 0 ||
    CONTROL_CHAR_RE.test(candidateReleaseId)
  ) {
    return { ok: false, message: 'candidateReleaseId must be a non-empty string' };
  }

  const expectedGeneration = parsed['expectedGeneration'];
  if (
    typeof expectedGeneration !== 'number' ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0
  ) {
    return { ok: false, message: 'expectedGeneration must be a non-negative integer' };
  }

  return {
    ok: true,
    value: {
      operationId: operationId.trim(),
      appId: appId.trim(),
      environment: environment.trim(),
      candidateReleaseId: candidateReleaseId.trim(),
      expectedGeneration,
    },
  };
}

interface ValidatedRollbackRequest {
  environment: string;
  expectedGeneration: number;
  targetReleaseId?: string;
}

function validateRollbackBody(
  parsed: unknown,
): { ok: true; value: ValidatedRollbackRequest } | { ok: false; message: string } {
  if (!isPlainObjectShape(parsed)) {
    return { ok: false, message: 'request body must be a JSON object' };
  }
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (!ROLLBACK_ALLOWED_KEYS.has(key)) {
      return { ok: false, message: `unexpected field: ${key}` };
    }
  }

  const environment = parsed['environment'];
  if (typeof environment !== 'string' || environment.trim().length === 0 || CONTROL_CHAR_RE.test(environment)) {
    return { ok: false, message: 'environment must be a non-empty string' };
  }

  const expectedGeneration = parsed['expectedGeneration'];
  if (
    typeof expectedGeneration !== 'number' ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0
  ) {
    return { ok: false, message: 'expectedGeneration must be a non-negative integer' };
  }

  const rawTargetReleaseId = parsed['targetReleaseId'];
  if (rawTargetReleaseId === undefined) {
    return {
      ok: true,
      value: { environment: environment.trim(), expectedGeneration },
    };
  }
  if (typeof rawTargetReleaseId !== 'string' || !SHA256_DIGEST_RE.test(rawTargetReleaseId)) {
    return { ok: false, message: 'targetReleaseId must match sha256:<64 lowercase hex>' };
  }

  return {
    ok: true,
    value: {
      environment: environment.trim(),
      expectedGeneration,
      targetReleaseId: rawTargetReleaseId,
    },
  };
}

type PathScopeCheck = { ok: true } | { ok: false; statusCode: number; body: Record<string, unknown> };

const MAX_PATH_SEGMENT_DECODE_ROUNDS = 4;

function decodePathSegmentStrict(raw: string): string | null {
  if (raw.length === 0 || raw.length > 512) return null;
  let current = raw;
  for (let round = 0; round < MAX_PATH_SEGMENT_DECODE_ROUNDS; round += 1) {
    if (!current.includes('%')) break;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) break;
    current = next;
  }
  if (
    current.length === 0 ||
    current.includes('%') ||
    current.includes('/') ||
    current.includes('\\') ||
    current === '.' ||
    current === '..' ||
    CONTROL_CHAR_RE.test(current)
  ) {
    return null;
  }
  return current;
}

/** Validate the decoded `:appId` path segment against the pinned server scope. */
function checkPathAppId(match: RegExpExecArray, configAppId: string): PathScopeCheck {
  const appId = decodePathSegmentStrict(match[1] ?? '');
  if (appId === null) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: 'invalid-request', message: 'invalid appId' },
    };
  }
  if (appId !== configAppId) {
    return {
      ok: false,
      statusCode: 403,
      body: { error: 'scope-forbidden', message: 'appId is outside server scope' },
    };
  }
  return { ok: true };
}

// Server startup & route dispatch

export async function startStorePublishServer(
  options: StorePublishServerOptions,
): Promise<StorePublishServer> {
  const identity = typeof options.identity === 'string' ? options.identity.trim() : '';
  const token = typeof options.token === 'string' ? options.token : '';
  if (identity.length === 0 || token.trim().length === 0) {
    throw new Error('STORE_PUBLISH_IDENTITY and STORE_PUBLISH_TOKEN must both be non-empty');
  }

  const config: ResolvedServerConfig = isResolvedServerConfig(options.config)
    ? options.config
    : validateServerConfig(options.config, options.configBaseDir);

  const rawDbPath = options.dbPath?.trim() || config.dbPath;
  if (!rawDbPath) {
    throw new Error('dbPath is required (provide --db or server-config.json dbPath)');
  }
  const dbPath = path.resolve(rawDbPath);

  const listenPort = options.port ?? 0;
  if (!Number.isSafeInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error(`invalid port: ${String(options.port)} (expected integer 0..65535)`);
  }

  const upstreamDeadlineMs = options.upstreamDeadlineMs ?? DEFAULT_STORE_PUBLISH_UPSTREAM_DEADLINE_MS;
  if (!Number.isSafeInteger(upstreamDeadlineMs) || upstreamDeadlineMs <= 0) {
    throw new Error(
      `store-publish upstreamDeadlineMs must be a positive safe integer, got ${String(options.upstreamDeadlineMs)}`,
    );
  }

  const backend = options.backend ?? (await loadOperateBackend(options.operateModulePath));
  const boundedBackend = boundStorePublishBackend(backend, upstreamDeadlineMs);

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const headOnly = method === 'HEAD';
    if (headersExceedLimit(req.rawHeaders)) {
      sendJson(
        res,
        431,
        {
          error: 'request-header-fields-too-large',
          message: 'request headers exceed maximum allowed size',
        },
        { connection: 'close' },
        headOnly,
      );
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${STORE_PUBLISH_LOOPBACK_HOST}`);
    } catch {
      sendJson(res, 400, { error: 'invalid-request', message: 'malformed request URL' }, undefined, headOnly);
      return;
    }

    const pathname = url.pathname;
    const isPublishRoute = pathname === '/store-publish/1/publish';
    const isStatusRoute = pathname === '/store-publish/1/status';
    const opMatch = OPERATIONS_ROUTE_RE.exec(pathname);
    const releasesMatch = RELEASES_ROUTE_RE.exec(pathname);
    const rollbackMatch = ROLLBACK_ROUTE_RE.exec(pathname);

    if (!isPublishRoute && !isStatusRoute && !opMatch && releasesMatch === null && rollbackMatch === null) {
      sendJson(res, 404, { error: 'not-found', message: 'route not found' }, undefined, headOnly);
      return;
    }

    if (isPublishRoute && method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed', message: 'POST required' }, { allow: 'POST' }, headOnly);
      return;
    }
    if (rollbackMatch !== null && method !== 'POST') {
      sendJson(res, 405, { error: 'method-not-allowed', message: 'POST required' }, { allow: 'POST' }, headOnly);
      return;
    }
    if ((isStatusRoute || opMatch !== null || releasesMatch !== null) && method !== 'GET') {
      sendJson(res, 405, { error: 'method-not-allowed', message: 'GET required' }, { allow: 'GET' }, headOnly);
      return;
    }

    if (!authenticateRequest(req, identity, token)) {
      sendJson(res, 401, {
        error: 'unauthorized',
        message: 'invalid or missing store publish credentials',
      });
      return;
    }

function isStrictJsonContentType(rawHeader: string | string[] | undefined): boolean {
  if (typeof rawHeader !== 'string' || rawHeader.includes(',')) return false;
  const parts = rawHeader.split(';').map((part) => part.trim());
  if (parts[0]?.toLowerCase() !== 'application/json') return false;
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i]!;
    if (param.length === 0) return false;
    const eqIdx = param.indexOf('=');
    if (eqIdx <= 0) return false;
    const key = param.slice(0, eqIdx).trim().toLowerCase();
    let val = param.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key === 'charset' && val.toLowerCase() !== 'utf-8') return false;
  }
  return true;
}

async function readJsonRequestBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): Promise<unknown> {
  if (!isStrictJsonContentType(req.headers['content-type'])) {
    sendJson(res, 415, {
      error: 'unsupported-media-type',
      message: 'Content-Type must be application/json (utf-8)',
    });
    return undefined;
  }
  let bodyText: string;
  try {
    bodyText = await readRequestBody(req, maxBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(
        res,
        413,
        {
          error: 'payload-too-large',
          message: `request body exceeds ${maxBytes} bytes limit`,
        },
        { connection: 'close' },
      );
      return undefined;
    }
    sendJson(res, 400, { error: 'invalid-request', message: 'failed to read request body' });
    return undefined;
  }
  if (bodyText.trim().length === 0) {
    sendJson(res, 400, { error: 'invalid-json', message: 'request body must be valid JSON' });
    return undefined;
  }
  try {
    return parseSafeJson(bodyText);
  } catch (err) {
    if (forbiddenJsonKeyOf(err)) {
      sendJson(res, 400, { error: 'invalid-request', message: `unexpected field: ${err.key}` });
      return undefined;
    }
    if (err instanceof UnsafeJsonError && err.reason === 'duplicate-key') {
      sendJson(res, 400, { error: 'invalid-json', message: 'request body contains duplicate JSON object keys' });
      return undefined;
    }
    if (err instanceof UnsafeJsonError && err.reason === 'too-deep') {
      sendJson(res, 400, { error: 'invalid-request', message: 'request body nesting exceeds the depth limit' });
      return undefined;
    }
    sendJson(res, 400, { error: 'invalid-json', message: 'request body must be valid JSON' });
    return undefined;
  }
}

    // POST /store-publish/1/publish
    if (isPublishRoute) {
      const parsed = await readJsonRequestBody(req, res, STORE_PUBLISH_MAX_BODY_BYTES);
      if (parsed === undefined) return;

      const validated = validatePublishBody(parsed);
      if (!validated.ok) {
        sendJson(res, 400, { error: 'invalid-request', message: validated.message });
        return;
      }

      const payload = validated.value;

      // Scope checks: strictly derived from server-config.json (never leak paths)
      if (payload.appId !== config.appId) {
        sendJson(res, 403, {
          error: 'scope-forbidden',
          message: 'appId is outside server scope',
        });
        return;
      }
      if (payload.environment !== config.environment) {
        sendJson(res, 403, {
          error: 'scope-forbidden',
          message: 'environment is outside server scope',
        });
        return;
      }
      const candidate = config.candidateById.get(payload.candidateReleaseId);
      if (!candidate) {
        sendJson(res, 403, {
          error: 'scope-forbidden',
          message: 'candidateReleaseId is not admitted in server scope',
        });
        return;
      }
      if (!isPathWithinRoot(config.workRoot, candidate.workDir)) {
        sendJson(res, 403, {
          error: 'scope-forbidden',
          message: 'candidate is outside server scope',
        });
        return;
      }

      try {
        const result = await boundedBackend.publish({
          dbPath,
          publisher: identity,
          operationId: payload.operationId,
          appId: config.appId,
          environment: config.environment,
          candidateReleaseId: candidate.releaseId,
          workDir: candidate.workDir,
          workRoot: config.workRoot,
          allowedOrigins: config.allowedOrigins,
          allowedCandidateReleaseIds: config.candidates.map((c) => c.releaseId),
          expectedGeneration: payload.expectedGeneration,
        });
        sendJson(res, 200, formatPublishResponse(result));
      } catch (err) {
        const mapped = mapOperateError(err, 'publish');
        sendJson(res, mapped.statusCode, mapped.body);
      }
      return;
    }

    // GET /store-publish/1/operations/:operationId
    if (opMatch) {
      const operationId = decodePathSegmentStrict(opMatch[1] ?? '');
      if (operationId === null || operationId.trim().length === 0 || operationId.length > 256) {
        sendJson(res, 400, { error: 'invalid-request', message: 'invalid operationId' });
        return;
      }

      try {
        const result = await boundedBackend.getResult({
          dbPath,
          publisher: identity,
          operationId: operationId.trim(),
        });
        if (result === null || result === undefined) {
          sendJson(res, 404, { error: 'unknown-operation', message: 'operation not found' });
          return;
        }
        sendJson(res, 200, formatPublishResponse(result));
      } catch (err) {
        const mapped = mapOperateError(err, 'getResult');
        sendJson(res, mapped.statusCode, mapped.body);
      }
      return;
    }

    // GET /v1/apps/:appId/releases?environment=&limit=
    if (releasesMatch !== null) {
      const scope = checkPathAppId(releasesMatch, config.appId);
      if (!scope.ok) {
        sendJson(res, scope.statusCode, scope.body);
        return;
      }

      const envs = url.searchParams.getAll('environment');
      if (envs.length !== 1) {
        sendJson(res, 400, {
          error: 'invalid-request',
          message: 'query parameter environment is required exactly once',
        });
        return;
      }
      const qEnv = envs[0]!.trim();
      if (qEnv.length === 0 || CONTROL_CHAR_RE.test(qEnv)) {
        sendJson(res, 400, {
          error: 'invalid-request',
          message: 'query parameter environment must be a non-empty string',
        });
        return;
      }
      if (qEnv !== config.environment) {
        sendJson(res, 403, {
          error: 'scope-forbidden',
          message: 'environment is outside server scope',
        });
        return;
      }
      for (const key of url.searchParams.keys()) {
        if (!RELEASE_LIST_QUERY_KEYS.has(key)) {
          sendJson(res, 400, {
            error: 'invalid-request',
            message: `unexpected query parameter: ${key}`,
          });
          return;
        }
      }

      const limits = url.searchParams.getAll('limit');
      let limit: number | undefined;
      if (limits.length > 1) {
        sendJson(res, 400, {
          error: 'invalid-request',
          message: 'query parameter limit must appear at most once',
        });
        return;
      }
      if (limits.length === 1) {
        const rawLimit = limits[0]!;
        const parsedLimit = RELEASE_LIST_LIMIT_RE.test(rawLimit) ? Number(rawLimit) : Number.NaN;
        if (
          !Number.isSafeInteger(parsedLimit) ||
          parsedLimit < RELEASE_LIST_MIN_LIMIT ||
          parsedLimit > RELEASE_LIST_MAX_LIMIT
        ) {
          sendJson(res, 400, {
            error: 'invalid-request',
            message: `limit must be an integer between ${RELEASE_LIST_MIN_LIMIT} and ${RELEASE_LIST_MAX_LIMIT}`,
          });
          return;
        }
        limit = parsedLimit;
      }

      if (typeof boundedBackend.listReleases !== 'function') {
        sendJson(res, 500, {
          error: 'internal-error',
          message: 'release listing is not available in this backend',
        });
        return;
      }

      try {
        const result = await boundedBackend.listReleases({
          dbPath,
          appId: config.appId,
          environment: config.environment,
          limit,
        });
        const body = formatReleaseListResponse(config.appId, config.environment, result);
        const etag = weakEtagFor(JSON.stringify(body));
        if (ifNoneMatchMatches(readSingleHeader(req, 'if-none-match'), etag)) {
          sendNotModified(res, etag);
          return;
        }
        sendJson(res, 200, body, { etag });
      } catch (err) {
        const mapped = mapOperateError(err, 'listReleases');
        sendJson(res, mapped.statusCode, mapped.body);
      }
      return;
    }

    // POST /v1/apps/:appId/rollback
    if (rollbackMatch !== null) {
      const scope = checkPathAppId(rollbackMatch, config.appId);
      if (!scope.ok) {
        sendJson(res, scope.statusCode, scope.body);
        return;
      }

      const parsed = await readJsonRequestBody(req, res, STORE_PUBLISH_MAX_BODY_BYTES);
      if (parsed === undefined) return;

      const validated = validateRollbackBody(parsed);
      if (!validated.ok) {
        sendJson(res, 400, { error: 'invalid-request', message: validated.message });
        return;
      }
      if (validated.value.environment !== config.environment) {
        sendJson(res, 403, {
          error: 'scope-forbidden',
          message: 'environment is outside server scope',
        });
        return;
      }

      if (typeof boundedBackend.rollback !== 'function') {
        sendJson(res, 500, {
          error: 'internal-error',
          message: 'rollback is not available in this backend',
        });
        return;
      }

      try {
        const result = await boundedBackend.rollback({
          dbPath,
          appId: config.appId,
          environment: config.environment,
          expectedGeneration: validated.value.expectedGeneration,
          targetReleaseId: validated.value.targetReleaseId,
        });
        sendJson(res, 200, formatRollbackResponse(result));
      } catch (err) {
        const mapped = mapOperateError(err, 'rollback');
        sendJson(res, mapped.statusCode, mapped.body);
      }
      return;
    }

    // GET /store-publish/1/status?appId=&environment=
    const appIds = url.searchParams.getAll('appId');
    const envs = url.searchParams.getAll('environment');
    if (appIds.length !== 1 || envs.length !== 1) {
      sendJson(res, 400, {
        error: 'invalid-request',
        message: 'query parameters appId and environment are required',
      });
      return;
    }
    const qAppId = appIds[0]!.trim();
    const qEnv = envs[0]!.trim();
    if (qAppId.length === 0 || qEnv.length === 0 || CONTROL_CHAR_RE.test(qAppId) || CONTROL_CHAR_RE.test(qEnv)) {
      sendJson(res, 400, {
        error: 'invalid-request',
        message: 'query parameters appId and environment must be non-empty strings',
      });
      return;
    }
    if (qAppId !== config.appId) {
      sendJson(res, 403, {
        error: 'scope-forbidden',
        message: 'appId is outside server scope',
      });
      return;
    }
    if (qEnv !== config.environment) {
      sendJson(res, 403, {
        error: 'scope-forbidden',
        message: 'environment is outside server scope',
      });
      return;
    }

    try {
      const result = await boundedBackend.status({
        dbPath,
        appId: config.appId,
        environment: config.environment,
      });
      sendJson(res, 200, formatStatusResponse(config.appId, config.environment, result));
    } catch (err) {
      const mapped = mapOperateError(err, 'status');
      sendJson(res, mapped.statusCode, mapped.body);
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      sendJson(res, 500, { error: 'internal-error', message: 'internal server error' });
    });
  });

  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, STORE_PUBLISH_LOOPBACK_HOST);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await new Promise<void>((r) => server.close(() => r()));
    throw new Error('failed to obtain bound loopback port');
  }
  const actualPort = address.port;
  if (listenPort !== 0 && actualPort !== listenPort) {
    await new Promise<void>((r) => server.close(() => r()));
    throw new Error(`port mismatch: requested ${listenPort}, bound ${actualPort}`);
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    });
  };

  const scope: StorePublishScopeSummary = Object.freeze({
    appId: config.appId,
    environment: config.environment,
    candidateCount: config.candidates.length,
    allowedOrigins: config.allowedOrigins,
  });

  return {
    url: `http://${STORE_PUBLISH_LOOPBACK_HOST}:${actualPort}`,
    host: STORE_PUBLISH_LOOPBACK_HOST,
    port: actualPort,
    apiVersion: STORE_PUBLISH_API_VERSION,
    identity,
    scope,
    close,
  };
}
