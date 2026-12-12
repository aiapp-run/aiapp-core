// Host executor: the Loader consumption layer of the runtime. Dispatches are
// executed exclusively by the native workerd-backed loader gateway
// (`src/runtime/loader`, zero Node execution fallback and zero legacy
// `services` fallback in DSH mode).
//
// Identity model (SPEC: Dynamic Worker ID): a host executor is keyed by
// `computeHostKey` over (appId, environment, core kernel, executionMode,
// host artifact digest, host interface version, ACTUAL executed DSH kernel
// digest, semantic adapter/wrapper/shim graph digest, full module-graph digest,
// and run policy). The key is stable across aliases, origins, releaseIds, and
// static-theme-only releases, and MUST change whenever executed kernel bytes,
// host artifact bytes, adapter/wrapper/shim bytes, interface version, or run
// policy changes. SDK digests and pin labels can never substitute or spoof
// execution identity.
//
// Separated counters:
//   - loads:               0 -> 1 once the worker isolate has been loaded/bound
//                          past contract & module-digest verification.
//   - loaderCalls:         total gateway-answered calls past contract & digest
//                          checks (including 404 unregistered-op lookups that
//                          required loading to inspect registered exports).
//   - dispatches /
//     businessDispatches:  incremented ONLY when a registered business handler
//                          actually executed (`businessHandlerInvoked === true`).
//                          Unknown operations (404) execute ZERO business
//                          handlers and do NOT increment `dispatches`.
//   - unregisteredRejects: count of 404 unknown-operation rejections where zero
//                          business handler ran.
//   - lastDispatch:        raw evidence + gateway-verified module-graph digests
//                          of the most recent answered dispatch.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { ContractError, sha256Hex } from '../contracts/index.js';
import { UnsafeJsonError, forbiddenJsonKeyOf, parseSafeJson } from '../contracts/safe-json.js';
import type { Digest, DshKernelPin } from '../contracts/index.js';
import { HostQuotaExceeded } from './quota.js';
import type { PluginResourceQuota, QuotaLedger } from './quota.js';
import type { SyntheticUser } from './identity.js';
import {
  computeHostKey,
  createLoaderGateway,
  getLastLoaderDispatchSample,
  HOST_RUN_CONFIG,
  materializeDshKernelForWorkerd,
  materializeWorkerdModuleGraph,
  resetLastLoaderDispatchSample,
} from './loader/index.js';
import type {
  CreateLoaderGatewayOptions,
  HostCallContext,
  HostKeyInit,
  HostRunConfig,
  LastDispatchModuleAudit,
  LastDispatchModuleSample,
  LoaderAuditBoundaryEvent,
  LoaderDispatchResult,
  LoaderGateway,
  LoaderGatewayStats,
  MaterializedWorkerdGraph,
  WorkerModuleGraphDigest,
  WorkerModuleRole,
  WorkerModuleSnapshot,
} from './loader/index.js';

export {
  getLastLoaderDispatchSample,
  materializeDshKernelForWorkerd,
  materializeWorkerdModuleGraph,
  resetLastLoaderDispatchSample,
};
export type {
  CreateLoaderGatewayOptions,
  HostCallContext,
  HostKeyInit,
  HostRunConfig,
  LastDispatchModuleAudit,
  LastDispatchModuleSample,
  LoaderAuditBoundaryEvent,
  LoaderDispatchResult,
  LoaderGateway,
  LoaderGatewayStats,
  MaterializedWorkerdGraph,
  WorkerModuleGraphDigest,
  WorkerModuleRole,
  WorkerModuleSnapshot,
};

// Loader contract (imported from src/runtime/loader/index.js)

/** The exported surface of `src/runtime/loader/index.js` the runtime consumes. */
export interface HostLoaderModule {
  /** Fixed run configuration the loader binds hosts under (key material). */
  HOST_RUN_CONFIG: HostRunConfig;
  /**
   * Stable dynamic worker id for the host tuple. Stable across aliases and
   * static-theme-only releases; changes with executed kernel, host artifact,
   * semantic adapter/module graph, interface version, or run policy.
   */
  computeHostKey(init: HostKeyInit): string;
  /** Create the gateway (one per dev server process, reused across releases). */
  createLoaderGateway(opts?: CreateLoaderGatewayOptions): Promise<LoaderGateway>;
}

const STATIC_HOST_LOADER: HostLoaderModule = {
  HOST_RUN_CONFIG,
  computeHostKey,
  createLoaderGateway,
};

/**
 * Return the native host loader module. Kept async for backward compatibility
 * with callers that await loader priming at startup.
 */
export function hostLoader(): Promise<HostLoaderModule> {
  return Promise.resolve(STATIC_HOST_LOADER);
}

/** Compute the dynamic worker id for a host tuple via the native loader. */
export function computeExecutorHostKey(init: {
  appId: string;
  environment: string;
  kernel: string;
  hostArtifactDigest: Digest;
  hostInterfaceVersion: number;
  executedKernelDigest?: Digest;
  dshKernelDigest?: Digest;
  adapterGraphDigest?: Digest;
  moduleGraphDigest?: Digest;
  policyDigest?: Digest;
  sdkSha256?: Digest;
  runConfig?: HostRunConfig;
}): string {
  return computeHostKey({
    ...init,
    runConfig: init.runConfig ?? HOST_RUN_CONFIG,
  });
}

// Session release binding

