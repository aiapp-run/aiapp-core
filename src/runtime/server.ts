// Read-only dev runtime: verifies the entry against the release catalog on
// every request (never cached), routes by the composition lock captured at the
// START of the request (one request recognizes exactly one release — a
// concurrent activation can never split a request across two releases), and
// dispatches host services through the native loader gateway. GET /
// advertises the entry's canonical origin via an RFC 6596 Link header plus the
// page's public startup information in a Server-Timing header (release id and
// host interface version — navigation-scoped, never part of artifact bytes);
// /sitemap.xml is generated dynamically from the entry's public origins
// (never an artifact); host dispatch runs through host-key-keyed executors.
//
// Loader model (round 3): the server creates ONE LoaderGateway at startup
// (reused across every release this server ever serves) and disposes it on
// close(). Executors are cached by HOST KEY (computeHostKey over appId,
// environment, kernel, host artifact digest, host interface version, run
// config), not by release id: two releases whose host artifact and interface
// version coincide (e.g. a static-theme-only refresh, or an alias) share one
// executor and one loader bind, while a new host artifact/interface produces a
// new key, a new executor and a fresh first-hop bind.
//
// Legacy-page compatibility (SPEC): an old page calls the current backend with
// its own page release id (`x-aiapp-page-release`) and the host interface
// version it was built against (`x-aiapp-host-interface`). The pure decision
// lives in host-interface-gate.ts and is enforced on BOTH dispatch entries
// (`/host/<service>` and `/service/<alias>`): the page release must be a live
// release of the same App and environment (catalog lookup) and the interface
// version must still match the current release's lock. On any mismatch the
// request is answered 409 {error:'reload_required'} BEFORE any dispatch and is
// never automatically replayed. A request carrying a session with a
// releaseId/generation binding gets the session gate verdict FIRST (401 on
// mismatch below); a session-less request with stale markers walks the 409
// gate. The current release not providing a host export at all stays a plain
// 404 (no host route provisioned — the pre-existing behavior).
//
// The runtime never writes the database, never migrates, never creates files,
// exposes no write route, and never links src/control/**. Advisory verdicts
// reach it only through a trusted observer function (see
// advisory-observability.ts) and surface solely as observability — the
// `x-aiapp-advisory` header and the `/_aiapp/health` readiness payload —
// never as enforcement. Every response
// starts from the baseline security headers (see public-response.ts); HTML
// responses add the fallback CSP unless one is already set; `/host/*`
// responses are never cached and cap request bodies at `maxHostBodyBytes`
// (default 1 MiB), answering 413 `payload_too_large` before any dispatch. An
// optional `frameEmbeddingPolicy` (see frame-policy.ts) can relax
// `frame-ancestors` to an explicit origin allowlist on listed public HTML
// routes; the default keeps every response in the deny posture.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP, type Socket } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { digestOf, ContractError, type CompositionLock, type Digest } from '../contracts/index.js';
import { UnsafeJsonError, forbiddenJsonKeyOf, parseSafeJson } from '../contracts/safe-json.js';
import {
  CatalogUnavailableError,
  isAppServiceRevoked,
  listActiveReleases,
  resolveActiveEntry,
  resolveManagedService,
  resolvePageReleaseLock,
  verifyPageRelease,
} from './catalog.js';
import type { EntryResolution, ManagedServiceResolution } from './catalog.js';
import {
  advisoryHeaderValues,
  buildAdvisoryDrainTelemetry,
  evaluateAdvisoryGate,
  parseAdvisoryObservations,
  referencedExportsOf,
} from './advisory-observability.js';
import type {
  AdvisoryGateVerdict,
  AdvisoryObservation,
  AdvisoryObserver,
  AdvisorySubjectRef,
} from './advisory-observability.js';
import {
  checkSessionReleaseBinding,
  computeExecutorHostKey,
  DEFAULT_HOST_DISPATCH_TIMEOUT_MS,
  hostLoader,
  HostDispatchFailed,
  HostDispatchTimeout,
  HostExecutor,
  HostServiceNotFound,
} from './execute.js';
import type { HostCallContext, LoaderGateway } from './execute.js';
import {
  FRAME_EMBEDDING_DENY_POLICY,
  frameAncestorsCsp,
  parseFrameEmbeddingPolicy,
} from './frame-policy.js';
import type { FrameEmbeddingPolicy } from './frame-policy.js';
import type { DevServer, DevServerOptions, HostLastDispatch, RuntimeStats, ServiceLastDispatch } from './entry.js';
import {
  evaluateHostInterfaceGate,
  HOST_INTERFACE_HEADER,
  lockHostInterfaceVersion,
  PAGE_RELEASE_HEADER,
  parseHostInterfaceClaim,
} from './host-interface-gate.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
  verifySyntheticSessionToken,
} from './identity.js';
import type { SyntheticUser } from './identity.js';
import { HostQuotaExceeded, QuotaLedger, parsePluginResourceQuota } from './quota.js';
import type { PluginResourceQuota } from './quota.js';
import { redactDiagnosticMessage } from './redact-diagnostic.js';
import { resolvePublicPage, validateLockPublicPages } from './public-pages.js';
import { assertHtmlWithinCspSurface, isServedHtmlArtifactRole } from '../build/html-integrity.js';
import {
  applyBaselineSecurityHeaders,
  applyFrameEmbeddingHeaders,
  buildPublicHtmlHeaders,
  evaluateAcceptHeader,
  htmlDeclaresNoIndex,
  isHeadMethod,
  isPublicReadMethod,
  resolveRelativeCanonicalLinkBuffer,
  sendEmpty,
  sendPublicBytes,
  sendPublicText,
  sendPublicXml,
  sendText,
  setSafeExtraHeaders,
} from './public-response.js';

const SHA256_PREFIX = 'sha256:';
const CATALOG_UNAVAILABLE_BODY = 'aiapp-core: catalog unavailable\n';
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const RELOAD_REQUIRED_BODY: Record<string, string> = { error: 'reload_required' };
const DEFAULT_MAX_HOST_BODY_BYTES = 1024 * 1024;

// Structural bridges to concurrently evolving sibling modules
// The origin fields on EntryOk (catalog.ts) and the executor surface
// (execute.ts: construction via { gateway, appId, environment, kernel,
// workDir, hostDigest, hostInterfaceVersion }, info().lastDispatch, dispose())
// are consumed through the typed helpers below; RuntimeState's executor map is
// keyed by this structural `HostExecutorLike` view (the real `HostExecutor`
// class satisfies it), which also lets tests inject stub executors without
// depending on the loader.

/** Host executor surface the dev server relies on (provided by execute.ts). */
export interface HostExecutorLike {
  dispatch(
    service: string,
    input: unknown,
    releaseId?: string,
    context?: HostCallContext,
    perRequestDshKernelPin?: import('../contracts/index.js').DshKernelPin,
  ): Promise<unknown>;
  info(): { loads: number; dispatches: number; lastDispatch?: HostLastDispatch | null };
  /** Retires the executor; optional so older executors still fit. */
  dispose?(): void | Promise<void>;
}

/**
 * Read a resolved entry's canonical/public origins, normalizing empty strings
 * and blank list entries out (an entry with no canonical and no public
 * origins yields null / []).
 */
function originsOf(resolution: EntryResolution): { canonicalOrigin: string | null; publicOrigins: string[] } {
  if (resolution.status !== 'ok') return { canonicalOrigin: null, publicOrigins: [] };
  return {
    canonicalOrigin: resolution.canonicalOrigin !== null && resolution.canonicalOrigin.trim() !== ''
      ? resolution.canonicalOrigin
      : null,
    publicOrigins: resolution.publicOrigins.filter((origin) => origin.trim() !== ''),
  };
}

/**
 * RFC 6596 canonical Link header value for the entry's canonical origin and
 * route pathname (`<https://origin/>; rel="canonical"` for `/`,
 * `<https://origin/detail>; rel="canonical"` for `/detail`, or
 * `<https://origin/guide/start>; rel="canonical"` for a selected public page),
 * or null when there is none. The value is hardened to printable ASCII: a
 * catalog or path value outside that range skips the header (fail the header,
 * never the page).
 */
export function canonicalLinkHeader(
  origins: { canonicalOrigin: string | null },
  pathname = '/',
): string | null {
  if (origins.canonicalOrigin === null || origins.canonicalOrigin.trim() === '') return null;
  if (!pathname.startsWith('/') || /[<> \t\r\n]/.test(pathname)) return null;
  const value = `<${origins.canonicalOrigin.replace(/\/+$/, '')}${pathname}>; rel="canonical"`;
  return /^[\x20-\x7E]+$/.test(value) ? value : null;
}

/** XML-escape a URL interpolated into the sitemap document. */
function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch === "'" ? '&apos;' : '&quot;');
}

/**
 * Build the sitemap document: exactly one <url> (the entry's canonical origin,
 * or its first public origin when no canonical exists); an entry without any
 * public origin yields an empty <urlset>. Exported for direct unit coverage of
 * the empty/escaping branches.
 */
export function sitemapXml(target: string | null): string {
  const urlEntry =
    target === null ? '' : `  <url>\n    <loc>${escapeXml(`${target.replace(/\/+$/, '')}/`)}</loc>\n  </url>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NS}">\n${urlEntry}</urlset>\n`;
}

/**
 * Build the robots.txt document referencing the entry's sitemap URL when a
 * canonical or public origin is available.
 */
export function robotsTxt(target: string | null): string {
  const sitemapLine = target === null ? '' : `Sitemap: ${target.replace(/\/+$/, '')}/sitemap.xml\n`;
  return `User-agent: *\nAllow: /\n${sitemapLine}`;
}

// Page startup information (Server-Timing) and the lock interface version

/** A desc value safe for a Server-Timing header (printable ASCII, no delimiters). */
function timingDesc(value: string): string | null {
  return /^[\x20-\x7E]+$/.test(value) && !value.includes('"') && !value.includes('\\') && !value.includes(',')
    ? value
    : null;
}

/**
 * Server-Timing carrying the page's public startup information for THIS
 * navigation: `aiapppage` = release id of the release answering the request,
 * `aiapphost` = host interface version of that release's lock (rendered as
 * "null" when the release has no host export). Navigation-scoped evidence
 * only — it never enters any artifact byte. null when the release id is not
 * header-safe (fail the header, never the page).
 */