/** The release pointer a request resolved against (never cached across requests). */
export interface ActiveReleaseBinding {
  releaseId: string;
  /** The catalog release generation, or null when it cannot be read (fail closed). */
  generation: number | null;
}

export type ReleaseBindingVerdict =
  | { status: 'ok' }
  | { status: 'mismatch'; reason: string };

/**
 * Pure fail-closed check of a verified session's optional releaseId/generation
 * binding against the active release. A session without either field always
 * passes (full backward compatibility). An unreadable generation refuses any
 * generation-bound session: the binding cannot be proven, so it does not grant.
 */
export function checkSessionReleaseBinding(
  user: SyntheticUser,
  active: ActiveReleaseBinding,
): ReleaseBindingVerdict {
  const boundRelease = user.releaseId;
  const boundGeneration = user.generation;
  if (boundRelease === undefined && boundGeneration === undefined) {
    return { status: 'ok' };
  }
  if (boundRelease !== undefined && boundRelease !== active.releaseId) {
    return {
      status: 'mismatch',
      reason:
        `session release binding mismatch: session is bound to release ${boundRelease} ` +
        `but the active release is ${active.releaseId}`,
    };
  }
  if (boundGeneration !== undefined) {
    if (active.generation === null) {
      return {
        status: 'mismatch',
        reason: 'session generation binding mismatch: the active release generation is unreadable, refusing generation-bound session',
      };
    }
    if (boundGeneration !== active.generation) {
      return {
        status: 'mismatch',
        reason:
          `session generation binding mismatch: session is bound to generation ${boundGeneration} ` +
          `but the active release generation is ${active.generation}`,
      };
    }
  }
  return { status: 'ok' };
}

// Executor result/error taxonomy

/** Load/dispatch counters plus last-dispatch evidence for one host executor. */
export interface HostDispatchInfo {
  loads: number;
  /** Business handler dispatches (does NOT increment on 404 unknown operations). */
  dispatches: number;
  /** Explicit alias for `dispatches`, separated from loader-level counts. */
  businessDispatches: number;
  /** Total gateway-answered calls past contract & digest checks (includes 404 lookups). */
  loaderCalls: number;
  /** Count of 404 unregistered-operation rejections with zero business execution. */
  unregisteredRejects: number;
  lastDispatch: null | {
    service: string;
    /** HTTP status of the dispatch response; any 2xx is normalized to 200. */
    status: number;
    /** First 120 characters of the response body text. */
    responseSnippet: string;
    runtime: 'workerd';
    /** The executor's effective host key (dynamic worker id). */
    hostKey: string;
    /** Release whose request produced this dispatch; null when not injected. */
    releaseId: string | null;
    /** True only when a registered business handler actually executed. */
    businessHandlerInvoked: boolean;
    /** Gateway-verified canonical digest of the full final workerd module graph. */
    moduleGraphDigest: Digest;
    /** Gateway-verified canonical digest of the semantic adapter/shim module subset. */
    adapterGraphDigest: Digest;
    /** Gateway-verified SHA-256 of the actual executed `dsh-kernel-base.js`, or null. */
    executedKernelDigest: Digest | null;
    /** Gateway-verified per-module digest snapshots. */
    modules: WorkerModuleSnapshot[];
  };
}

/** Options accepted by the {@link HostExecutor} constructor. */
export interface HostExecutorInit {
  /** The dev server's loader gateway singleton (owns all workerd lifetimes). */
  gateway: LoaderGateway;
  /** App id of the releases this executor serves (host key material). */
  appId: string;
  /** Environment of the releases this executor serves (host key material). */
  environment: string;
  /** Running kernel id (`aiapp-core@<version>`; host key material). */
  kernel: string;
  /** Working directory that contains `artifacts/<hex>` content-addressed files. */
  workDir: string;
  /** Locked digest (`sha256:<hex>`) of the host-module artifact. */
  hostDigest: Digest;
  /** Host interface version of the releases served (host key material). */
  hostInterfaceVersion: number;
  /** Optional DSH minimal kernel pin when the release uses a DSH kernel base. */
  dshKernelPin?: DshKernelPin;
  /** Optional run policy override (defaults to `HOST_RUN_CONFIG`). */
  runConfig?: HostRunConfig;
  /** Optional extra policy digest folded into `hostKey`. */
  policyDigest?: Digest;
  /** Optional pre-built final workerd module map (e.g. Z3's `WorkerdModuleMap.byName`). */
  preBuiltModules?: Record<string, string>;
  /** Optional additional semantic modules (adapters/VFS assets) included in the graph. */
  extraModules?: Record<string, string>;
  /** Optional explicit role overrides for `preBuiltModules` / `extraModules`. */
  moduleRoles?: Record<string, WorkerModuleRole>;
  /** Optional strict toggle: set false to reject unadapted legacy DSH kernel artifacts. */
  allowKernelWorkerdCompat?: boolean;
  /**
   * Wall-clock deadline for one gateway dispatch in milliseconds. Must be a
   * positive safe integer; defaults to {@link DEFAULT_HOST_DISPATCH_TIMEOUT_MS}.
   * Runtime policy only — never part of the host key.
   */
  dispatchTimeoutMs?: number;
  /**
   * Optional per-plugin sandbox resource quota (parsed declaration + shared
   * ledger). When declared, dispatches over the input-bytes or
   * concurrent-dispatches dimension are named rejections
   * (`HostQuotaExceeded`, zero business execution) and the wall-clock
   * deadline is the minimum of this deadline and `maxDispatchWallMs`.
   */
  quota?: { declaration: PluginResourceQuota; ledger: QuotaLedger };
  /**
   * Optional downstream circuit breaker (SPEC P28 Seat 1 Face C). When
   * declared, `failureThreshold` consecutive downstream 5xx/timeout dispatch
   * outcomes open the breaker for `cooldownMs`: the executor then refuses
   * service with the named `HostCircuitOpen` error (zero gateway work) until
   * the cooldown elapses, after which exactly one half-open probe is admitted.
   * Runtime policy only — never part of the host key.
   */
  breaker?: HostCircuitBreakerConfig;
}