function serverTimingHeader(releaseId: string, hostInterfaceVersion: number | null): string | null {
  const pageDesc = timingDesc(releaseId);
  if (pageDesc === null) return null;
  return `aiapppage;desc="${pageDesc}", aiapphost;desc="${String(hostInterfaceVersion)}"`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The running kernel id (`aiapp-core@<version>`), read from this package's
 * package.json — the version of the kernel that is actually serving, which is
 * part of the dynamic worker id. Startup fails loudly on a malformed
 * package.json rather than silently producing unstable host keys.
 */
function readKernelId(): string {
  const packageJsonPath = path.resolve(fileURLToPath(new URL('../../package.json', import.meta.url)));
  let parsed: unknown;
  try {
    parsed = parseSafeJson(readFileSync(packageJsonPath, 'utf8'));
  } catch (err) {
    const code = err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string'
      ? (err as NodeJS.ErrnoException).code
      : 'unreadable';
    throw new Error(
      `aiapp-core: cannot read the kernel version from this package's package.json (fs error ${code})`,
    );
  }
  if (
    !isRecord(parsed) ||
    parsed['name'] !== 'aiapp-core' ||
    typeof parsed['version'] !== 'string' ||
    parsed['version'].length === 0
  ) {
    throw new Error(
      `aiapp-core: this package's package.json does not declare an aiapp-core kernel version; refusing to derive host keys.`,
    );
  }
  return `aiapp-core@${parsed['version']}`;
}

// Per-server state

/**
 * Remember `hostKey` as the host key that dispatched last — but only when its
 * executor actually carries last-dispatch evidence: the executor leaves
 * `lastDispatch` untouched on binding failures (nothing was answered), and
 * stats().hostLastDispatch must keep mirroring the most recent answered
 * dispatch rather than be clobbered by one.
 */
function noteLastDispatch(
  state: RuntimeState,
  hostKey: string,
  executor: HostExecutorLike,
  meta?: { executingAppId?: string; pageReleaseId?: string | null },
): void {
  if (executor.info().lastDispatch != null) {
    state.lastDispatchHostKey = hostKey;
    state.lastDispatchMeta = meta ?? null;
  }
}

/** Pass through the last dispatch recorded by the executor that dispatched last. */
function lastDispatchOf(state: RuntimeState): HostLastDispatch | null {
  if (state.lastDispatchHostKey === null) return null;
  const executor = state.executors.get(state.lastDispatchHostKey);
  if (executor === undefined) return null;
  const candidate: unknown = executor.info().lastDispatch;
  if (!isRecord(candidate)) return null;
  const service = candidate['service'];
  const status = candidate['status'];
  const responseSnippet = candidate['responseSnippet'];
  const runtime = candidate['runtime'];
  const hostKey = candidate['hostKey'];
  const releaseId = candidate['releaseId'];
  if (
    typeof service !== 'string' ||
    typeof status !== 'number' ||
    typeof responseSnippet !== 'string' ||
    runtime !== 'workerd' ||
    typeof hostKey !== 'string' ||
    (releaseId !== null && typeof releaseId !== 'string')
  ) {
    return null;
  }
  const rawExecutingAppId = candidate['executingAppId'];
  const rawPageReleaseId = candidate['pageReleaseId'];
  const executingAppId =
    state.lastDispatchMeta?.executingAppId ??
    (typeof rawExecutingAppId === 'string' ? rawExecutingAppId : undefined);
  const pageReleaseId =
    state.lastDispatchMeta?.pageReleaseId !== undefined
      ? state.lastDispatchMeta.pageReleaseId
      : rawPageReleaseId === null || typeof rawPageReleaseId === 'string'
        ? rawPageReleaseId
        : undefined;
  return {
    service,
    status,
    responseSnippet,
    runtime: 'workerd',
    hostKey,
    releaseId,
    ...(executingAppId !== undefined ? { executingAppId } : {}),
    ...(pageReleaseId !== undefined ? { pageReleaseId } : {}),
  };
}

/** Gateway stats passthrough that never throws (a disposed gateway reads as zeros). */
function gatewayStats(state: RuntimeState): {
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  businessDispatches: number;
  unregisteredRejects: number;
} {
  try {
    const rawStats: unknown = state.gateway.stats();
    if (!isRecord(rawStats)) {
      return { loaderGets: 0, loaderBinds: 0, codeFetches: 0, businessDispatches: 0, unregisteredRejects: 0 };
    }
    const loaderGets = Number(rawStats['loaderGets']) || 0;
    const loaderBinds = Number(rawStats['loaderBinds']) || 0;
    const codeFetches =
      rawStats['codeFetches'] !== undefined ? Number(rawStats['codeFetches']) || 0 : loaderBinds;
    const businessDispatches = Number(rawStats['businessDispatches']) || 0;
    const unregisteredRejects = Number(rawStats['unregisteredRejects']) || 0;
    return { loaderGets, loaderBinds, codeFetches, businessDispatches, unregisteredRejects };
  } catch {
    return { loaderGets: 0, loaderBinds: 0, codeFetches: 0, businessDispatches: 0, unregisteredRejects: 0 };
  }
}

interface MutableCounters {
  requests: number;
  entryChecks: number;
  entryOk: number;
  notFound: number;
  revoked: number;
  unavailable: number;
}

/** Per-server state: counters, the loader gateway, per-host-key executors, verified artifact byte cache. */
export interface RuntimeState {
  readonly dbPath: string;
  readonly workDir: string;
  /** Running kernel id (`aiapp-core@<version>`); host key material. */
  readonly kernel: string;
  /** The process-wide loader gateway (one per server, reused across releases). */
  readonly gateway: LoaderGateway;
  /** Whether this server created and owns `gateway` (and should dispose it). */
  readonly ownsGateway: boolean;
  readonly counters: MutableCounters;
  /** hostKey -> executor (executors are created only after entry verification). */
  readonly executors: Map<string, HostExecutorLike>;
  /** digest -> bytes; populated only after the entry check passed for the request. */
  readonly artifactCache: Map<string, Buffer>;
  /** Host key whose executor dispatched last; drives stats().hostLastDispatch. */
  lastDispatchHostKey: string | null;
  /** Server-side metadata for the last dispatch (executingAppId, pageReleaseId). */
  lastDispatchMeta: { executingAppId?: string; pageReleaseId?: string | null } | null;
  /** Number of managed cross-app `/service/<alias>` dispatches served. */
  serviceDispatches: number;
  /** Most recent managed cross-app `/service/<alias>` dispatch. */
  lastServiceDispatch: ServiceLastDispatch | null;
  /** Secret used to verify synthetic session tokens. */
  readonly syntheticAuthSecret: string;
  /** Trusted per-plugin quota declaration provider (parsed once per plugin). */
  readonly resourceQuotas?: (provider: { appId: string; environment: string }) => unknown;
  /** Per-plugin resolved quota declarations + shared in-flight ledgers. */
  readonly quotaLedgers: Map<string, { declaration: PluginResourceQuota; ledger: QuotaLedger }>;
  /** Optional demo user for loopback-only `POST /_aiapp/demo-session`. */
  readonly demoSessionUser?: SyntheticUser;
  /**
   * Optional authoritative session verifier (ZA01). When defined it replaces
   * synthetic-token resolution for BOTH entry forms (`/host/*` and
   * `/service/<alias>`): its `null` verdict means guest, with no fallback.
   */
  readonly verifySession?: DevServerOptions['verifySession'];
  /** True only when the server is bound to a loopback address (`127.0.0.1` / `::1`). */
  isLoopback: boolean;
  /** Maximum accepted `POST /host/<service>` request body size in bytes. */
  readonly maxHostBodyBytes: number;
  /** Maximum serialized dispatch response body size forwarded to a client in bytes. */
  readonly maxHostResponseBytes: number;
  /** Wall-clock deadline for one host dispatch in milliseconds. */
  readonly hostDispatchTimeoutMs: number;
  /** Validated frame-embedding policy; deny keeps the exact W9 posture. */
  readonly frameEmbeddingPolicy: FrameEmbeddingPolicy;
  /** Optional test hook invoked right before `executor.dispatch(...)`. */
  readonly onBeforeHostDispatch?: DevServerOptions['onBeforeHostDispatch'];
  /** Optional entry resolver override for isolated unit/fixture tests; production always uses `resolveActiveEntry`. */
  readonly resolveEntry?: typeof resolveActiveEntry;
  /** Optional trusted advisory observer (W15); observability only, never enforcement. */
  readonly findAdvisories?: AdvisoryObserver;
  /** Verified session ids observed on live releases for drain telemetry. */
  readonly activeSessionIds: Set<string>;
  /** Verified session ids grouped by bound releaseId (or serving releaseId when unbound). */
  readonly activeSessionsByReleaseId: Map<string, Set<string>>;
  /** Number of currently executing host/service dispatches. */
  inFlightDispatches: number;
  /** Cumulative advisory gate block counters for /_aiapp/health drain telemetry. */
  readonly advisoryDrainCounts: {
    total: number;
    forcedExit: number;
    stopNewReferences: number;
    stopRunning: number;
    invalidPayload: number;
  };
  /** Cumulative advisory gate block counters grouped by serving releaseId. */
  readonly advisoryBlockedByReleaseId: Map<string, number>;
}

export function createRuntimeState(init: {
  dbPath: string;
  workDir: string;
  kernel: string;
  gateway: LoaderGateway;
  ownsGateway?: boolean;
  maxHostBodyBytes?: number;
  maxHostResponseBytes?: number;
  hostDispatchTimeoutMs?: number;
  syntheticAuthSecret?: string;
  demoSessionUser?: SyntheticUser;
  verifySession?: DevServerOptions['verifySession'];
  isLoopback?: boolean;
  onBeforeHostDispatch?: DevServerOptions['onBeforeHostDispatch'];
  resolveEntry?: typeof resolveActiveEntry;
  findAdvisories?: AdvisoryObserver;
  frameEmbeddingPolicy?: FrameEmbeddingPolicy;
  resourceQuotas?: (provider: { appId: string; environment: string }) => unknown;
}): RuntimeState {
  return {
    dbPath: init.dbPath,
    workDir: init.workDir,
    kernel: init.kernel,
    gateway: init.gateway,
    ownsGateway: init.ownsGateway ?? true,
    counters: { requests: 0, entryChecks: 0, entryOk: 0, notFound: 0, revoked: 0, unavailable: 0 },
    executors: new Map(),
    artifactCache: new Map(),
    lastDispatchHostKey: null,
    lastDispatchMeta: null,
    serviceDispatches: 0,
    lastServiceDispatch: null,
    syntheticAuthSecret: init.syntheticAuthSecret ?? DEFAULT_LOCAL_SYNTHETIC_SECRET,
    demoSessionUser: init.demoSessionUser,
    resourceQuotas: init.resourceQuotas,
    quotaLedgers: new Map(),
    verifySession: init.verifySession,
    isLoopback: init.isLoopback ?? false,
    maxHostBodyBytes: init.maxHostBodyBytes ?? DEFAULT_MAX_HOST_BODY_BYTES,
    maxHostResponseBytes: init.maxHostResponseBytes ?? DEFAULT_MAX_HOST_BODY_BYTES,
    hostDispatchTimeoutMs: init.hostDispatchTimeoutMs ?? DEFAULT_HOST_DISPATCH_TIMEOUT_MS,
    frameEmbeddingPolicy: init.frameEmbeddingPolicy ?? FRAME_EMBEDDING_DENY_POLICY,
    onBeforeHostDispatch: init.onBeforeHostDispatch,
    resolveEntry: init.resolveEntry,
    findAdvisories: init.findAdvisories,
    activeSessionIds: new Set<string>(),
    activeSessionsByReleaseId: new Map<string, Set<string>>(),
    inFlightDispatches: 0,
    advisoryDrainCounts: {
      total: 0,
      forcedExit: 0,
      stopNewReferences: 0,
      stopRunning: 0,
      invalidPayload: 0,
    },
    advisoryBlockedByReleaseId: new Map<string, number>(),
  };
}

/** Aggregate kernel counters, loader stats passthrough, and the last host dispatch. */
export function aggregateStats(state: RuntimeState): RuntimeStats {
  let hostDispatches = 0;
  for (const executor of state.executors.values()) {
    hostDispatches += executor.info().dispatches;
  }
  const gateway = gatewayStats(state);
  const c = state.counters;
  return {
    requests: c.requests,
    entryChecks: c.entryChecks,
    entryOk: c.entryOk,
    notFound: c.notFound,
    revoked: c.revoked,
    unavailable: c.unavailable,
    // One bind per load: the loader's first-hop count IS the module load count.
    hostModuleLoads: gateway.loaderBinds,
    hostDispatches,
    loaderGets: gateway.loaderGets,
    loaderBinds: gateway.loaderBinds,
    codeFetches: gateway.codeFetches,
    businessDispatches: gateway.businessDispatches,
    unregisteredRejects: gateway.unregisteredRejects,
    hostLastDispatch: lastDispatchOf(state),
    serviceDispatches: state.serviceDispatches,
    // Clone: the stats face must never hand out the live internal dispatch
    // object (a caller mutating its snapshot would drift later readouts).
    lastServiceDispatch: state.lastServiceDispatch === null ? null : { ...state.lastServiceDispatch },
  };
}

/**
 * Validate `lock.dshKernel` against its `dsh-kernel-base` artifact entry.
 * Returns an error message when invalid, or null when absent/valid.
 */
function validateLockDshKernel(lock: CompositionLock): string | null {
  if (lock.dshKernel === undefined) return null;
  if (
    lock.dshKernel.sdkSha256 !== undefined &&
    lock.dshKernel.sdkSha256 === lock.dshKernel.runtimeArtifactSha256
  ) {
    return 'aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256';
  }
  const kernelArtifact = lock.artifacts.find((artifact) => artifact.role === 'dsh-kernel-base');
  if (kernelArtifact === undefined || kernelArtifact.digest !== lock.dshKernel.runtimeArtifactSha256) {
    return 'aiapp-core: release lock missing matching dsh-kernel-base artifact';
  }
  return null;
}

/** Strip the `sha256:` prefix, yielding the content-addressed file name. */
export function stripDigestPrefix(digest: Digest): string {
  return digest.startsWith(SHA256_PREFIX) ? digest.slice(SHA256_PREFIX.length) : digest;
}

/** `DevServerOptions` plus the runtime-only `POST /host/*` request body cap. */
export type StartDevServerOptions = DevServerOptions & {
  /**
   * Maximum accepted `POST /host/<service>` request body size in bytes.
   * Defaults to 1 MiB; larger bodies are answered 413 `payload_too_large`
   * before any dispatch.
   */
  maxHostBodyBytes?: number;
  /**
   * Maximum serialized `POST /host/<service>` (and managed `/service/<alias>`)
   * dispatch RESPONSE body size in bytes. Defaults to 1 MiB; an oversized
   * business result is NEVER forwarded — the dispatch face answers the named
   * 502 `response_too_large` envelope instead (the request-payload 413 face
   * stays reserved for request bodies). The business dispatch itself executed;
   * the refusal is a forwarding decision.
   */
  maxHostResponseBytes?: number;
  /**
   * Optional frame-embedding policy for public HTML routes. Absent (or
   * `{ kind: 'deny' }`) keeps the exact W9 posture: the
   * `frame-ancestors 'none'` fallback CSP plus `x-frame-options: DENY` on
   * every response. An `{ kind: 'allowlist' }` policy relaxes those two
   * headers ONLY on its listed routes when they are served as public HTML
   * (`/`, `/detail`, a lock public page): such responses carry
   * `content-security-policy: frame-ancestors <origins>; base-uri 'self';
   * object-src 'none'` and no `x-frame-options`; everything else (unlisted
   * routes, non-HTML routes, host dispatch, 404s) keeps the deny posture and
   * the strong ETag / 304 behavior. Parsed fail-closed at startup before the
   * server binds: any non-canonical origin or path — above all anything under
   * the `/host` namespace — aborts startup.
   */
  frameEmbeddingPolicy?: FrameEmbeddingPolicy;
  /**
   * Optional advisory observer (W15 observability seam). Called at most once
   * per request with the resolved entry as the advisory subject (appId,
   * environment, serving releaseId, the `x-aiapp-page-release` binding when
   * the request carries it, and the lock's export dependencies). Its verdicts
   * surface ONLY as the `x-aiapp-advisory` response header and the
   * `GET /_aiapp/health` payload — they never change a status code, so the
   * 401 session verdict, the 409 reload_required verdict and revocation-based
   * 410s keep their exact semantics. Supplied by the control plane (e.g.
   * `advisoryObserverFromStore` over the release-advisory model); the runtime
   * never links src/control. A throwing observer is logged and read as "no
   * advisories" — observability must never break serving.
   */
  findAdvisories?: AdvisoryObserver;
  /**
   * Optional trusted per-plugin sandbox resource quota provider (same trust
   * tier as `findAdvisories`). Called at most once per (appId, environment)
   * at the plugin's first executor construction; the returned raw declaration
   * is parsed fail-closed by `parsePluginResourceQuota` — a malformed
   * declaration refuses the dispatch (500 `internal_error`) instead of ever
   * dispatching under an unknown limit. Plugins without a declaration keep
   * the exact baseline behavior (no quota enforcement, server-default
   * deadline). Dimensions: `maxDispatchWallMs` (tightens the P22 deadline),
   * `maxConcurrentDispatches` (in-flight slots), `maxInputBytes` (serialized
   * dispatch input budget); over-quota dispatches answer the deterministic
   * `429 {"error":"quota_exceeded"}` envelope.
   */
  resourceQuotas?: (provider: { appId: string; environment: string }) => unknown;
};

/**
 * Resolve (and cache) the parsed quota + shared ledger for one plugin
 * identity. Throws ContractError when the provider hands out a malformed
 * declaration — the dispatch sites map that to the fail-closed 500 envelope.
 */
function pluginQuotaFor(
  state: RuntimeState,
  appId: string,
  environment: string,
): { declaration: PluginResourceQuota; ledger: QuotaLedger } | undefined {
  const provide = state.resourceQuotas;
  if (provide === undefined) return undefined;
  const key = `${appId}\u0000${environment}`;
  const cached = state.quotaLedgers.get(key);
  if (cached !== undefined) return cached;
  const declaration = parsePluginResourceQuota(
    provide({ appId, environment }),
    `resourceQuotas[${JSON.stringify(appId)}/${JSON.stringify(environment)}]`,
  );
  const resolved = { declaration, ledger: new QuotaLedger(declaration) };
  state.quotaLedgers.set(key, resolved);
  return resolved;
}

export async function startDevServer(opts: StartDevServerOptions): Promise<DevServer> {
  if (opts.port !== undefined && (!Number.isSafeInteger(opts.port) || opts.port < 0 || opts.port > 65535)) {
    throw new Error(`aiapp-core: port must be an integer in 0..65535, got ${String(opts.port)}`);
  }
  const dbPath = path.resolve(opts.dbPath);
  const workDir = path.resolve(opts.workDir);
  const maxHostBodyBytes = opts.maxHostBodyBytes ?? DEFAULT_MAX_HOST_BODY_BYTES;
  if (!Number.isSafeInteger(maxHostBodyBytes) || maxHostBodyBytes < 1) {
    throw new Error(
      `aiapp-core: maxHostBodyBytes must be a positive integer, got ${String(opts.maxHostBodyBytes)}`,
    );
  }
  const maxHostResponseBytes = opts.maxHostResponseBytes ?? DEFAULT_MAX_HOST_BODY_BYTES;
  if (!Number.isSafeInteger(maxHostResponseBytes) || maxHostResponseBytes < 1) {
    throw new Error(
      `aiapp-core: maxHostResponseBytes must be a positive integer, got ${String(opts.maxHostResponseBytes)}`,
    );
  }
  const hostDispatchTimeoutMs = opts.hostDispatchTimeoutMs ?? DEFAULT_HOST_DISPATCH_TIMEOUT_MS;
  if (!Number.isSafeInteger(hostDispatchTimeoutMs) || hostDispatchTimeoutMs <= 0) {
    throw new Error(
      `aiapp-core: hostDispatchTimeoutMs must be a positive safe integer, got ${String(opts.hostDispatchTimeoutMs)}`,
    );
  }
  const frameEmbeddingPolicy = parseFrameEmbeddingPolicy(opts.frameEmbeddingPolicy);

  // 0. Prime the native host loader and obtain the gateway (reuse an injected
  //    shared gateway with ownsGateway=false, or create one owned by this server).
  const kernel = readKernelId();
  const ownsGateway = opts.gateway === undefined;
  const gateway = opts.gateway ?? (await (await hostLoader()).createLoaderGateway());

  // 1. The catalog database must already exist. The runtime never creates or migrates it.
  const dbStat = await stat(dbPath).catch(() => undefined);
  if (dbStat === undefined || !dbStat.isFile()) {
    if (ownsGateway) await disposeGatewayQuietly(gateway);
    throw new Error(
      `aiapp-core: catalog database not found (dbPath file name: ${JSON.stringify(path.basename(dbPath))}); nothing to serve. ` +
        `Initialize it first with \`pnpm db:init:hello\` (the runtime never creates or migrates databases).`,
    );
  }

  // 2. Verify every active release: each locked artifact must exist under
  //    workDir/artifacts/<digest-without-prefix> and re-hash to the locked digest.
  //    Any mismatch aborts startup; the runtime never rebuilds or heals artifacts.
  let releases: ReturnType<typeof listActiveReleases>;
  try {
    releases = listActiveReleases(dbPath);
  } catch (err) {
    if (ownsGateway) await disposeGatewayQuietly(gateway);
    throw err;
  }
  for (const release of releases) {
    const dshErr = validateLockDshKernel(release.lock);
    if (dshErr !== null) {
      if (ownsGateway) await disposeGatewayQuietly(gateway);
      throw new Error(`${dshErr} (release ${release.releaseId})`);
    }
    const publicPagesErr = validateLockPublicPages(release.lock);
    if (publicPagesErr !== null) {
      if (ownsGateway) await disposeGatewayQuietly(gateway);
      throw new Error(`${publicPagesErr} (release ${release.releaseId})`);
    }
    for (const artifact of release.lock.artifacts) {
      const artifactPath = path.join(workDir, 'artifacts', stripDigestPrefix(artifact.digest));
      const bytes = await readFile(artifactPath).catch(() => undefined);
      if (bytes === undefined) {
        if (ownsGateway) await disposeGatewayQuietly(gateway);
        throw new Error(
          `aiapp-core: artifact missing for release ${release.releaseId} (role ${artifact.role}, expected ${artifact.digest}). ` +
            `Refusing to start; run the build pipeline, the runtime never rebuilds artifacts.`,
        );
      }
      const computed = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (computed !== artifact.digest) {
        if (ownsGateway) await disposeGatewayQuietly(gateway);
        throw new Error(
          `aiapp-core: artifact digest mismatch for release ${release.releaseId} (role ${artifact.role}): ` +
            `lock expects ${artifact.digest} but the artifact file hashes to ${computed}. Refusing to start.`,
        );
      }
      if (bytes.byteLength !== artifact.byteSize) {
        if (ownsGateway) await disposeGatewayQuietly(gateway);
        throw new Error(
          `aiapp-core: artifact byteSize mismatch for release ${release.releaseId} (role ${artifact.role}): ` +
            `lock expects ${artifact.byteSize} bytes but the artifact file has ${bytes.byteLength}. Refusing to start.`,
        );
      }
      if (artifact.mediaType === 'text/html' && isServedHtmlArtifactRole(String(artifact.role))) {
        try {
          assertHtmlWithinCspSurface({
            html: bytes.toString('utf8'),
            where: `release ${release.releaseId} artifact role ${artifact.role}`,
          });
        } catch (err) {
          if (ownsGateway) await disposeGatewayQuietly(gateway);
          throw err;
        }
      }
    }
  }

  // 3. Bind 127.0.0.1 (ephemeral port unless one is given).
  const state = createRuntimeState({
    dbPath,
    workDir,
    kernel,
    gateway,
    ownsGateway,
    maxHostBodyBytes,
    maxHostResponseBytes,
    hostDispatchTimeoutMs,
    syntheticAuthSecret: opts.syntheticAuthSecret,
    demoSessionUser: opts.demoSessionUser,
    verifySession: opts.verifySession,
    onBeforeHostDispatch: opts.onBeforeHostDispatch,
    findAdvisories: opts.findAdvisories,
    frameEmbeddingPolicy,
    resourceQuotas: opts.resourceQuotas,
  });
  const server = http.createServer((req, res) => {
    void handleRequest(state, req, res).catch((err: unknown) => {
      if (!res.headersSent && !res.writableEnded) {
        sendText(res, 500, 'aiapp-core: internal error\n', undefined, isHeadMethod(req.method ?? ''));
      } else {
        res.destroy();
      }
      process.stderr.write(`aiapp-core: unhandled request error: ${describeError(err)}\n`);
    });
  });
  // Parser-level errors never reach handleRequest, so this handler owns the
  // answer. A header section beyond node:http's maxHeaderSize is classified
  // by the parser as HPE_HEADER_OVERFLOW — the spec-correct verdict is 431
  // with the runtime's no-store/nosniff posture (the default clientError
  // behavior would leak nothing but also answer nothing; a bare hang-up
  // leaves well-formed clients guessing). Every other client error stays a
  // bare destroy: protocol garbage earns no answer.
  server.on('clientError', (err, socket) => {
    if (errCodeOf(err) === 'HPE_HEADER_OVERFLOW' && !socket.writableEnded) {
      socket.write(
        'HTTP/1.1 431 Request Header Fields Too Large\r\n' +
          'connection: close\r\n' +
          'cache-control: no-store\r\n' +
          'x-content-type-options: nosniff\r\n' +
          'content-length: 0\r\n' +
          '\r\n',
      );
    }
    socket.destroy();
  });
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: opts.port ?? 0 }, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('aiapp-core: dev server failed to report its listening address');
    }

    state.isLoopback = address.address === '127.0.0.1' || address.address === '::1';
    const port = address.port;
    return {
      origin: `http://127.0.0.1:${port}`,
      port,
      close: () => closeServer(server, sockets, state),
      stats: () => aggregateStats(state),
    };
  } catch (err) {
    await closeServer(server, sockets, state).catch(() => {});
    throw err;
  }
}

async function disposeGatewayQuietly(gateway: LoaderGateway): Promise<void> {
  try {
    await gateway.dispose();
  } catch (err) {
    process.stderr.write(`aiapp-core: disposing the loader gateway failed: ${describeError(err)}\n`);
  }
}

/**
 * Release every cached host executor (loader-bound workerd lifetimes belong to
 * the gateway) and then the gateway itself. Never throws: a dispose failure is
 * logged and the remaining resources are still disposed.
 */
async function disposeExecutors(state: RuntimeState): Promise<void> {
  for (const [hostKey, executor] of state.executors) {
    if (typeof executor.dispose !== 'function') continue;
    try {
      await executor.dispose();
    } catch (err) {
      process.stderr.write(
        `aiapp-core: disposing host executor ${hostKey} failed: ${describeError(err)}\n`,
      );
    }
  }
  if (state.ownsGateway) {
    await disposeGatewayQuietly(state.gateway);
  }
}

const MAX_TRACKED_ACTIVE_SESSIONS = 4096;
const MAX_TRACKED_BLOCKED_RELEASES = 256;

async function closeServer(server: http.Server, sockets: Set<Socket>, state: RuntimeState): Promise<void> {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await disposeExecutors(state);
  state.activeSessionIds.clear();
  state.activeSessionsByReleaseId.clear();
  state.advisoryBlockedByReleaseId.clear();
}

// Request handling