/** Circuit breaker policy for one {@link HostExecutor} bulkhead. */
export interface HostCircuitBreakerConfig {
  /** Consecutive downstream 5xx/timeout outcomes that open the breaker (>= 1). */
  readonly failureThreshold: number;
  /** Open-circuit duration in milliseconds before the single half-open probe (>= 1). */
  readonly cooldownMs: number;
}

/** Observation snapshot of one executor's breaker (dedicated surface; `info()` stays frozen). */
export type HostCircuitState =
  | { readonly state: 'disabled' }
  | { readonly state: 'closed'; readonly consecutiveFailures: number; readonly failureThreshold: number }
  | {
      readonly state: 'open';
      readonly consecutiveFailures: number;
      readonly failureThreshold: number;
      readonly msUntilProbe: number;
    }
  | { readonly state: 'half-open'; readonly failureThreshold: number };

/** Default wall-clock deadline for one host dispatch. Exceeds `cpuMs` (5000) so CPU-bound work is bounded by workerd, async hangs by this deadline. */
export const DEFAULT_HOST_DISPATCH_TIMEOUT_MS = 10_000 as const;

/**
 * Thrown by {@link HostExecutor.dispatch} when the host module does not expose
 * the requested service. The dev server maps this error to HTTP 404; any other
 * error thrown by a service propagates unchanged (mapped to HTTP 500).
 */
export class HostServiceNotFound extends Error {
  readonly service: string;

  constructor(service: string) {
    super(`aiapp-core: host service not found: ${service}`);
    this.name = 'HostServiceNotFound';
    this.service = service;
  }
}

/**
 * Thrown when a host dispatch cannot complete in bounded time. Two sources
 * converge on the same deterministic error class:
 * - `wall-clock-deadline`: the executor's own deadline fired before the loader
 *   gateway answered (e.g. a stalled backend);
 * - `backend-runtime-cancel`: the workerd runtime itself canceled the request
 *   because the worker's code hung and would never generate a response.
 * The dev server maps this error to HTTP 504 `host_dispatch_timeout` on both
 * dispatch faces — never a bare 500 and never a hang. A timeout is a binding
 * failure: no executor counter increments and `lastDispatch` is untouched.
 */
export type HostDispatchTimeoutSource =
  | { readonly kind: 'wall-clock-deadline'; readonly timeoutMs: number }
  | { readonly kind: 'backend-runtime-cancel' };

export class HostDispatchTimeout extends Error {
  readonly service: string;
  readonly source: HostDispatchTimeoutSource;

  constructor(service: string, source: HostDispatchTimeoutSource) {
    const detail =
      source.kind === 'wall-clock-deadline'
        ? `did not answer within ${String(source.timeoutMs)}ms`
        : 'was canceled by the runtime because the worker code hung';
    super(`aiapp-core: host dispatch timeout: service ${service} ${detail}`);
    this.name = 'HostDispatchTimeout';
    this.service = service;
    this.source = source;
  }
}

/**
 * Thrown when the loaded host bundle does not satisfy the HostModule contract:
 * its default export must expose a `services` record. The loader refuses the
 * dispatch before any service is consulted and answers the canonical contract
 * sentence, which the executor maps to this error. The dev server maps it to
 * HTTP 500 (broken artifact), never to 404. A binding failure: no executor
 * counter increments.
 */
export class HostModuleInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostModuleInvalid';
  }
}

/**
 * Thrown when the artifact bytes under `workDir/artifacts/<hex>` do not hash to
 * the locked digest. The executor refuses to hand tampered bytes to the loader
 * (500-class): the bytes are never dispatched. Not cached — the next dispatch
 * re-reads and re-verifies, so a repaired file can be served without a new
 * executor. The artifact is identified by digest only — the whole error
 * surface (message and own properties) carries zero filesystem paths.
 */
export class HostArtifactDigestMismatch extends Error {
  readonly expectedDigest: Digest;
  readonly computedDigest: Digest;

  constructor(expectedDigest: Digest, computedDigest: Digest) {
    super(
      `aiapp-core: host artifact digest mismatch: lock expects ${expectedDigest} ` +
        `but the artifact file hashes to ${computedDigest}`,
    );
    this.name = 'HostArtifactDigestMismatch';
    this.expectedDigest = expectedDigest;
    this.computedDigest = computedDigest;
  }
}

/**
 * Thrown when {@link HostExecutor.dispatch} is called after
 * {@link HostExecutor.dispose}. The dev server maps it to 500.
 */
export class HostExecutorDisposed extends Error {
  constructor() {
    super('aiapp-core: host executor has been disposed; construct a new executor to dispatch again');
    this.name = 'HostExecutorDisposed';
  }
}