export async function handleRequest(state: RuntimeState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  applyBaselineSecurityHeaders(res);
  const counters = state.counters;
  counters.requests += 1;
  const method = req.method ?? '';
  const headOnly = isHeadMethod(method);

  const rawReqUrl = req.url ?? '/';
  if (
    !rawReqUrl.startsWith('/') ||
    rawReqUrl.startsWith('//') ||
    /[\x00-\x1f\x7f\\]/.test(rawReqUrl)
  ) {
    sendEmpty(res, 400);
    return;
  }
  let requestUrl: URL;
  try {
    requestUrl = new URL(rawReqUrl, 'http://aiapp-core.invalid');
  } catch {
    sendEmpty(res, 404);
    return;
  }
  if (
    requestUrl.origin !== 'http://aiapp-core.invalid' ||
    requestUrl.username !== '' ||
    requestUrl.password !== ''
  ) {
    sendEmpty(res, 400);
    return;
  }
  const pathname = requestUrl.pathname;

  // Step 1 (every request): re-resolve the active entry from the catalog.
  // The exact Host header forms the origin; verdicts are never cached. The
  // resolved (releaseId, lock) pair is THE release of this whole request:
  // nothing below re-reads the catalog for routing, so a concurrent
  // activation can never make one request straddle two releases.
  const origin = `http://${String(req.headers.host)}`;
  counters.entryChecks += 1;

  let resolution: EntryResolution;
  try {
    const entryResolver = state.resolveEntry ?? resolveActiveEntry;
    resolution = entryResolver(state.dbPath, origin);
  } catch (err) {
    if (err instanceof CatalogUnavailableError) {
      counters.unavailable += 1;
      // Do not read any artifact bytes or dispatch any host call on this path.
      sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' }, headOnly);
    } else {
      process.stderr.write(`aiapp-core: entry resolution failed: ${describeError(err)}\n`);
      sendText(res, 500, 'aiapp-core: internal error\n', undefined, headOnly);
    }
    return;
  }

  if (resolution.status === 'not-found') {
    counters.notFound += 1;
    sendEmpty(res, 404); // real 404: no content
    return;
  }
  if (resolution.status === 'revoked') {
    counters.revoked += 1;
    sendText(res, 410, 'aiapp-core: release revoked\n', undefined, headOnly);
    return;
  }
  counters.entryOk += 1;

  const { releaseId, lock } = resolution;

  // Proxy-header smuggling gate: an upstream proxy sets each X-Forwarded-*
  // variant exactly once, so a repeated variant line is attacker input no
  // matter which route it targets. Fail closed before any method/route
  // semantics (the verdict runs over rawHeaders — node:http collapses
  // repeated lines into one comma-joined req.headers value, which is exactly
  // what a naive check would miss).
  const smuggledForwarded = duplicatedForwardedHeaderName(req);
  if (smuggledForwarded !== null) {
    sendDuplicateHeader(res, smuggledForwarded, headOnly);
    return;
  }
  const malformedForwarded = malformedForwardedHeaderName(req);
  if (malformedForwarded !== null) {
    sendMalformedHeader(res, malformedForwarded, headOnly);
    return;
  }

  // Control-plane method gate: each named /_aiapp/<route> serves exactly one
  // method and answers every other non-HEAD method with 405 + `Allow` + the
  // no-store/nosniff posture (never the old silent 404). `HEAD` keeps the
  // pinned never-HEAD 404 posture the HEAD-parity suites depend on, and
  // unnamed /_aiapp/* paths stay 404 (a method answer would name a route
  // that does not exist).
  const aiappAllowedMethod = aiappRouteAllowedMethod(pathname);
  if (aiappAllowedMethod !== null) {
    if (method !== 'HEAD' && method !== aiappAllowedMethod) {
      sendMethodNotAllowed(res, aiappAllowedMethod);
      return;
    }
    const seenParams = new Set<string>();
    for (const key of requestUrl.searchParams.keys()) {
      if (seenParams.has(key)) {
        sendJson(
          res,
          400,
          { error: 'duplicate-query-param', message: `duplicate "${key}" query parameter` },
          undefined,
          undefined,
          headOnly,
        );
        return;
      }
      seenParams.add(key);
    }
  }

  const acceptHeader = rawHeaderValue(req, 'accept');
  if (evaluateAcceptHeader(acceptHeader, '*/*') === 'malformed') {
    sendMalformedHeader(res, 'accept', headOnly);
    return;
  }

  const rawCanaryKey = pathname === '/_aiapp/health' ? null : rawHeaderValue(req, 'x-aiapp-canary-key');
  const canaryKeyParsed = parseCanaryKey(rawCanaryKey);
  const canaryKey = canaryKeyParsed.kind === 'ok' ? canaryKeyParsed.value : null;
  const advisoryResult = observeAdvisories(state, resolution, req, lock, canaryKey);
  if (advisoryResult.kind === 'ok' && advisoryResult.observations.length > 0) {
    const headerValues = advisoryHeaderValues(advisoryResult.observations);
    if (headerValues.length > 0) res.setHeader('x-aiapp-advisory', headerValues);
  }
  const byRole = new Map<string, CompositionLock['artifacts'][number]>(
    lock.artifacts.map((artifact) => [artifact.role, artifact] as const),
  );
  const hostInterfaceVersion = lockHostInterfaceVersion(lock);
  const ifNoneMatch = rawHeaderValue(req, 'if-none-match');
  const ifMatch = rawHeaderValue(req, 'if-match');
  const rangeHeader = rawHeaderValue(req, 'range');
  const ifRange = rawHeaderValue(req, 'if-range');

  // Any /host/<service> response is per-dispatch and never cacheable, whatever
  // the method or outcome (including the method-miss 404s below): conditional
  // request headers are ignored on this namespace.
  const hostMatch = /^\/host\/([^/]+)$/.exec(pathname);
  const service = hostMatch === null ? undefined : hostMatch[1];
  if (service !== undefined && service.length > 0) {
    res.setHeader('cache-control', 'no-store');
  }

  try {
    if (isPublicReadMethod(method)) {
      // GET|HEAD / -> index.html artifact (canonical Link header + Server-Timing page info)
      if (pathname === '/') {
        const artifact = byRole.get('index-html');
        if (artifact === undefined) {
          sendEmpty(res, 404);
          return;
        }
        if (rejectUnacceptable(res, acceptHeader, 'text/html', headOnly)) return;
        const body = await loadVerifiedArtifact(state, artifact.digest);
        const rootRefusal = staticFaceRevocationRefusal(state, origin, resolution);
        if (rootRefusal !== null) {
          answerStaticRevocationRefusal(res, rootRefusal, headOnly);
          return;
        }
        const origins = originsOf(resolution);
        const resolvedBody = resolveRelativeCanonicalLinkBuffer(
          body,
          origins.canonicalOrigin ?? origins.publicOrigins[0] ?? origin,
        );
        const extra = buildPublicHtmlHeaders(
          canonicalLinkHeader(origins, '/'),
          serverTimingHeader(releaseId, hostInterfaceVersion),
        );
        applyFrameEmbeddingHeaders(res, frameAncestorsCsp(state.frameEmbeddingPolicy, '/'));
        sendPublicBytes(res, 200, resolvedBody, 'text/html; charset=utf-8', releaseId, extra, headOnly, ifNoneMatch, ifMatch, rangeHeader, ifRange);
        return;
      }

      // GET|HEAD /detail -> public-detail artifact (purely static, never constructs
      // HostExecutor or dispatches host calls; only serves the lock's explicit
      // 'public-detail' role)
      if (pathname === '/detail') {
        const artifact = byRole.get('public-detail');
        if (artifact === undefined) {
          sendEmpty(res, 404);
          return;
        }
        if (rejectUnacceptable(res, acceptHeader, 'text/html', headOnly)) return;
        const body = await loadVerifiedArtifact(state, artifact.digest);
        const detailRefusal = staticFaceRevocationRefusal(state, origin, resolution);
        if (detailRefusal !== null) {
          answerStaticRevocationRefusal(res, detailRefusal, headOnly);
          return;
        }
        const extra = buildPublicHtmlHeaders(
          canonicalLinkHeader(originsOf(resolution), '/detail'),
          serverTimingHeader(releaseId, hostInterfaceVersion),
        );
        applyFrameEmbeddingHeaders(res, frameAncestorsCsp(state.frameEmbeddingPolicy, '/detail'));
        sendPublicBytes(res, 200, body, 'text/html; charset=utf-8', releaseId, extra, headOnly, ifNoneMatch, ifMatch, rangeHeader, ifRange);
        return;
      }

      // GET|HEAD /assets/<hex>.js -> JS browser artifacts (client-script or view-module:*)
      // whose exact digest is in the current release's lock.
      const assetMatch = /^\/assets\/([0-9a-f]+)\.js$/.exec(pathname);
      if (assetMatch !== null) {
        const hex = assetMatch[1];
        const artifact =
          hex !== undefined && hex.length > 0
            ? lock.artifacts.find(
                (candidate) =>
                  candidate.mediaType === 'text/javascript' &&
                  (candidate.role === 'client-script' || String(candidate.role).startsWith('view-module:')) &&
                  stripDigestPrefix(candidate.digest) === hex,
              )
            : undefined;
        if (artifact !== undefined) {
          if (rejectUnacceptable(res, acceptHeader, 'text/javascript', headOnly)) return;
          const body = await loadVerifiedArtifact(state, artifact.digest);
          const assetRefusal = staticFaceRevocationRefusal(state, origin, resolution);
          if (assetRefusal !== null) {
            answerStaticRevocationRefusal(res, assetRefusal, headOnly);
            return;
          }
          const timing = serverTimingHeader(releaseId, hostInterfaceVersion);
          sendPublicBytes(
            res,
            200,
            body,
            'text/javascript; charset=utf-8',
            releaseId,
            timing === null ? undefined : { 'server-timing': timing },
            headOnly,
            ifNoneMatch,
            ifMatch,
            rangeHeader,
            ifRange,
          );
        } else {
          sendEmpty(res, 404);
        }
        return;
      }

      // GET|HEAD /robots.txt -> dynamically generated referencing the entry's
      // canonical/public sitemap URL when the root page is indexable.
      if (pathname === '/robots.txt') {
        if (rejectUnacceptable(res, acceptHeader, 'text/plain', headOnly)) return;
        const origins = originsOf(resolution);
        const indexArtifact = byRole.get('index-html');
        const indexable =
          indexArtifact !== undefined && !htmlDeclaresNoIndex(await loadVerifiedArtifact(state, indexArtifact.digest));
        sendPublicText(
          res,
          200,
          robotsTxt(indexable ? (origins.canonicalOrigin ?? origins.publicOrigins[0] ?? null) : null),
          releaseId,
          headOnly,
        );
        return;
      }

      // GET|HEAD /sitemap.xml -> dynamically generated from the entry's public
      // origins (canonical origin first, else the first public origin) when the
      // root page is indexable; excludes pages declaring robots noindex.
      if (pathname === '/sitemap.xml') {
        if (rejectUnacceptable(res, acceptHeader, 'application/xml', headOnly)) return;
        const origins = originsOf(resolution);
        const indexArtifact = byRole.get('index-html');
        const indexable =
          indexArtifact !== undefined && !htmlDeclaresNoIndex(await loadVerifiedArtifact(state, indexArtifact.digest));
        sendPublicXml(
          res,
          200,
          sitemapXml(indexable ? (origins.canonicalOrigin ?? origins.publicOrigins[0] ?? null) : null),
          releaseId,
          headOnly,
        );
        return;
      }

      // GET /_aiapp/health -> readiness probe: the serving tuple plus the
      // advisory observations and phased gate status for THIS release (empty
      // when no observer is configured or nothing is active; strictly GET-only,
      // never HEAD, and never cacheable — the verdict is per-request state).
      if (pathname === '/_aiapp/health') {
        if (method === 'GET') {
          res.setHeader('cache-control', 'no-store');
          if (rejectUnacceptable(res, acceptHeader, 'application/json', headOnly)) return;
          if (advisoryResult.kind === 'invalid') {
            sendJson(
              res,
              503,
              {
                status: 'unhealthy',
                appId: resolution.appId,
                environment: resolution.environment,
                releaseId: resolution.releaseId,
                error: advisoryResult.reason,
                advisories: [],
                advisoryDrainTelemetry: drainTelemetryOf(state, []),
              },
              releaseId,
            );
          } else {
            const gate = evaluateAdvisoryGate(advisoryResult.observations);
            sendJson(res, 200, healthPayload(state, resolution, advisoryResult.observations, gate), releaseId);
          }
        } else {
          sendEmpty(res, 404);
        }
        return;
      }

      // GET /_aiapp/stats -> kernel counters (internal diagnostics; strictly GET-only, never HEAD)
      if (pathname === '/_aiapp/stats') {
        if (method === 'GET') {
          res.setHeader('cache-control', 'no-store');
          if (rejectUnacceptable(res, acceptHeader, 'application/json', headOnly)) return;
          sendJson(res, 200, aggregateStats(state), releaseId);
        } else {
          sendEmpty(res, 404);
        }
        return;
      }

      // GET|HEAD <publicPages[].path> -> author-selected static public page artifact
      // (purely static, never constructs HostExecutor or dispatches host calls;
      // only serves paths explicitly declared in the active release's
      // lock.publicPages paired with a matching public-page:<path> HTML artifact).
      const publicPage = resolvePublicPage(lock, pathname, byRole);
      if (publicPage.status === 'matched') {
        if (rejectUnacceptable(res, acceptHeader, 'text/html', headOnly)) return;
        const body = await loadVerifiedArtifact(state, publicPage.artifactDigest);
        const pageRefusal = staticFaceRevocationRefusal(state, origin, resolution);
        if (pageRefusal !== null) {
          answerStaticRevocationRefusal(res, pageRefusal, headOnly);
          return;
        }
        const extra = buildPublicHtmlHeaders(
          canonicalLinkHeader(originsOf(resolution), publicPage.path),
          serverTimingHeader(releaseId, hostInterfaceVersion),
        );
        applyFrameEmbeddingHeaders(res, frameAncestorsCsp(state.frameEmbeddingPolicy, publicPage.path));
        sendPublicBytes(res, 200, body, 'text/html; charset=utf-8', releaseId, extra, headOnly, ifNoneMatch, ifMatch, rangeHeader, ifRange);
        return;
      }
      if (publicPage.status === 'invalid-lock') {
        process.stderr.write(`${publicPage.reason} (release ${releaseId})\n`);
        sendText(res, 500, 'aiapp-core: internal error\n', undefined, headOnly);
        return;
      }
      sendEmpty(res, 404);
      return;
    }

    if (method === 'POST') {
      // POST /_aiapp/demo-session -> explicit loopback-only demo session minting
      if (pathname === '/_aiapp/demo-session') {
        if (state.demoSessionUser === undefined || !state.isLoopback) {
          sendEmpty(res, 404);
          return;
        }
        const demoCrossSite = crossSiteWriteRefusal(req, origin);
        if (demoCrossSite !== null) {
          sendJsonError(res, 403, demoCrossSite);
          return;
        }
        if (hasDuplicateContentType(req)) {
          sendDuplicateHeader(res, 'content-type');
          return;
        }
        try {
          parseContentLengthHeader(
            Object.hasOwn(req.headers, 'content-length') ? req.headers['content-length'] : undefined,
          );
        } catch (err) {
          sendJsonError(res, 400, describeError(err));
          return;
        }
        if (rejectUnacceptable(res, acceptHeader, 'application/json', headOnly)) return;
        const bodyResult = await readJsonRequestBody(req, res, state.maxHostBodyBytes);
        if (!bodyResult.ok) return;
        res.setHeader('cache-control', 'no-store');
        const token = mintSyntheticSessionToken(state.demoSessionUser, state.syntheticAuthSecret);
        const isSecureTransport =
          ('encrypted' in req.socket && req.socket.encrypted === true) ||
          rawHeaderValue(req, 'x-forwarded-proto')?.trim().toLowerCase() === 'https';
        const secureAttr = isSecureTransport ? '; Secure' : '';
        sendJson(
          res,
          200,
          { ok: true, userId: state.demoSessionUser.id },
          releaseId,
          {
            'set-cookie': `aiapp_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax${secureAttr}`,
          },
        );
        return;
      }

      // POST /service/<alias> -> managed cross-app service dispatch
      const serviceMatch = /^\/service\/([^/]+)$/.exec(pathname);
      if (serviceMatch !== null) {
        const alias = decodePathSegmentStrict(serviceMatch[1] ?? '');
        if (alias === null) {
          sendEmpty(res, 404);
          return;
        }
        // Any /service/<alias> response is per-dispatch and never cacheable,
        // mirroring the /host/* namespace posture.
        res.setHeader('cache-control', 'no-store');
        if (canaryKeyParsed.kind === 'invalid') {
          sendJsonError(res, 400, canaryKeyParsed.reason);
          return;
        }
        if (rejectUnacceptable(res, acceptHeader, 'application/json', headOnly)) return;
        await handleServiceDispatch(state, req, res, origin, resolution, alias, advisoryResult);
        return;
      }

      // POST /host/<service> -> host dispatch (entry verification already passed above;
      // cache-control: no-store was already pinned for the whole /host/* namespace)
      if (hostMatch === null || service === undefined || service.length === 0) {
        sendEmpty(res, 404);
        return;
      }
      if (canaryKeyParsed.kind === 'invalid') {
        sendJsonError(res, 400, canaryKeyParsed.reason);
        return;
      }
      const hostArtifact = byRole.get('host-module');

      // Identity first: a session carrying a releaseId/generation binding is
      // adjudicated by the session gate BEFORE the public page markers are
      // consulted (the markers never substitute for identity).
      const verifiedUser = await extractVerifiedSessionUser(state, req);
      if (verifiedUser !== null) {
        const bindingRefusal = sessionReleaseRefusal(
          state,
          verifiedUser,
          releaseId,
          resolution.appId,
          resolution.environment,
        );
        if (bindingRefusal !== null) {
          forgetActiveSession(state, verifiedUser.id);
          sendJsonError(res, 401, bindingRefusal);
          return;
        }
        recordActiveSession(state, verifiedUser.id, verifiedUser.releaseId ?? releaseId);
      }
      const claimedScopes = claimedScopesRefusal(verifiedUser, req);
      if (claimedScopes !== null) {
        sendJsonError(res, 403, claimedScopes);
        return;
      }
      const hostCrossSite = crossSiteWriteRefusal(req, origin);
      if (hostCrossSite !== null) {
        sendJsonError(res, 403, hostCrossSite);
        return;
      }

      // Legacy-page compatibility (fail closed, BEFORE any dispatch, never
      // auto-replayed). Absent markers skip the gate: header-less callers
      // (curl, tests, first-generation pages) keep the plain behavior.
      const pageRelease = rawHeaderValue(req, PAGE_RELEASE_HEADER);
      const pageGate = evaluateHostInterfaceGate({
        pageReleaseId: pageRelease,
        pageReleaseVerified:
          pageRelease === null
            ? null
            : verifyPageRelease(state.dbPath, pageRelease, resolution.appId, resolution.environment),
        claim: parseHostInterfaceClaim(headerValue(req, HOST_INTERFACE_HEADER)),
        currentHostInterfaceVersion: hostInterfaceVersion,
      });
      if (pageGate.gate === 'reload-required') {
        // The page names a release that is not a live release of this
        // App+environment, or claims an interface the current release no
        // longer provides: it can never become valid here — reload required.
        sendJson(res, 409, RELOAD_REQUIRED_BODY, releaseId);
        return;
      }

      // The current release does not provide a host export at all: the host
      // route simply does not exist on it (pre-existing behavior; every
      // legacy question that could be answered was answered above).
      if (hostArtifact === undefined) {
        sendEmpty(res, 404);
        return;
      }

      if (rejectUnacceptable(res, acceptHeader, 'application/json', headOnly)) return;

      const advisoryRefusal = advisoryDispatchRefusal(state, advisoryResult, releaseId);
      if (advisoryRefusal !== null) {
        sendJsonError(res, advisoryRefusal.status, advisoryRefusal.reason);
        return;
      }

      let serviceRevoked = resolution.hostDepsRevoked;
      if (!serviceRevoked) {
        try {
          serviceRevoked = isAppServiceRevoked(
            state.dbPath,
            resolution.appId,
            resolution.environment,
            service,
            hostInterfaceVersion ?? 1,
          );
        } catch (err) {
          if (err instanceof CatalogUnavailableError) {
            counters.unavailable += 1;
            sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' });
          } else {
            process.stderr.write(`aiapp-core: app service revocation check failed: ${describeError(err)}\n`);
            sendText(res, 500, 'aiapp-core: internal error\n');
          }
          return;
        }
      }
      if (serviceRevoked) {
        sendDispatchErrorEnvelope(res, 410, 'host_service_revoked');
        return;
      }

      const bodyResult = await readJsonRequestBody(req, res, state.maxHostBodyBytes);
      if (!bodyResult.ok) return;
      const input = bodyResult.value;

      // The pre-body revocation gates ran before the awaited body read; a
      // revocation committed inside that window refuses here instead of
      // dispatching (Face A: revocation takes effect within the same request
      // window — no grace window opened by the body read).
      const dispatchRefusal = hostDispatchRevocationRefusal(
        state,
        origin,
        resolution,
        service,
        hostInterfaceVersion ?? 1,
      );
      if (dispatchRefusal !== null) {
        sendDispatchRevocationRefusal(res, dispatchRefusal);
        return;
      }

      const dshKernelErr = validateLockDshKernel(lock);
      if (dshKernelErr !== null) {
        sendJson(res, 500, { error: 'dsh_kernel_invalid', message: dshKernelErr });
        return;
      }

      // Executors are keyed by the dynamic worker id (host key), not by
      // release: the same host artifact + interface version is ONE executor
      // across releases (R1->R2 reuse); a new artifact/interface is a new
      // executor (fresh loader bind).
      const hostKey = computeExecutorHostKey({
        appId: resolution.appId,
        environment: resolution.environment,
        kernel: state.kernel,
        hostArtifactDigest: hostArtifact.digest,
        hostInterfaceVersion: hostInterfaceVersion ?? 1,
        ...(lock.dshKernel !== undefined
          ? { dshKernelDigest: lock.dshKernel.runtimeArtifactSha256 }
          : {}),
      });
      let executor = state.executors.get(hostKey);
      if (executor === undefined) {
        let quota: { declaration: PluginResourceQuota; ledger: QuotaLedger } | undefined;
        try {
          quota = pluginQuotaFor(state, resolution.appId, resolution.environment);
        } catch (err) {
          if (err instanceof ContractError) {
            process.stderr.write(`aiapp-core: resource quota declaration refused: ${describeError(err)}\n`);
            sendDispatchErrorEnvelope(res, 500, 'internal_error');
            return;
          }
          throw err;
        }
        executor = new HostExecutor({
          gateway: state.gateway,
          appId: resolution.appId,
          environment: resolution.environment,
          kernel: state.kernel,
          workDir: state.workDir,
          hostDigest: hostArtifact.digest,
          hostInterfaceVersion: hostInterfaceVersion ?? 1,
          dispatchTimeoutMs: state.hostDispatchTimeoutMs,
          ...(quota !== undefined ? { quota } : {}),
          ...(lock.dshKernel !== undefined ? { dshKernelPin: lock.dshKernel } : {}),
        });
        state.executors.set(hostKey, executor);
      }

      state.inFlightDispatches += 1;
      try {
        await state.onBeforeHostDispatch?.({ releaseId, hostKey, service });

        const callContext: HostCallContext = {
          user: verifiedUser === null ? null : { ...verifiedUser, scopes: [...verifiedUser.scopes] },
          caller: null,
          provider: {
            appId: resolution.appId,
            environment: resolution.environment,
            releaseId,
          },
        };

        try {
          const result = await executor.dispatch(
            service,
            input,
            releaseId,
            callContext,
            lock.dshKernel,
          );
          noteLastDispatch(state, hostKey, executor, {
            executingAppId: resolution.appId,
            pageReleaseId: pageRelease,
          });
          sendJson(res, 200, result, releaseId, undefined, false, state.maxHostResponseBytes);
        } catch (err) {
          noteLastDispatch(state, hostKey, executor, {
            executingAppId: resolution.appId,
            pageReleaseId: pageRelease,
          });
          answerDispatchFailureEnvelope(res, err, releaseId);
        }
      } finally {
        state.inFlightDispatches -= 1;
      }
      return;
    }

    sendEmpty(res, 404);
  } catch (err) {
    // Artifact read failures and other unexpected errors on the verified path.
    process.stderr.write(`aiapp-core: request handler error: ${describeError(err)}\n`);
    if (!res.writableEnded) {
      if (res.headersSent) {
        res.destroy();
      } else {
        sendText(res, 500, 'aiapp-core: internal error\n', undefined, headOnly);
      }
    }
  }
}

type AdvisoryObservationResult =
  | { readonly kind: 'ok'; readonly observations: AdvisoryObservation[] }
  | { readonly kind: 'invalid'; readonly reason: string };

/**
 * Judge the request's advisory subject through the trusted observer and parse
 * its output at the boundary. If the observer throws, log and treat as empty
 * so observability never breaks static pages; if the observer returns a
 * malformed payload, surface `invalid` so dispatch and health fail closed.
 */
function observeAdvisories(
  state: RuntimeState,
  resolution: Extract<EntryResolution, { status: 'ok' }>,
  req: IncomingMessage,
  lock: CompositionLock,
  canaryKey: string | null,
): AdvisoryObservationResult {
  const observer = state.findAdvisories;
  if (observer === undefined) return { kind: 'ok', observations: [] };
  const subject: AdvisorySubjectRef = {
    appId: resolution.appId,
    environment: resolution.environment,
    releaseId: resolution.releaseId,
    pageReleaseId: headerValue(req, PAGE_RELEASE_HEADER),
    referencedExports: referencedExportsOf(lock),
    ...(canaryKey === null ? {} : { canaryKey }),
  };
  let raw: unknown;
  try {
    raw = observer(subject);
  } catch (err) {
    process.stderr.write(`aiapp-core: advisory observer failed: ${describeError(err)}\n`);
    return { kind: 'ok', observations: [] };
  }
  try {
    return { kind: 'ok', observations: parseAdvisoryObservations(raw) };
  } catch (err) {
    const reason = describeError(err);
    process.stderr.write(`aiapp-core: advisory observer returned invalid payload: ${reason}\n`);
    return { kind: 'invalid', reason };
  }
}

function forgetActiveSession(state: RuntimeState, userId: string): void {
  state.activeSessionIds.delete(userId);
  for (const [relId, users] of state.activeSessionsByReleaseId) {
    users.delete(userId);
    if (users.size === 0) state.activeSessionsByReleaseId.delete(relId);
  }
}

function recordActiveSession(state: RuntimeState, userId: string, releaseId: string): void {
  forgetActiveSession(state, userId);
  if (state.activeSessionIds.size >= MAX_TRACKED_ACTIVE_SESSIONS) {
    const oldest = state.activeSessionIds.values().next().value;
    if (oldest !== undefined) forgetActiveSession(state, oldest);
  }
  state.activeSessionIds.add(userId);
  let users = state.activeSessionsByReleaseId.get(releaseId);
  if (users === undefined) {
    users = new Set<string>();
    state.activeSessionsByReleaseId.set(releaseId, users);
  }
  users.add(userId);
}

function recordBlockedRelease(state: RuntimeState, releaseId: string): void {
  const current = state.advisoryBlockedByReleaseId.get(releaseId);
  if (current === undefined && state.advisoryBlockedByReleaseId.size >= MAX_TRACKED_BLOCKED_RELEASES) {
    const oldest = state.advisoryBlockedByReleaseId.keys().next().value;
    if (oldest !== undefined) state.advisoryBlockedByReleaseId.delete(oldest);
  }
  state.advisoryBlockedByReleaseId.set(releaseId, (current ?? 0) + 1);
}

function drainTelemetryOf(state: RuntimeState, observations: readonly AdvisoryObservation[]) {
  const activeSessionsByReleaseId: Record<string, number> = {};
  for (const [relId, users] of state.activeSessionsByReleaseId) {
    if (users.size > 0) activeSessionsByReleaseId[relId] = users.size;
  }
  return buildAdvisoryDrainTelemetry({
    activeSessions: Math.max(state.activeSessionIds.size, state.inFlightDispatches),
    blockedRequests: state.advisoryDrainCounts,
    observations,
    blockedByReleaseId: Object.fromEntries(state.advisoryBlockedByReleaseId),
    activeSessionsByReleaseId,
  });
}

function advisoryDispatchRefusal(
  state: RuntimeState,
  result: AdvisoryObservationResult,
  releaseId: string,
): { readonly status: 410 | 503; readonly reason: string } | null {
  if (result.kind === 'invalid') {
    state.advisoryDrainCounts.total += 1;
    state.advisoryDrainCounts.invalidPayload += 1;
    recordBlockedRelease(state, releaseId);
    return { status: 503, reason: `advisory gate unavailable: ${result.reason}` };
  }
  const verdict = evaluateAdvisoryGate(result.observations);
  if (verdict.gate === 'block') {
    state.advisoryDrainCounts.total += 1;
    recordBlockedRelease(state, releaseId);
    if (verdict.status === 503) {
      state.advisoryDrainCounts.invalidPayload += 1;
    } else {
      switch (verdict.action) {
        case 'block':
          state.advisoryDrainCounts.forcedExit += 1;
          break;
        case 'stop-new-references':
          state.advisoryDrainCounts.stopNewReferences += 1;
          break;
        case 'stop-running':
          state.advisoryDrainCounts.stopRunning += 1;
          break;
        default: {
          const _exhaustive: never = verdict.action;
          return _exhaustive;
        }
      }
    }
    return { status: verdict.status, reason: verdict.reason };
  }
  return null;
}

/** The readiness-probe payload: the serving tuple plus its advisory observations and drain telemetry. */
function healthPayload(
  state: RuntimeState,
  resolution: Extract<EntryResolution, { status: 'ok' }>,
  advisories: readonly AdvisoryObservation[],
  gate: AdvisoryGateVerdict,
): Record<string, unknown> {
  return {
    status: gate.gate === 'block' ? 'blocked' : 'ok',
    appId: resolution.appId,
    environment: resolution.environment,
    releaseId: resolution.releaseId,
    advisories: advisories.map((match) => ({
      advisoryId: match.advisoryId,
      kind: match.kind,
      impact: match.impact,
      action: match.action,
      ...(match.canaryPercent === undefined ? {} : { canaryPercent: match.canaryPercent }),
    })),
    advisoryDrainTelemetry: drainTelemetryOf(state, advisories),
  };
}

function parseCanaryKey(
  raw: string | null,
): { readonly kind: 'absent' } | { readonly kind: 'ok'; readonly value: string } | { readonly kind: 'invalid'; readonly reason: string } {
  if (raw === null) return { kind: 'absent' };
  if (raw.trim().length === 0) {
    return { kind: 'invalid', reason: 'invalid x-aiapp-canary-key: must not be empty or whitespace' };
  }
  if (raw.length > 256) {
    return { kind: 'invalid', reason: 'invalid x-aiapp-canary-key: exceeds 256 character limit' };
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { kind: 'invalid', reason: 'invalid x-aiapp-canary-key: contains control characters' };
  }
  if (raw.includes(',')) {
    return { kind: 'invalid', reason: 'invalid x-aiapp-canary-key: duplicate or comma-separated values are not allowed' };
  }
  return { kind: 'ok', value: raw };
}

/** Raw header value of `name` (comma-joined if repeated, preserving empty string), or null when absent. */
function rawHeaderValue(req: IncomingMessage, name: string): string | null {
  const key = name.toLowerCase();
  const value = Object.hasOwn(req.headers, key) ? req.headers[key] : undefined;
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : null;
}

/** First header value of `name`, or null when absent/empty. */
function headerValue(req: IncomingMessage, name: string): string | null {
  const key = name.toLowerCase();
  const value = Object.hasOwn(req.headers, key) ? req.headers[key] : undefined;
  if (Array.isArray(value)) return value.length > 0 ? (value[0] ?? null) : null;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Extract a named cookie value from a Cookie header, or null if absent, duplicated, or malformed. */
const MAX_PATH_SEGMENT_DECODE_ROUNDS = 4;

export function decodePathSegmentStrict(raw: string): string | null {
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

export function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (cookieHeader === null || cookieHeader.length === 0 || name.length === 0) return null;
  if (CONTROL_CHAR_RE.test(cookieHeader)) return null;
  let found: string | null = null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      if (part.trim() === name) return null;
      continue;
    }
    const key = part.slice(0, eqIdx).trim();
    if (key !== name) continue;
    if (found !== null) return null;
    const rawVal = part.slice(eqIdx + 1).trim();
    if (rawVal.length === 0) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawVal);
    } catch {
      return null;
    }
    if (CONTROL_CHAR_RE.test(decoded)) return null;
    found = decoded;
  }
  return found;
}

/**
 * The catalog's current `release_generation` for (appId, environment), read on
 * a fresh read-only connection. Null on any missing row or read failure: the
 * caller then refuses generation-bound sessions (fail closed, never guess).
 */
function activeReleaseGeneration(dbPath: string, appId: string, environment: string): number | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const row = db
      .prepare('SELECT release_generation AS generation FROM app_environments WHERE app_id = ? AND environment = ?')
      .get(appId, environment);
    if (row === undefined) return null;
    const raw: unknown = row['generation'];
    if (typeof raw !== 'number' && typeof raw !== 'bigint') return null;
    const generation = Number(raw);
    return Number.isSafeInteger(generation) && generation >= 0 ? generation : null;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
    }
  }
}

/**
 * The 401 reason when `user` carries a releaseId/generation binding that does
 * not match the request's resolved release, or null when the session passes.
 * Unbound sessions (neither field present) always return null and never touch
 * the catalog, so the legacy path keeps its exact prior behavior.
 */