/**
 * Thrown when the loader answered a dispatch past the contract check, but the
 * call did not succeed: a service that threw (500) or any other non-404,
 * non-2xx status. Carries the loader-reported message verbatim. The dev server
 * maps it to HTTP 500 (or 501 passthrough when `status === 501`).
 */
export class HostDispatchFailed extends Error {
  readonly service: string;
  readonly status: number;
  readonly bodyText?: string;

  constructor(service: string, status: number, message: string, bodyText?: string) {
    super(message);
    this.name = 'HostDispatchFailed';
    this.service = service;
    this.status = status;
    this.bodyText = bodyText;
  }
}

/**
 * Thrown when the loader gateway refused a dispatch BEFORE any downstream
 * execution: module-digest verification failed or the host-key module graph
 * collided. This is a GATEWAY-side binding refusal, not a downstream outcome,
 * so the circuit breaker treats it as neutral (zero breaker movement) while
 * every other `HostDispatchFailed` face — the HTTP mapping table, counters,
 * `lastDispatch` — keeps treating it as a 500-class dispatch failure.
 */
export class HostDispatchBindingRefused extends HostDispatchFailed {
  constructor(service: string, message: string, bodyText?: string) {
    super(service, 500, message, bodyText);
    this.name = 'HostDispatchBindingRefused';
  }
}

/**
 * Thrown by {@link HostExecutor.dispatch} while this executor's downstream
 * circuit breaker is open (or while a half-open probe is already in flight):
 * the plugin's downstream 5xx/timeout failures crossed the configured
 * threshold, so service is refused fast with this named error — zero artifact
 * reads, zero gateway work, zero counter movement, `lastDispatch` untouched.
 * `retryAfterMs` is the remaining open-circuit window (0 while a recovery
 * probe is in flight).
 */
export class HostCircuitOpen extends Error {
  readonly service: string;
  readonly retryAfterMs: number;

  constructor(service: string, retryAfterMs: number) {
    const detail =
      retryAfterMs > 0
        ? `failing fast for ${String(retryAfterMs)}ms more until the recovery probe`
        : 'a recovery probe is already in flight';
    super(`aiapp-core: host circuit open for service ${service}: ${detail}`);
    this.name = 'HostCircuitOpen';
    this.service = service;
    this.retryAfterMs = retryAfterMs;
  }
}

// HostExecutor

const CONTRACT_VIOLATION_BODY_PREFIX = '{"error":"host bundle violates the HostModule contract:';
const MODULE_DIGEST_FAILURE_PREFIX = '{"error":"module_digest_verification_failed:';
const HOST_KEY_COLLISION_PREFIX = '{"error":"host_key_module_graph_collision:';
/** The workerd runtime's stable sentence when it cancels a hung worker's request. */
const BACKEND_HANG_CANCEL_MARKER = 'had hung and would never generate a response';

/** Strip the `sha256:` prefix of a {@link Digest}, yielding the hex file name. */
function digestHex(digest: Digest): string {
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(
      `aiapp-core: host artifact digest must be "sha256:" followed by 64 lowercase hex characters, got ${digest}`,
    );
  }
  return hex;
}

/**
 * The errno code of a filesystem failure, for error text that must stay
 * path-free (node error messages embed absolute paths; codes do not).
 */
function fsErrCode(err: unknown): string {
  return err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string'
    ? ((err as NodeJS.ErrnoException).code as string)
    : 'unreadable';
}

/** Normalize any 2xx status onto 200 (a success is a success). */
function normalizeStatus(status: number): number {
  return status >= 200 && status <= 299 ? 200 : status;
}

function bodyToText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body === undefined) return '';
  try {
    return JSON.stringify(body) ?? '';
  } catch {
    return String(body);
  }
}

/**
 * The legacy forbidden-key report of a value that parseSafeJson refused:
 * the actual key for `forbidden-key`, the `__max_depth__` marker for the
 * nesting ceiling, null when the refusal was a different category.
 */