function sessionReleaseRefusal(
  state: RuntimeState,
  user: SyntheticUser,
  releaseId: string,
  appId: string,
  environment: string,
): string | null {
  if (user.releaseId === undefined && user.generation === undefined) return null;
  const generation =
    user.generation !== undefined ? activeReleaseGeneration(state.dbPath, appId, environment) : null;
  const verdict = checkSessionReleaseBinding(user, { releaseId, generation });
  return verdict.status === 'mismatch' ? verdict.reason : null;
}

/**
 * The single identity-resolution seam shared by BOTH host dispatch entries
 * (direct `POST /host/<service>` and managed alias `POST /service/<alias>`).
 *
 * With a configured `verifySession` (trusted startup option, same trust tier
 * as `resolveEntry`), it is authoritative and awaited: its returned user is
 * the request's verified caller, and a `null` return means guest — there is
 * deliberately NO fallback to the synthetic-token or demo paths, because an
 * external verification mechanism that did not positively verify the caller
 * (not verified / errored / revoked) grants no identity. A thrown error is
 * "verification unavailable": handled exactly like `null`, never crashing the
 * serving process, with error detail written to the server log only (never
 * echoed to the browser).
 *
 * Without `verifySession`, behavior is byte-for-byte unchanged: HMAC-signed
 * synthetic session tokens (`x-aiapp-session` header, else `aiapp_session`
 * cookie) are verified against `syntheticAuthSecret`.
 */
function hasValidAuthorizationShape(req: IncomingMessage): boolean {
  const counts = rawHeaderNameCounts(req);
  if ((counts.get('authorization') ?? 0) > 1) return false;
  if (!Object.hasOwn(req.headers, 'authorization')) return true;
  const raw = rawHeaderValue(req, 'authorization');
  if (raw === null || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) {
    const lower = trimmed.toLowerCase();
    return lower !== 'bearer' && lower !== 'basic';
  }
  const scheme = trimmed.slice(0, spaceIdx).toLowerCase();
  const credentials = trimmed.slice(spaceIdx + 1).trim();
  if ((scheme === 'bearer' || scheme === 'basic') && credentials.length === 0) return false;
  return true;
}

async function extractVerifiedSessionUser(state: RuntimeState, req: IncomingMessage): Promise<SyntheticUser | null> {
  if (!hasValidAuthorizationShape(req)) return null;
  if (state.verifySession !== undefined) {
    try {
      return await state.verifySession(req);
    } catch (err) {
      process.stderr.write(
        `aiapp-core: verifySession rejected the request (verification unavailable): ${describeError(err)}\n`,
      );
      return null;
    }
  }
  if (Object.hasOwn(req.headers, 'x-aiapp-session')) {
    if ((rawHeaderNameCounts(req).get('x-aiapp-session') ?? 0) > 1) return null;
    const rawSession = rawHeaderValue(req, 'x-aiapp-session');
    if (rawSession === null || rawSession.trim().length === 0 || CONTROL_CHAR_RE.test(rawSession)) {
      return null;
    }
    return verifySyntheticSessionToken(rawSession, state.syntheticAuthSecret);
  }
  const sessionToken = parseCookieValue(headerValue(req, 'cookie'), 'aiapp_session');
  return sessionToken === null ? null : verifySyntheticSessionToken(sessionToken, state.syntheticAuthSecret);
}

const CLAIMED_SCOPES_REFUSAL_INVALID = 'forbidden: x-aiapp-scopes is not a valid scopes claim';
const CLAIMED_SCOPES_REFUSAL_UNSUBSTANTIATED =
  'forbidden: x-aiapp-scopes cannot be substantiated without an authenticated session';
const CLAIMED_SCOPES_REFUSAL_MISMATCH = 'forbidden: x-aiapp-scopes do not match authenticated session scopes';

function scopeArraysEqualAsMultiset(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  for (let index = 0; index < sortedLeft.length; index += 1) {
    if (sortedLeft[index] !== sortedRight[index]) return false;
  }
  return true;
}

/**
 * The named refusal for a request-carried `x-aiapp-scopes` self-report, or
 * null when the request carries no such claim. The verified session's scopes
 * come only from the token/verifier; a self-reported claim must match that
 * verified truth exactly (as a multiset) or the write is refused before any
 * dispatch. Malformed evidence and duplicate header lines fail closed; a claim
 * without a verified session cannot be substantiated.
 */
function claimedScopesRefusal(user: SyntheticUser | null, req: IncomingMessage): string | null {
  if (!Object.hasOwn(req.headers, 'x-aiapp-scopes')) return null;
  if ((rawHeaderNameCounts(req).get('x-aiapp-scopes') ?? 0) > 1) return CLAIMED_SCOPES_REFUSAL_INVALID;
  const raw = rawHeaderValue(req, 'x-aiapp-scopes');
  let parsed: unknown;
  try {
    parsed = parseSafeJson(raw ?? '');
  } catch {
    return CLAIMED_SCOPES_REFUSAL_INVALID;
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    return CLAIMED_SCOPES_REFUSAL_INVALID;
  }
  if (user === null) return CLAIMED_SCOPES_REFUSAL_UNSUBSTANTIATED;
  if (!scopeArraysEqualAsMultiset(user.scopes, parsed)) return CLAIMED_SCOPES_REFUSAL_MISMATCH;
  return null;
}

const CROSS_SITE_REFUSAL_MISMATCH = 'forbidden: cross-site write refused (origin mismatch)';
const CROSS_SITE_REFUSAL_FETCH_SITE = 'forbidden: cross-site write refused (sec-fetch-site: cross-site)';
const CROSS_SITE_REFUSAL_MISSING_ORIGIN = 'forbidden: cross-site write refused (missing origin)';

/**
 * The cross-site boundary of one write face: the request's own origin is the
 * exact `http://<Host>` the entry was resolved under. A browser-marked write
 * (`sec-fetch-site` present) without any `origin` header is inconsistent
 * evidence (every browser write carries Origin) and fails closed;
 * `sec-fetch-site: cross-site` is a browser forbidden header, so it outranks a
 * forgeable same-origin `origin` value; a `origin` header that is not
 * byte-identical to the request's own origin (including `null` and
 * duplicate-joined values) is a mismatch. A header-less request is a
 * non-browser client and stays admitted.
 */
function crossSiteWriteRefusal(req: IncomingMessage, ownOrigin: string): string | null {
  const rawFetchSite = Object.hasOwn(req.headers, 'sec-fetch-site') ? rawHeaderValue(req, 'sec-fetch-site') : null;
  if (rawFetchSite !== null) {
    const tokens = rawFetchSite.split(',').map((token) => token.trim().toLowerCase());
    if (tokens.includes('cross-site')) {
      return CROSS_SITE_REFUSAL_FETCH_SITE;
    }
  }
  const requestOrigin = Object.hasOwn(req.headers, 'origin') ? rawHeaderValue(req, 'origin') : null;
  if (requestOrigin === null) {
    return rawFetchSite !== null ? CROSS_SITE_REFUSAL_MISSING_ORIGIN : null;
  }
  return requestOrigin === ownOrigin ? null : CROSS_SITE_REFUSAL_MISMATCH;
}

/**
 * Handle `POST /service/<alias>`: controlled cross-app host dispatch.
 * Caller entry/release/static-deps have already been verified by `handleRequest`.
 * Identity comes from the SAME single seam as direct `/host/*` dispatch
 * (`extractVerifiedSessionUser`): an injected `verifySession` when configured,
 * otherwise the HMAC-signed synthetic session token (`x-aiapp-session` or
 * `aiapp_session` cookie) — never from Origin/Referer/x-aiapp-user self-reports.
 */
async function handleServiceDispatch(
  state: RuntimeState,
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  resolution: Extract<EntryResolution, { status: 'ok' }>,
  alias: string,
  advisoryResult: AdvisoryObservationResult,
): Promise<void> {
  const { releaseId, lock } = resolution;

  // Identity first, same seam and same precedence as `/host/*`: a session
  // carrying a releaseId/generation binding gets the session gate verdict
  // before the public page markers are consulted.
  const user = await extractVerifiedSessionUser(state, req);
  if (user !== null) {
    const bindingRefusal = sessionReleaseRefusal(state, user, releaseId, resolution.appId, resolution.environment);
    if (bindingRefusal !== null) {
      forgetActiveSession(state, user.id);
      sendJsonError(res, 401, bindingRefusal);
      return;
    }
    recordActiveSession(state, user.id, user.releaseId ?? releaseId);
  }

  // Legacy-page compatibility (fail closed, BEFORE any dispatch): the claimed
  // page release must be a live release of this App+environment, and its
  // markers must match the interface the current release still provides.
  // A session-less request with stale markers walks this gate before the
  // mandatory service auth below.
  const pageRelease = rawHeaderValue(req, PAGE_RELEASE_HEADER);
  const resolvedPage =
    pageRelease === null
      ? null
      : resolvePageReleaseLock(state.dbPath, pageRelease, resolution.appId, resolution.environment);
  const pageGate = evaluateHostInterfaceGate({
    pageReleaseId: pageRelease,
    pageReleaseVerified: resolvedPage === null ? null : resolvedPage.ok,
    claim: parseHostInterfaceClaim(headerValue(req, HOST_INTERFACE_HEADER)),
    currentHostInterfaceVersion: lockHostInterfaceVersion(lock),
  });
  if (pageGate.gate === 'reload-required') {
    sendJson(res, 409, RELOAD_REQUIRED_BODY, releaseId);
    return;
  }
  const pageLock: CompositionLock | null = resolvedPage !== null && resolvedPage.ok ? resolvedPage.lock : null;

  const serviceRef = lock.serviceRefs?.find((item) => item.alias === alias);
  if (pageLock !== null) {
    const pageRef = pageLock.serviceRefs?.find((item) => item.alias === alias);
    if (
      (pageRef !== undefined || serviceRef !== undefined) &&
      (pageRef === undefined ||
        serviceRef === undefined ||
        pageRef.providerAppId !== serviceRef.providerAppId ||
        pageRef.exportName !== serviceRef.exportName ||
        pageRef.interfaceVersion !== serviceRef.interfaceVersion)
    ) {
      sendJson(res, 409, RELOAD_REQUIRED_BODY, releaseId);
      return;
    }
  }

  if (serviceRef === undefined) {
    sendDispatchErrorEnvelope(res, 404, 'service_ref_not_found');
    return;
  }

  if (user === null) {
    sendJsonError(res, 401, 'unauthorized: missing or invalid synthetic session');
    return;
  }

  const claimedUser = headerValue(req, 'x-aiapp-user');
  if (claimedUser !== null && claimedUser !== user.id) {
    sendJsonError(res, 403, 'forbidden: x-aiapp-user does not match authenticated session user');
    return;
  }
  const claimedUserId = headerValue(req, 'x-aiapp-user-id');
  if (claimedUserId !== null && claimedUserId !== user.id) {
    sendJsonError(res, 403, 'forbidden: x-aiapp-user-id does not match authenticated session user');
    return;
  }
  const claimedScopes = claimedScopesRefusal(user, req);
  if (claimedScopes !== null) {
    sendJsonError(res, 403, claimedScopes);
    return;
  }
  const serviceCrossSite = crossSiteWriteRefusal(req, origin);
  if (serviceCrossSite !== null) {
    sendJsonError(res, 403, serviceCrossSite);
    return;
  }

  const advisoryRefusal = advisoryDispatchRefusal(state, advisoryResult, releaseId);
  if (advisoryRefusal !== null) {
    sendJsonError(res, advisoryRefusal.status, advisoryRefusal.reason);
    return;
  }

  let managed: ManagedServiceResolution;
  try {
    managed = resolveManagedService(state.dbPath, {
      providerAppId: serviceRef.providerAppId,
      environment: resolution.environment,
      exportName: serviceRef.exportName,
      interfaceVersion: serviceRef.interfaceVersion,
    });
  } catch (err) {
    if (err instanceof CatalogUnavailableError) {
      state.counters.unavailable += 1;
      sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' });
    } else {
      process.stderr.write(`aiapp-core: managed service resolution failed: ${describeError(err)}\n`);
      sendText(res, 500, 'aiapp-core: internal error\n');
    }
    return;
  }

  if (managed.status === 'revoked') {
    sendDispatchErrorEnvelope(res, 410, 'managed_service_revoked');
    return;
  }
  if (managed.status === 'not-found') {
    sendDispatchErrorEnvelope(res, 404, 'managed_service_not_found');
    return;
  }
  if (managed.status === 'incompatible') {
    sendDispatchErrorEnvelope(res, 409, 'managed_service_interface_incompatible');
    return;
  }

  const bodyResult = await readJsonRequestBody(req, res, state.maxHostBodyBytes);
  if (!bodyResult.ok) return;
  const input = bodyResult.value;

  // Same Face A closure as `/host/*`: the caller entry/release gates and the
  // provider service resolution ran before the awaited body read, so a
  // revocation committed inside the window refuses here instead of dispatching.
  const callerRefusal = entryReleaseRevocationRefusal(state, origin, resolution.appId, resolution.environment, releaseId);
  if (callerRefusal !== null) {
    sendDispatchRevocationRefusal(res, callerRefusal);
    return;
  }
  let managedFresh: ManagedServiceResolution;
  try {
    managedFresh = resolveManagedService(state.dbPath, {
      providerAppId: serviceRef.providerAppId,
      environment: resolution.environment,
      exportName: serviceRef.exportName,
      interfaceVersion: serviceRef.interfaceVersion,
    });
  } catch (err) {
    if (err instanceof CatalogUnavailableError) {
      state.counters.unavailable += 1;
      sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' });
    } else {
      process.stderr.write(`aiapp-core: managed service re-resolution failed: ${describeError(err)}\n`);
      sendText(res, 500, 'aiapp-core: internal error\n');
    }
    return;
  }
  if (managedFresh.status === 'revoked') {
    sendDispatchErrorEnvelope(res, 410, 'managed_service_revoked');
    return;
  }
  if (managedFresh.status === 'not-found') {
    sendDispatchErrorEnvelope(res, 404, 'managed_service_not_found');
    return;
  }
  if (managedFresh.status === 'incompatible') {
    sendDispatchErrorEnvelope(res, 409, 'managed_service_interface_incompatible');
    return;
  }
  if (!verifyPageRelease(state.dbPath, managed.releaseId, managed.providerAppId, managed.environment)) {
    sendDispatchErrorEnvelope(res, 410, 'managed_service_revoked');
    return;
  }

  const dshKernelErr = validateLockDshKernel(managed.lock);
  if (dshKernelErr !== null) {
    sendJson(res, 500, { error: 'dsh_kernel_invalid', message: dshKernelErr });
    return;
  }

  const providerHostKey = computeExecutorHostKey({
    appId: managed.providerAppId,
    environment: managed.environment,
    kernel: state.kernel,
    hostArtifactDigest: managed.hostDigest,
    hostInterfaceVersion: managed.hostInterfaceVersion,
    ...(managed.lock.dshKernel !== undefined
      ? { dshKernelDigest: managed.lock.dshKernel.runtimeArtifactSha256 }
      : {}),
  });
  let executor = state.executors.get(providerHostKey);
  if (executor === undefined) {
    let quota: { declaration: PluginResourceQuota; ledger: QuotaLedger } | undefined;
    try {
      quota = pluginQuotaFor(state, managed.providerAppId, managed.environment);
    } catch (err) {
      if (err instanceof ContractError) {
        process.stderr.write(`aiapp-core: resource quota declaration refused: ${describeError(err)}\n`);
        sendDispatchErrorEnvelope(res, 500, 'internal_error');
        return;
      }
      throw err;
    }
    executor = new HostExecutor({
      gateway: state.gateway,
      appId: managed.providerAppId,
      environment: managed.environment,
      kernel: state.kernel,
      workDir: state.workDir,
      hostDigest: managed.hostDigest,
      hostInterfaceVersion: managed.hostInterfaceVersion,
      ...(quota !== undefined ? { quota } : {}),
      ...(managed.lock.dshKernel !== undefined ? { dshKernelPin: managed.lock.dshKernel } : {}),
    });
    state.executors.set(providerHostKey, executor);
  }

  const callContext: HostCallContext = {
    user: { ...user, scopes: [...user.scopes] },
    caller: {
      appId: resolution.appId,
      environment: resolution.environment,
      releaseId,
    },
    provider: {
      appId: managed.providerAppId,
      environment: managed.environment,
      releaseId: managed.releaseId,
    },
  };

  state.inFlightDispatches += 1;
  try {
    try {
      const result = await executor.dispatch(
        serviceRef.exportName,
        input,
        managed.releaseId,
        callContext,
        managed.lock.dshKernel,
      );
      noteLastDispatch(state, providerHostKey, executor, {
        executingAppId: managed.providerAppId,
        pageReleaseId: pageRelease,
      });
      state.serviceDispatches += 1;
      state.lastServiceDispatch = {
        alias,
        providerAppId: managed.providerAppId,
        providerReleaseId: managed.releaseId,
        callerReleaseId: releaseId,
        pageReleaseId: pageRelease,
        status: 200,
        runtime: 'workerd',
        hostKey: providerHostKey,
      };
      sendJson(res, 200, result, releaseId, {
        'x-aiapp-provider-release': managed.releaseId,
      }, false, state.maxHostResponseBytes);
    } catch (err) {
      noteLastDispatch(state, providerHostKey, executor, {
        executingAppId: managed.providerAppId,
        pageReleaseId: pageRelease,
      });
      const envelope = mapDispatchFailureToEnvelope(err);
      if (envelope.status === 404) {
        state.serviceDispatches += 1;
        state.lastServiceDispatch = {
          alias,
          providerAppId: managed.providerAppId,
          providerReleaseId: managed.releaseId,
          callerReleaseId: releaseId,
          pageReleaseId: pageRelease,
          status: 404,
          runtime: 'workerd',
          hostKey: providerHostKey,
        };
      }
      answerDispatchFailureEnvelope(res, err, releaseId, 'managed service dispatch failed');
    }
  } finally {
    state.inFlightDispatches -= 1;
  }
}

/**
 * Read artifact bytes by digest. Only reachable after a successful entry check,
 * so the cache can never serve bytes for an unverified request.
 */
async function loadVerifiedArtifact(state: RuntimeState, digest: Digest): Promise<Buffer> {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`aiapp-core: invalid artifact digest format: ${String(digest)}`);
  }
  const cached = state.artifactCache.get(digest);
  if (cached !== undefined) return cached;
  const artifactPath = path.join(state.workDir, 'artifacts', stripDigestPrefix(digest));
  let bytes: Buffer;
  try {
    bytes = await readFile(artifactPath);
  } catch (err) {
    const code = err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string'
      ? (err as NodeJS.ErrnoException).code
      : 'unreadable';
    throw new Error(`aiapp-core: artifact ${digest} unreadable from the artifact store (fs error ${code})`);
  }
  const actualDigest = digestOf(bytes);
  if (actualDigest !== digest) {
    throw new Error(`aiapp-core: artifact digest mismatch for ${digest} (got ${actualDigest})`);
  }
  state.artifactCache.set(digest, bytes);
  return bytes;
}

/** Thrown by `readBody` when the request body exceeds the configured byte cap. */
export class RequestBodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`request body exceeds the ${String(maxBytes)} byte limit`);
    this.name = 'RequestBodyTooLargeError';
  }
}

/** Thrown by `readBody` when `content-length` is negative, non-numeric, or duplicated. */
export class InvalidContentLengthError extends Error {
  constructor(raw: unknown) {
    super(`invalid content-length header: ${JSON.stringify(raw)}`);
    this.name = 'InvalidContentLengthError';
  }
}

/** Parse an optional `content-length` header fail-closed as a non-negative safe integer. */
export function parseContentLengthHeader(raw: string | string[] | undefined): number | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new InvalidContentLengthError(raw);
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidContentLengthError(raw);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new InvalidContentLengthError(raw);
  }
  return parsed;
}

export function readBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_HOST_BODY_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const hasTransferEncoding =
      Object.hasOwn(req.headers, 'transfer-encoding') && req.headers['transfer-encoding'] !== undefined;
    const rawContentLength = Object.hasOwn(req.headers, 'content-length')
      ? req.headers['content-length']
      : undefined;
    if (hasTransferEncoding && rawContentLength !== undefined) {
      reject(new InvalidContentLengthError('transfer-encoding with content-length'));
      return;
    }
    let declared: number | null;
    try {
      declared = parseContentLengthHeader(rawContentLength);
    } catch (err) {
      reject(err);
      return;
    }
    if (maxBytes !== undefined && declared !== null && declared > maxBytes) {
      reject(new RequestBodyTooLargeError(maxBytes));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('close', onClose);
      req.off('error', fail);
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        req.pause();
        fail(new RequestBodyTooLargeError(maxBytes));
        return;
      }
      if (declared !== null && total > declared) {
        req.pause();
        fail(new InvalidContentLengthError(`body exceeds declared ${String(declared)} bytes`));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (settled) return;
      if (declared !== null && total !== declared) {
        fail(
          new InvalidContentLengthError(
            `expected ${String(declared)} bytes, received ${String(total)}`,
          ),
        );
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };
    const onAborted = (): void => fail(new Error('request body stream aborted'));
    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(new Error('request body stream truncated'));
      }
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('close', onClose);
    req.on('error', fail);
  });
}

function describeError(err: unknown): string {
  return redactDiagnosticMessage(err instanceof Error ? err.message : String(err));
}

// Dispatch-time revocation re-verification (Face A)

/**
 * Stable discriminable error codes for the dispatch refusal envelopes
 * (`/host/*` and `/service/*`). The `error` field carries the code only —
 * never prose, never caller input, never internal paths — so the same error
 * class is byte-stable across instances; details go to stderr only.
 */
type DispatchErrorCode =
  | 'dispatch_entry_revoked'
  | 'serving_release_revoked'
  | 'host_dependencies_revoked'
  | 'host_service_revoked'
  | 'host_service_not_found'
  | 'host_dispatch_timeout'
  | 'quota_exceeded'
  | 'upstream_dispatch_error'
  | 'managed_service_revoked'
  | 'service_ref_not_found'
  | 'managed_service_not_found'
  | 'managed_service_interface_incompatible'
  | 'dsh_kernel_invalid'
  | 'internal_error';

/**
 * The explicit upstream error-code mapping for executor failures on the
 * dispatch faces (`/host/*` and `/service/<alias>`). Every failure class has a
 * deterministic (status, stable code) verdict; anything not named by the table
 * lands in the fail-closed safe bucket (`502 upstream_dispatch_error`) with
 * zero upstream body/message passthrough. The one passthrough exception is the
 * pinned 501 face (the loader answered 501 with a body — e.g.
 * `host_unsupported`), which forwards the loader's body verbatim.
 */
export type DispatchFailureEnvelope =
  | { readonly status: 404; readonly errorCode: 'host_service_not_found' }
  | { readonly status: 429; readonly errorCode: 'quota_exceeded' }
  | { readonly status: 504; readonly errorCode: 'host_dispatch_timeout' }
  | { readonly status: 501; readonly errorCode: null; readonly passthroughBodyText: string }
  | { readonly status: 502; readonly errorCode: 'upstream_dispatch_error' }
  | { readonly status: 500; readonly errorCode: 'internal_error' };

/** Map an executor dispatch failure onto its deterministic dispatch-face envelope. */
export function mapDispatchFailureToEnvelope(err: unknown): DispatchFailureEnvelope {
  if (err instanceof HostServiceNotFound) {
    return { status: 404, errorCode: 'host_service_not_found' };
  }
  if (err instanceof HostQuotaExceeded) {
    return { status: 429, errorCode: 'quota_exceeded' };
  }
  if (err instanceof HostDispatchTimeout) {
    return { status: 504, errorCode: 'host_dispatch_timeout' };
  }
  if (err instanceof HostDispatchFailed) {
    if (err.status === 501 && err.bodyText !== undefined) {
      return { status: 501, errorCode: null, passthroughBodyText: err.bodyText };
    }
    return { status: 502, errorCode: 'upstream_dispatch_error' };
  }
  return { status: 500, errorCode: 'internal_error' };
}

/** The verdict of the post-body dispatch re-verification. */
type DispatchRevocationRefusal =
  | { readonly status: 404 }
  | { readonly status: 410; readonly errorCode: DispatchErrorCode }
  | { readonly status: 500 }
  | { readonly status: 503 };

/** Deterministic dispatch-face error envelope: `{ error: <stable code> }`. */
function sendDispatchErrorEnvelope(res: ServerResponse, code: number, errorCode: DispatchErrorCode): void {
  sendJson(res, code, { error: errorCode });
}

/**
 * Answer one executor dispatch failure through the explicit mapping table:
 * stable-code envelope for every mapped class, pinned 501 passthrough when the
 * loader answered 501 with a body, stderr evidence (log face only, never the
 * response body) for every non-404 verdict.
 */
function answerDispatchFailureEnvelope(
  res: ServerResponse,
  err: unknown,
  releaseId: string,
  logPrefix = 'host dispatch failed',
): void {
  const envelope = mapDispatchFailureToEnvelope(err);
  if (envelope.status === 501) {
    sendJson(
      res,
      501,
      parseJsonSafe(envelope.passthroughBodyText, { error: describeError(err) }),
      releaseId,
    );
    return;
  }
  if (envelope.status !== 404) {
    process.stderr.write(`aiapp-core: ${logPrefix}: ${describeError(err)}\n`);
  }
  sendDispatchErrorEnvelope(res, envelope.status, envelope.errorCode);
}

/**
 * Answer a dispatch refusal response for a re-verification verdict, mirroring
 * the pre-gate answer shapes (503 catalog body with retry-after, real 404
 * empty, 500 text, deterministic code envelope otherwise).
 */
function sendDispatchRevocationRefusal(res: ServerResponse, refusal: DispatchRevocationRefusal): void {
  if (refusal.status === 503) {
    sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' });
    return;
  }
  if (refusal.status === 404) {
    sendEmpty(res, 404);
    return;
  }
  if (refusal.status === 500) {
    sendText(res, 500, 'aiapp-core: internal error\n');
    return;
  }
  sendDispatchErrorEnvelope(res, refusal.status, refusal.errorCode);
}

/**
 * Re-verify the entry and captured-release revocation facts immediately before
 * `executor.dispatch`. The awaited body read opens a window after the pre-body
 * gates: a control-plane revocation committed inside it must refuse the
 * dispatch (410) instead of executing it — revocation takes effect within the
 * same request window, with no cache grace. Read-only over fresh catalog
 * connections; refusals never re-route: a concurrent activation whose
 * captured release is still live keeps the one-request-one-release contract
 * (only a revoked entry or a revoked/missing captured release refuses).
 * Null when the dispatch may proceed.
 */
function entryReleaseRevocationRefusal(
  state: RuntimeState,
  origin: string,
  appId: string,
  environment: string,
  capturedReleaseId: string,
): DispatchRevocationRefusal | null {
  let fresh: EntryResolution;
  try {
    const entryResolver = state.resolveEntry ?? resolveActiveEntry;
    fresh = entryResolver(state.dbPath, origin);
  } catch (err) {
    if (err instanceof CatalogUnavailableError) {
      state.counters.unavailable += 1;
      return { status: 503 };
    }
    process.stderr.write(`aiapp-core: dispatch re-verification failed: ${describeError(err)}\n`);
    return { status: 500 };
  }
  if (fresh.status === 'not-found') {
    return { status: 404 };
  }
  if (fresh.status === 'revoked') {
    return { status: 410, errorCode: 'dispatch_entry_revoked' };
  }
  if (!verifyPageRelease(state.dbPath, capturedReleaseId, appId, environment)) {
    return { status: 410, errorCode: 'serving_release_revoked' };
  }
  if (fresh.releaseId === capturedReleaseId && fresh.hostDepsRevoked) {
    return { status: 410, errorCode: 'host_dependencies_revoked' };
  }
  return null;
}

/**
 * The `/host/<service>` post-body re-verification: entry/release facts plus a
 * fresh app-service revocation lookup (release-independent revocation table).
 */
function hostDispatchRevocationRefusal(
  state: RuntimeState,
  origin: string,
  resolution: Extract<EntryResolution, { status: 'ok' }>,
  service: string,
  hostInterfaceVersion: number,
): DispatchRevocationRefusal | null {
  const base = entryReleaseRevocationRefusal(state, origin, resolution.appId, resolution.environment, resolution.releaseId);
  if (base !== null) return base;
  try {
    if (isAppServiceRevoked(state.dbPath, resolution.appId, resolution.environment, service, hostInterfaceVersion)) {
      return { status: 410, errorCode: 'host_service_revoked' };
    }
  } catch (err) {
    if (err instanceof CatalogUnavailableError) {
      state.counters.unavailable += 1;
      return { status: 503 };
    }
    process.stderr.write(`aiapp-core: app service revocation check failed: ${describeError(err)}\n`);
    return { status: 500 };
  }
  return null;
}