function forbiddenKeyOfUnsafeJson(err: unknown): string | null {
  if (err instanceof UnsafeJsonError && err.reason === 'too-deep') return '__max_depth__';
  return forbiddenJsonKeyOf(err) ? err.key : null;
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

const REFUSED_BODY_ERROR_MESSAGE = 'unreadable downstream error body';

function verdictOfDownstreamBody(text: string): {
  readonly excerpt: string;
  readonly errorMessage: string;
} {
  let parsed: unknown;
  try {
    parsed = parseSafeJson(text);
  } catch {
    return { excerpt: REFUSED_BODY_ERROR_MESSAGE, errorMessage: REFUSED_BODY_ERROR_MESSAGE };
  }
  if (isRecord(parsed) && typeof parsed['error'] === 'string') {
    return { excerpt: text.slice(0, 200), errorMessage: parsed['error'] };
  }
  return { excerpt: text.slice(0, 200), errorMessage: text.slice(0, 200) };
}

function bodyErrorMessage(text: string): string {
  return verdictOfDownstreamBody(text).errorMessage;
}

/**
 * Breaker verdict for a failed dispatch (P28 Face C): downstream 5xx
 * (`HostDispatchFailed` with status >= 500) and wall-clock/runtime timeouts
 * (`HostDispatchTimeout`) are failures; 404 unknown operations, gateway-side
 * binding refusals (`HostDispatchBindingRefused`), binding failures
 * (`HostModuleInvalid`, digest mismatches, unreadable artifacts), quota
 * rejections, and anything else are neutral — zero breaker movement.
 */
function circuitVerdict(err: unknown): 'failure' | 'neutral' {
  if (err instanceof HostDispatchTimeout) return 'failure';
  if (err instanceof HostDispatchBindingRefused) return 'neutral';
  if (err instanceof HostDispatchFailed && err.status >= 500) return 'failure';
  return 'neutral';
}

export class HostExecutor {
  readonly #gateway: LoaderGateway;
  readonly #appId: string;
  readonly #environment: string;
  readonly #kernel: string;
  readonly #artifactPath: string;
  readonly #digest: Digest;
  readonly #interfaceVersion: number;
  readonly #dshKernelPin: DshKernelPin | undefined;
  readonly #dshKernelPath: string | undefined;
  readonly #runConfig: HostRunConfig;
  readonly #policyDigest: Digest | undefined;
  readonly #preBuiltModules: Record<string, string> | undefined;
  readonly #extraModules: Record<string, string> | undefined;
  readonly #moduleRoles: Record<string, WorkerModuleRole> | undefined;
  readonly #allowKernelWorkerdCompat: boolean | undefined;
  readonly #dispatchTimeoutMs: number;
  readonly #quota: { declaration: PluginResourceQuota; ledger: QuotaLedger } | undefined;
  readonly #breaker: HostCircuitBreakerConfig | undefined;
  readonly #hostKey: string;

  /** Effective host key incorporating the actual materialized module-graph digest. */
  #effectiveHostKey: string | undefined;
  #disposed = false;
  #loads = 0;
  #loaderCalls = 0;
  #dispatches = 0;
  #unregisteredRejects = 0;
  #lastDispatch: HostDispatchInfo['lastDispatch'] = null;
  /** Breaker ledger (P28 Face C): consecutive downstream 5xx/timeout outcomes. */
  #circuitFailures = 0;
  /** The clock moment the breaker most recently opened (or re-armed a probe). */
  #circuitOpenedAtMs = 0;
  /** True while the single half-open probe is admitted and in flight. */
  #circuitProbeInFlight = false;

  constructor(init: HostExecutorInit) {
    this.#gateway = init.gateway;
    this.#appId = init.appId;
    this.#environment = init.environment;
    this.#kernel = init.kernel;
    const workDir = path.resolve(init.workDir);
    this.#artifactPath = path.join(workDir, 'artifacts', digestHex(init.hostDigest));
    this.#digest = init.hostDigest;
    this.#interfaceVersion = init.hostInterfaceVersion;
    this.#runConfig = init.runConfig ?? HOST_RUN_CONFIG;
    this.#policyDigest = init.policyDigest;
    this.#preBuiltModules = init.preBuiltModules;
    this.#extraModules = init.extraModules;
    this.#moduleRoles = init.moduleRoles;
    this.#allowKernelWorkerdCompat = init.allowKernelWorkerdCompat;
    if (
      init.dispatchTimeoutMs !== undefined &&
      (!Number.isSafeInteger(init.dispatchTimeoutMs) || init.dispatchTimeoutMs <= 0)
    ) {
      throw new Error(
        `aiapp-core: dispatchTimeoutMs must be a positive safe integer, got ${String(init.dispatchTimeoutMs)}`,
      );
    }
    this.#dispatchTimeoutMs = init.dispatchTimeoutMs ?? DEFAULT_HOST_DISPATCH_TIMEOUT_MS;
    this.#quota = init.quota;
    if (init.breaker !== undefined) {
      const { failureThreshold, cooldownMs } = init.breaker;
      if (!Number.isSafeInteger(failureThreshold) || failureThreshold < 1) {
        throw new Error(
          `aiapp-core: breaker.failureThreshold must be a safe integer >= 1, got ${String(failureThreshold)}`,
        );
      }
      if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1) {
        throw new Error(
          `aiapp-core: breaker.cooldownMs must be a safe integer >= 1, got ${String(cooldownMs)}`,
        );
      }
      this.#breaker = { failureThreshold, cooldownMs };
    }
    if (init.dshKernelPin !== undefined) {
      if (
        init.dshKernelPin.sdkSha256 !== undefined &&
        init.dshKernelPin.sdkSha256 === init.dshKernelPin.runtimeArtifactSha256
      ) {
        throw new Error(
          'aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256 (SDK digest cannot substitute runtime artifact)',
        );
      }
      this.#dshKernelPin = init.dshKernelPin;
      this.#dshKernelPath = path.join(workDir, 'artifacts', digestHex(init.dshKernelPin.runtimeArtifactSha256));
    }
    this.#hostKey = computeExecutorHostKey({
      appId: this.#appId,
      environment: this.#environment,
      kernel: this.#kernel,
      hostArtifactDigest: this.#digest,
      hostInterfaceVersion: this.#interfaceVersion,
      runConfig: this.#runConfig,
      ...(this.#policyDigest !== undefined ? { policyDigest: this.#policyDigest } : {}),
      ...(this.#dshKernelPin !== undefined
        ? {
            executedKernelDigest: this.#dshKernelPin.runtimeArtifactSha256,
            ...(this.#dshKernelPin.sdkSha256 !== undefined
              ? { sdkSha256: this.#dshKernelPin.sdkSha256 }
              : {}),
          }
        : {}),
    });
  }

  /** The stable dynamic worker id this executor is keyed by. */
  get hostKey(): string {
    return this.#effectiveHostKey ?? this.#hostKey;
  }

  /**
   * Dispatch one call against a host service through the workerd loader gateway.
   *
   * - On-disk `host-module` and `dsh-kernel-base` bytes are SHA-256 verified
   *   before materializing the final workerd module graph.
   * - `effectiveHostKey` commits to the ACTUAL finalized kernel bytes, host
   *   bytes, semantic adapter/shim graph, full module graph, and run policy.
   * - Unknown operations return 404 (`HostServiceNotFound`), execute ZERO
   *   business handlers, and do NOT increment `dispatches` / `businessDispatches`.
   * - Zero fallback to Node execution or legacy `services` in DSH mode.
   */
  async dispatch(
    service: string,
    input: unknown,
    releaseId?: string,
    context?: HostCallContext,
    perRequestDshKernelPin?: DshKernelPin,
  ): Promise<unknown> {
    if (this.#disposed) throw new HostExecutorDisposed();
    // Same-content kernels share ONE executor (and thus one hostKey), but the
    // response provenance (upstreamTag/version/commit) must describe the
    // CURRENT request's release, not the release that first bound the worker.
    // The pin may only carry provenance: its runtimeArtifactSha256 must still
    // match the pinned execution bytes this executor was built with.
    let dshKernelPin = this.#dshKernelPin;
    if (perRequestDshKernelPin !== undefined && this.#dshKernelPin !== undefined) {
      if (perRequestDshKernelPin.runtimeArtifactSha256 !== this.#dshKernelPin.runtimeArtifactSha256) {
        throw new HostDispatchFailed(
          service,
          500,
          'aiapp-core: per-request dshKernel pin names different execution bytes than the pinned kernel',
        );
      }
      dshKernelPin = perRequestDshKernelPin;
    }
    // Downstream circuit-breaker gate (P28 Seat 1 Face C): runs before any
    // artifact read, quota acquisition, or gateway work. While the breaker is
    // open the dispatch refuses with the named `HostCircuitOpen` error; after
    // the cooldown exactly ONE in-flight probe is admitted.
    const breaker = this.#breaker;
    let probeAdmitted = false;
    if (breaker !== undefined) {
      if (this.#circuitProbeInFlight) {
        throw new HostCircuitOpen(service, 0);
      }
      if (this.#circuitFailures >= breaker.failureThreshold) {
        const msUntilProbe = breaker.cooldownMs - (Date.now() - this.#circuitOpenedAtMs);
        if (msUntilProbe > 0) {
          throw new HostCircuitOpen(service, msUntilProbe);
        }
        this.#circuitProbeInFlight = true;
        probeAdmitted = true;
      }
    }
    const serialized = JSON.stringify(input ?? null) ?? 'null';
    let jsonInput: unknown;
    try {
      jsonInput = parseSafeJson(serialized);
    } catch (err) {
      const forbiddenInputKey = forbiddenKeyOfUnsafeJson(err);
      if (forbiddenInputKey === null) throw err;
      throw new ContractError(
        `aiapp-core: host dispatch input carries forbidden key "${forbiddenInputKey}"`,
      );
    }
    // Per-plugin quota gate (declared dimensions only; undeclared plugins keep
    // the exact baseline behavior). The input-bytes check runs before any
    // artifact read; the concurrency slot is acquired before the gateway call
    // and released exactly once in the finally below — covering success,
    // handler throws, and timeouts alike (a timeout frees its slot but is a
    // 504, never a quota violation).
    const quota = this.#quota;
    let admitted = false;
    if (quota !== undefined) {
      const maxInputBytes = quota.declaration.maxInputBytes;
      if (maxInputBytes !== null && Buffer.byteLength(serialized) > maxInputBytes) {
        quota.ledger.recordViolation();
        throw new HostQuotaExceeded('input-bytes', maxInputBytes);
      }
      admitted = quota.ledger.tryAcquire();
      if (!admitted) {
        quota.ledger.recordViolation();
        throw new HostQuotaExceeded('concurrent-dispatches', quota.declaration.maxConcurrentDispatches);
      }
    }
    try {
      const result = await this.#executeDispatch(service, jsonInput, releaseId, context, dshKernelPin, quota);
      this.#settleCircuit(breaker, probeAdmitted, 'success');
      return result;
    } catch (err) {
      this.#settleCircuit(breaker, probeAdmitted, circuitVerdict(err));
      throw err;
    } finally {
      if (admitted) quota?.ledger.release();
    }
  }

  /**
   * Feed one settled dispatch outcome into the breaker ledger. A probe
   * settlement always releases the half-open slot: success closes the circuit,
   * a downstream failure re-opens with a fresh cooldown, and a neutral outcome
   * re-arms the probe immediately (the circuit is never stuck half-open).
   */
  #settleCircuit(
    breaker: HostCircuitBreakerConfig | undefined,
    probeAdmitted: boolean,
    verdict: 'success' | 'failure' | 'neutral',
  ): void {
    if (breaker === undefined) return;
    if (probeAdmitted) {
      this.#circuitProbeInFlight = false;
      if (verdict === 'success') {
        this.#circuitFailures = 0;
        return;
      }
      if (verdict === 'failure') {
        this.#circuitOpenedAtMs = Date.now();
        return;
      }
      this.#circuitOpenedAtMs = Date.now() - breaker.cooldownMs;
      return;
    }
    if (verdict === 'success') {
      this.#circuitFailures = 0;
      return;
    }
    if (verdict === 'failure') {
      this.#circuitFailures += 1;
      if (this.#circuitFailures >= breaker.failureThreshold) {
        this.#circuitOpenedAtMs = Date.now();
      }
    }
  }

  /**
   * The admitted dispatch execution: artifact verification, module-graph
   * materialization, and the gateway race against the quota-tightened
   * wall-clock deadline. Slot accounting lives entirely in `dispatch`.
   */
  async #executeDispatch(
    service: string,
    jsonInput: unknown,
    releaseId: string | undefined,
    context: HostCallContext | undefined,
    dshKernelPin: DshKernelPin | undefined,
    quota: { declaration: PluginResourceQuota } | undefined,
  ): Promise<unknown> {
    const hostSource = await this.#readVerifiedSource();
    const dshKernelSource =
      this.#dshKernelPin !== undefined ? await this.#readVerifiedDshKernel() : undefined;
    if (this.#disposed) throw new HostExecutorDisposed();

    const graph = materializeWorkerdModuleGraph({
      hostSource,
      ...(dshKernelSource !== undefined ? { dshKernelSource } : {}),
      ...(this.#preBuiltModules !== undefined ? { preBuiltModules: this.#preBuiltModules } : {}),
      ...(this.#extraModules !== undefined ? { extraModules: this.#extraModules } : {}),
      ...(this.#moduleRoles !== undefined ? { moduleRoles: this.#moduleRoles } : {}),
      ...(this.#allowKernelWorkerdCompat !== undefined
        ? { allowKernelWorkerdCompat: this.#allowKernelWorkerdCompat }
        : {}),
    });

    const effectiveHostKey = computeExecutorHostKey({
      appId: this.#appId,
      environment: this.#environment,
      kernel: this.#kernel,
      hostArtifactDigest: graph.digest.hostModuleDigest,
      hostInterfaceVersion: this.#interfaceVersion,
      adapterGraphDigest: graph.digest.adapterGraphDigest,
      moduleGraphDigest: graph.digest.graphDigest,
      runConfig: this.#runConfig,
      ...(this.#policyDigest !== undefined ? { policyDigest: this.#policyDigest } : {}),
      ...(graph.digest.executedKernelDigest !== null
        ? {
            executedKernelDigest: graph.digest.executedKernelDigest,
            ...(this.#dshKernelPin?.sdkSha256 !== undefined
              ? { sdkSha256: this.#dshKernelPin.sdkSha256 }
              : {}),
          }
        : {}),
    });
    this.#effectiveHostKey = effectiveHostKey;

    const gatewayAnswer = this.#gateway.dispatch({
      hostKey: effectiveHostKey,
      hostSource,
      service,
      input: jsonInput,
      materializedGraph: graph,
      runConfig: this.#runConfig,
      ...(context !== undefined ? { context } : {}),
      ...(dshKernelSource !== undefined
        ? { dshKernelSource, dshKernelPin }
        : {}),
    });
    // The wall-clock deadline must fire even when the gateway never settles
    // (stalled backend). The losing gateway promise gets a no-op handler so a
    // late rejection can never surface as an unhandled rejection after the
    // timeout verdict has already been produced.
    gatewayAnswer.catch(() => {});
    const wallDeadlineMs = Math.min(
      this.#dispatchTimeoutMs,
      quota?.declaration.maxDispatchWallMs ?? this.#dispatchTimeoutMs,
    );
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        reject(
          new HostDispatchTimeout(service, {
            kind: 'wall-clock-deadline',
            timeoutMs: wallDeadlineMs,
          }),
        );
      }, wallDeadlineMs);
      deadlineTimer.unref?.();
    });
    let result;
    try {
      result = await Promise.race([gatewayAnswer, deadline]);
    } finally {
      clearTimeout(deadlineTimer);
    }

    const status = normalizeStatus(result.status);
    const text = bodyToText(result.body);

    if (status === 500 && text.startsWith(CONTRACT_VIOLATION_BODY_PREFIX)) {
      // The loader wraps a runtime hang-cancel in the contract-violation
      // sentence, but the semantically correct verdict for "the worker's code
      // hung" is the deterministic timeout class, not a broken artifact.
      if (text.includes(BACKEND_HANG_CANCEL_MARKER)) {
        throw new HostDispatchTimeout(service, { kind: 'backend-runtime-cancel' });
      }
      // Binding failure: no counter increments and lastDispatch is untouched.
      throw new HostModuleInvalid(
        `aiapp-core: the host bundle artifact (${this.#digest}) violates the HostModule contract: ` +
          `default export must expose a "services" record (loader answered: ${text})`,
      );
    }

    if (
      status === 500 &&
      (text.startsWith(MODULE_DIGEST_FAILURE_PREFIX) || text.startsWith(HOST_KEY_COLLISION_PREFIX))
    ) {
      // Pre-load digest verification failure: rejected before env.LOADER.get.
      throw new HostDispatchBindingRefused(
        service,
        `aiapp-core: loader refused dispatch for service ${service}: ${bodyErrorMessage(text)}`,
        text,
      );
    }

    const businessHandlerInvoked =
      result.businessHandlerInvoked ?? (status !== 404 && status !== 400);
    const verifiedModules = result.actualAudit?.modules ?? graph.digest.modules;

    const bodyVerdict = verdictOfDownstreamBody(text);
    this.#lastDispatch = {
      service,
      status,
      responseSnippet: bodyVerdict.excerpt.slice(0, 120),
      runtime: 'workerd',
      hostKey: effectiveHostKey,
      releaseId: releaseId ?? null,
      businessHandlerInvoked,
      moduleGraphDigest: result.actualAudit?.graphDigest ?? graph.digest.graphDigest,
      adapterGraphDigest: result.actualAudit?.adapterGraphDigest ?? graph.digest.adapterGraphDigest,
      executedKernelDigest:
        result.actualAudit?.executedKernelDigest ?? graph.digest.executedKernelDigest,
      modules: verifiedModules.map((m) => ({ ...m })),
    };

    // Past contract & digest checks: worker isolate answered the lookup/dispatch.
    this.#loaderCalls += 1;
    if (this.#loads === 0) {
      this.#loads = 1;
    }
    if (businessHandlerInvoked) {
      this.#dispatches += 1;
    } else if (status === 404) {
      this.#unregisteredRejects += 1;
    }

    if (status === 404) throw new HostServiceNotFound(service);
    if (status !== 200) {
      throw new HostDispatchFailed(
        service,
        status,
        `aiapp-core: loader answered ${status} for service ${service}: ${bodyErrorMessage(text)}`,
        text,
      );
    }
    if (typeof result.body === 'string') {
      if (result.body.trim() === '') return undefined;
      let parsedBody: unknown;
      try {
        parsedBody = parseSafeJson(result.body);
      } catch (err) {
        const forbidden = forbiddenKeyOfUnsafeJson(err);
        if (forbidden !== null) {
          throw new HostDispatchFailed(
            service,
            200,
            `aiapp-core: loader returned unsafe JSON 200 body for service ${service}: forbidden key "${forbidden}"`,
          );
        }
        throw new HostDispatchFailed(
          service,
          200,
          `aiapp-core: loader returned a non-JSON 200 body for service ${service}: invalid JSON payload`,
        );
      }
      return parsedBody;
    }
    return result.body;
  }

  /** Snapshot of this executor's separated loader/business counters and last-dispatch evidence. */
  info(): HostDispatchInfo {
    return {
      loads: this.#loads,
      dispatches: this.#dispatches,
      businessDispatches: this.#dispatches,
      loaderCalls: this.#loaderCalls,
      unregisteredRejects: this.#unregisteredRejects,
      lastDispatch: this.#lastDispatch
        ? {
            ...this.#lastDispatch,
            modules: this.#lastDispatch.modules.map((m) => ({ ...m })),
          }
        : null,
    };
  }

  /**
   * Snapshot of this executor's downstream circuit breaker (P28 Face C). A
   * dedicated observation surface — the `info()` counter surface stays frozen.
   */
  breakerState(): HostCircuitState {
    const breaker = this.#breaker;
    if (breaker === undefined) {
      return { state: 'disabled' };
    }
    if (this.#circuitProbeInFlight) {
      return { state: 'half-open', failureThreshold: breaker.failureThreshold };
    }
    if (this.#circuitFailures >= breaker.failureThreshold) {
      return {
        state: 'open',
        consecutiveFailures: this.#circuitFailures,
        failureThreshold: breaker.failureThreshold,
        msUntilProbe: Math.max(0, breaker.cooldownMs - (Date.now() - this.#circuitOpenedAtMs)),
      };
    }
    return {
      state: 'closed',
      consecutiveFailures: this.#circuitFailures,
      failureThreshold: breaker.failureThreshold,
    };
  }

  /** Retire this executor. Idempotent. */
  async dispose(): Promise<void> {
    this.#disposed = true;
  }

  /**
   * Read and SHA-256 verify the host artifact from disk before EVERY dispatch
   * (never memoized): tampering the bytes while the executor is in service
   * rejects the next dispatch, and repairing them restores dispatch without a
   * new executor.
   */
  async #readVerifiedSource(): Promise<string> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.#artifactPath);
    } catch (err) {
      throw new Error(
        `aiapp-core: host artifact ${this.#digest} unreadable from the artifact store ` +
          `(fs error ${fsErrCode(err)})`,
      );
    }
    const computed = `sha256:${sha256Hex(bytes)}`;
    if (computed !== this.#digest) {
      throw new HostArtifactDigestMismatch(this.#digest, computed);
    }
    return bytes.toString('utf8');
  }

  /**
   * Read and SHA-256 verify the pinned DSH kernel base artifact from disk before
   * EVERY dispatch (never memoized, zero fallback).
   */
  async #readVerifiedDshKernel(): Promise<string> {
    const pin = this.#dshKernelPin;
    const kernelPath = this.#dshKernelPath;
    if (pin === undefined || kernelPath === undefined) {
      throw new Error('aiapp-core: internal error: dshKernelPin missing during kernel verification');
    }
    if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
      throw new Error('aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256');
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(kernelPath);
    } catch (err) {
      throw new Error(
        `aiapp-core: dsh-kernel-base artifact ${pin.runtimeArtifactSha256} missing or ` +
          `unreadable from the artifact store (fs error ${fsErrCode(err)})`,
      );
    }
    const computed = `sha256:${sha256Hex(bytes)}`;
    if (computed !== pin.runtimeArtifactSha256) {
      throw new HostArtifactDigestMismatch(pin.runtimeArtifactSha256, computed);
    }
    return bytes.toString('utf8');
  }
}