/**
 * The static GET faces' mid-window re-verification. Every artifact-backed GET
 * answer waits on `loadVerifiedArtifact` (an async fs read) AFTER the entry
 * resolution at step 1 — the same window the POST faces close with
 * `hostDispatchRevocationRefusal`. A revocation committed inside that window
 * must refuse the answer (410) instead of serving past the commit: revocation
 * reaches every read face at the same moment, with no inter-face grace
 * difference. The refusal shapes mirror the step-1 entry answers byte for byte
 * so a mid-window refusal is indistinguishable from a pre-window one.
 */
function staticFaceRevocationRefusal(
  state: RuntimeState,
  origin: string,
  resolution: Extract<EntryResolution, { status: 'ok' }>,
): DispatchRevocationRefusal | null {
  return entryReleaseRevocationRefusal(state, origin, resolution.appId, resolution.environment, resolution.releaseId);
}

/** Answer a GET-face re-verification refusal exactly like the step-1 face would. */
function answerStaticRevocationRefusal(
  res: ServerResponse,
  refusal: DispatchRevocationRefusal,
  headOnly: boolean,
): void {
  if (refusal.status === 503) {
    sendText(res, 503, CATALOG_UNAVAILABLE_BODY, { 'retry-after': '1' }, headOnly);
    return;
  }
  if (refusal.status === 404) {
    sendEmpty(res, 404);
    return;
  }
  if (refusal.status === 500) {
    sendText(res, 500, 'aiapp-core: internal error\n', undefined, headOnly);
    return;
  }
  sendText(res, 410, 'aiapp-core: release revoked\n', undefined, headOnly);
}

export function parseJsonSafe(text: string, fallback: unknown): unknown {
  try {
    return parseSafeJson(text);
  } catch {
    return fallback;
  }
}

// JSON response helpers (internal GET /_aiapp/stats and POST routes)

/** String `code` property of an error-like value, or null (unknown boundary:
 * `'code' in` narrowing, never a cast). */
function errCodeOf(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || !('code' in err)) return null;
  const code: unknown = err.code;
  return typeof code === 'string' ? code : null;
}

/** Per-name occurrence counts of the RAW request header lines (req.headers
 * collapses duplicates and keeps only the first of several singletons, so
 * duplicate detection must read rawHeaders). */
function rawHeaderNameCounts(req: IncomingMessage): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = (req.rawHeaders[index] ?? '').toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/** The first X-Forwarded-* or Forwarded variant declared more than once, or null. */
function duplicatedForwardedHeaderName(req: IncomingMessage): string | null {
  for (const [name, count] of rawHeaderNameCounts(req)) {
    if (count > 1 && (name.startsWith('x-forwarded-') || name === 'forwarded')) return name;
  }
  return null;
}

function isValidPortNumber(raw: string): boolean {
  if (!/^\d+$/.test(raw)) return false;
  const port = Number(raw);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function isValidDnsHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (isIP(host) === 4) return true;
  const labels = host.split('.');
  return labels.every((label) => DNS_LABEL_RE.test(label));
}

export function isValidForwardedHost(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 260 || CONTROL_CHAR_RE.test(trimmed)) return false;
  if (/[\s,@/?#\\]/.test(trimmed)) return false;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return false;
    const ipPart = trimmed.slice(1, closeIdx);
    if (isIP(ipPart) !== 6) return false;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length === 0) return true;
    return rest.startsWith(':') && isValidPortNumber(rest.slice(1));
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1) {
    if (trimmed.indexOf(':', colonIdx + 1) !== -1) return false;
    const hostPart = trimmed.slice(0, colonIdx);
    const portPart = trimmed.slice(colonIdx + 1);
    return isValidDnsHostname(hostPart) && isValidPortNumber(portPart);
  }
  return isValidDnsHostname(trimmed);
}

function isValidForwardedIpToken(raw: string): boolean {
  const token = raw.trim();
  if (token.length === 0 || CONTROL_CHAR_RE.test(token)) return false;
  if (isIP(token) !== 0) return true;
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx <= 1) return false;
    if (isIP(token.slice(1, closeIdx)) !== 6) return false;
    const rest = token.slice(closeIdx + 1);
    return rest.length === 0 || (rest.startsWith(':') && isValidPortNumber(rest.slice(1)));
  }
  const colonIdx = token.indexOf(':');
  if (colonIdx > 0 && token.indexOf(':', colonIdx + 1) === -1) {
    return isIP(token.slice(0, colonIdx)) === 4 && isValidPortNumber(token.slice(colonIdx + 1));
  }
  return false;
}

/**
 * First `X-Forwarded-*` header whose value is syntactically malformed, or null.
 * Rejects empty values, control chars, non-http(s) proto, invalid ports,
 * host smuggling characters, and non-IP entries in `x-forwarded-for`.
 */
export function malformedForwardedHeaderName(req: IncomingMessage): string | null {
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = (req.rawHeaders[index] ?? '').toLowerCase();
    if (!name.startsWith('x-forwarded-') && name !== 'forwarded') continue;
    const value = req.rawHeaders[index + 1] ?? '';
    const trimmed = value.trim();
    if (trimmed.length === 0 || CONTROL_CHAR_RE.test(value)) return name;
    if (name === 'x-forwarded-proto') {
      const lower = trimmed.toLowerCase();
      if (lower !== 'http' && lower !== 'https') return name;
    } else if (name === 'x-forwarded-port') {
      if (!isValidPortNumber(trimmed)) return name;
    } else if (name === 'x-forwarded-host') {
      if (!isValidForwardedHost(trimmed)) return name;
    } else if (name === 'x-forwarded-for') {
      const parts = trimmed.split(',');
      if (parts.some((part) => !isValidForwardedIpToken(part))) return name;
    }
  }
  return null;
}

/** True when the request declares `content-type` more than once. */
function hasDuplicateContentType(req: IncomingMessage): boolean {
  return (rawHeaderNameCounts(req).get('content-type') ?? 0) > 1;
}

/** 400 for an ambiguous duplicated request header: the frame is malformed
 * before any route semantics apply (the W1 415 face stays reserved for
 * unsupported or missing types, not duplicated ones). */
function sendDuplicateHeader(res: ServerResponse, name: string, headOnly = false): void {
  res.setHeader('cache-control', 'no-store');
  sendJson(res, 400, { error: 'duplicate-header', message: `duplicate "${name}" request header` }, undefined, undefined, headOnly);
}

/** 400 for a syntactically malformed request header. */
function sendMalformedHeader(res: ServerResponse, name: string, headOnly = false): void {
  res.setHeader('cache-control', 'no-store');
  sendJson(res, 400, { error: 'malformed-header', message: `malformed "${name}" request header` }, undefined, undefined, headOnly);
}

/** 406 when the client's `Accept` header explicitly excludes `offeredMediaType`. */
function rejectUnacceptable(
  res: ServerResponse,
  acceptHeader: string | null,
  offeredMediaType: string,
  headOnly: boolean,
): boolean {
  if (evaluateAcceptHeader(acceptHeader, offeredMediaType) !== 'not-acceptable') return false;
  res.setHeader('cache-control', 'no-store');
  sendJson(
    res,
    406,
    { error: 'not-acceptable', message: `not acceptable: ${offeredMediaType}` },
    undefined,
    undefined,
    headOnly,
  );
  return true;
}

/** The single supported method of a named /_aiapp/<route>, or null for paths
 * that are not named control-plane routes (they keep their plain 404). */
function aiappRouteAllowedMethod(pathname: string): 'GET' | 'POST' | null {
  if (pathname === '/_aiapp/health' || pathname === '/_aiapp/stats') return 'GET';
  if (pathname === '/_aiapp/demo-session') return 'POST';
  return null;
}

/** 405 with the `Allow` answer and the no-store/nosniff posture: the
 * control-plane routes name their one supported method instead of hiding
 * behind a 404 when the method is wrong. */
function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('allow', allow);
  res.setHeader('cache-control', 'no-store');
  sendJson(res, 405, { error: 'method-not-allowed', message: `${allow} required` });
}

function validateJsonContentTypeCharset(declared: string): { ok: true } | { ok: false; reason: string } {
  const parts = declared.split(';');
  for (let i = 1; i < parts.length; i += 1) {
    const param = (parts[i] ?? '').trim();
    if (param.length === 0) {
      return { ok: false, reason: `malformed Content-Type "${declared}"` };
    }
    const eqIdx = param.indexOf('=');
    if (eqIdx <= 0) {
      return { ok: false, reason: `malformed Content-Type parameter in "${declared}"` };
    }
    const key = param.slice(0, eqIdx).trim().toLowerCase();
    let val = param.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).trim();
    }
    if (key === 'charset' && val.toLowerCase() !== 'utf-8') {
      return { ok: false, reason: `unsupported Content-Type charset "${val}"; expected utf-8` };
    }
  }
  return { ok: true };
}

/** Unknown-boundary read of a request's declared body presence and media
 * type: a `/_aiapp/*` POST must declare `application/json` (parameters
 * allowed, with `charset=utf-8` if specified) and must declare it at all
 * whenever a body rides along. A zero-length body carries no data and keeps
 * the header-less acceptance. */
function controlPlaneJsonContentType(req: IncomingMessage): { ok: true } | { ok: false; reason: string } {
  const declared = rawHeaderValue(req, 'content-type');
  const contentLength = rawHeaderValue(req, 'content-length');
  const trimmedLength = contentLength === null ? '' : contentLength.trim();
  const length = /^\d+$/.test(trimmedLength) ? Number(trimmedLength) : Number.NaN;
  const bodyPresent =
    rawHeaderValue(req, 'transfer-encoding') !== null ||
    (contentLength !== null && !(Number.isSafeInteger(length) && length === 0));
  if (declared === null) {
    if (!bodyPresent) return { ok: true };
    return { ok: false, reason: 'a request body requires a Content-Type of application/json' };
  }
  const mediaType = (declared.split(';', 1)[0] ?? '').trim().toLowerCase();
  if (mediaType === 'application/json') {
    return validateJsonContentTypeCharset(declared);
  }
  return { ok: false, reason: `unsupported Content-Type "${declared}"; control-plane requests accept application/json` };
}

/**
 * Well-formedness verdict for one request body. Node's `toString('utf8')`
 * silently replaces malformed sequences (overlong forms, truncated multibyte,
 * CESU-encoded surrogates) with U+FFFD, silently mutating the caller's bytes
 * into a dispatchable document; the fatal decoder refuses them instead.
 * `ignoreBOM: true` keeps a leading BOM in the decoded text so BOM-prefixed
 * bodies keep flowing into `JSON.parse` and answering the pinned
 * `invalid-json` verdict exactly as before.
 */
const wellFormedUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isWellFormedUtf8(raw: Buffer): boolean {
  try {
    wellFormedUtf8Decoder.decode(raw);
    return true;
  } catch {
    return false;
  }
}

async function readJsonRequestBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  if (hasDuplicateContentType(req)) {
    sendDuplicateHeader(res, 'content-type');
    return { ok: false };
  }
  // Fail closed on the media type itself: a declared type other than
  // application/json, or a body riding without any declaration, is answered
  // 415 before the body is parsed — the JSON body parser is never a
  // default-allow fallback for an unknown Content-Type (Face B). The charset
  // verdict below keeps its exact pre-existing 415 semantics.
  const mediaTypeVerdict = controlPlaneJsonContentType(req);
  if (!mediaTypeVerdict.ok) {
    sendJson(res, 415, { error: 'unsupported-media-type', message: mediaTypeVerdict.reason });
    return { ok: false };
  }
  const declaredCt = rawHeaderValue(req, 'content-type');
  if (declaredCt !== null) {
    const charsetCheck = validateJsonContentTypeCharset(declaredCt);
    if (!charsetCheck.ok) {
      sendJson(res, 415, { error: 'unsupported-media-type', message: charsetCheck.reason });
      return { ok: false };
    }
  }
  try {
    const raw = await readBody(req, maxBytes);
    if (raw.length > 0 && !isWellFormedUtf8(raw)) {
      sendJson(res, 400, { error: 'invalid-utf-8', message: 'request body must be well-formed UTF-8' });
      return { ok: false };
    }
    const value: unknown = raw.length === 0 ? null : parseSafeJson(raw.toString('utf8'));
    return { ok: true, value };
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      sendJson(res, 413, { error: 'payload_too_large', message: err.message }, undefined, {
        connection: 'close',
      });
    } else if (err instanceof InvalidContentLengthError) {
      sendJson(res, 400, { error: 'invalid-content-length', message: err.message }, undefined, {
        connection: 'close',
      });
    } else if (forbiddenJsonKeyOf(err)) {
      sendJsonError(res, 400, `invalid JSON body: forbidden key "${err.key}"`);
    } else if (err instanceof UnsafeJsonError && err.reason === 'too-deep') {
      sendJsonError(res, 400, 'invalid JSON body: forbidden key "__max_depth__"');
    } else {
      process.stderr.write(`aiapp-core: dispatch request body refused: ${describeError(err)}\n`);
      sendJson(res, 400, { error: 'invalid-json', message: 'request body must be valid JSON' });
    }
    return { ok: false };
  }
}

function sendJson(
  res: ServerResponse,
  code: number,
  value: unknown,
  releaseId?: string,
  extra?: Record<string, string>,
  headOnly = false,
  maxBytes?: number,
): void {
  const body = JSON.stringify(value) ?? 'null';
  const bodyBytes = Buffer.byteLength(body);
  if (maxBytes !== undefined && bodyBytes > maxBytes) {
    // Response-size gate (P29 Face B): the serialized business body is judged
    // BEFORE any byte is written; the oversized value is never forwarded —
    // the dispatch face answers the small named 502 envelope instead. The
    // envelope itself is sent uncapped so the refusal can never recurse.
    sendJson(
      res,
      502,
      {
        error: 'response_too_large',
        message:
          `the dispatch response body (${String(bodyBytes)} bytes) exceeds the ` +
          `${String(maxBytes)} byte response limit; nothing was forwarded`,
      },
      releaseId,
      undefined,
      headOnly,
    );
    return;
  }
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(bodyBytes));
  if (code >= 400 && res.getHeader('cache-control') === undefined) {
    res.setHeader('cache-control', 'no-store');
  }
  if (releaseId !== undefined) setSafeExtraHeaders(res, { 'x-aiapp-release': releaseId });
  if (extra !== undefined) {
    setSafeExtraHeaders(res, extra);
  }
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

function sendJsonError(res: ServerResponse, code: number, message: string): void {
  sendJson(res, code, { error: message });
}
