import { billingPayerForPolicy, type BillingPayer } from '../contracts/billing.js';
import { ContractError } from '../contracts/errors.js';
import { canonicalJson, sha256Hex } from '../contracts/hash.js';
import { parseSafeJson } from '../contracts/safe-json.js';
import type { DshKernelPin, ServiceSideEffect } from '../contracts/types.js';
import { createAppScopedCapabilityBridge, type AppScopedKvStore } from './app-capability-bridge.js';
import { evaluateDevOnlyDispatchGate } from './dev-profile-gate.js';
import {
  createPluginIsolateDispatcher,
  type IsolateDispatchOutcome,
  type IsolateWorkerConfig,
  type LoaderPlugin,
} from './isolate-dispatcher.js';
import {
  materializeWorkerdModuleGraph,
  type MaterializedWorkerdGraph,
} from './loader/module-graph.js';
import {
  canonicalRequestOrigin,
  HostedCatalogUnavailableError,
  type HostedArtifactFace,
  type HostedCatalogFace,
  type HostedEntryResolution,
  type HostedManagedServiceResolution,
  type HostedResponse,
} from './hosted-entry.js';
import { BASELINE_SECURITY_HEADERS } from './security-headers.js';
import { checkDeclaredContentLength, readResponseBodyBounded } from './response-body-bounded.js';
import { mintWebSessionToken } from './web-session-token.js';

type BoundedBodyReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: 'timeout' | 'too_large' | 'read_error' };

async function readBoundedResponseWithDeadline(
  res: Response,
  maxBytes: number,
  deadlineAtMs: number,
): Promise<BoundedBodyReadResult> {
  const lengthVerdict = checkDeclaredContentLength(res, maxBytes);
  if (lengthVerdict !== 'ok') {
    await res.body?.cancel().catch(() => {});
    return { ok: false, reason: lengthVerdict === 'too_large' ? 'too_large' : 'read_error' };
  }
  const reader = res.body?.getReader();
  if (reader === undefined) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const remainingMs = Math.max(1, deadlineAtMs - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => {});
      reject(new Error('service dispatch body timeout'));
    }, remainingMs);
    timer.unref?.();
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const readLoop = async (): Promise<Uint8Array> => {
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        total += read.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('byte limit');
        }
        chunks.push(read.value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    };
    const bytes = await Promise.race([readLoop(), timeoutPromise]);
    return { ok: true, bytes };
  } catch (err) {
    if (timedOut) {
      return { ok: false, reason: 'timeout' };
    }
    if (err instanceof Error && err.message === 'byte limit') {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: false, reason: 'read_error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}

/** Worker config the loader seam hands to the `env.LOADER` binding. */
export type HostedLoaderWorkerConfig = IsolateWorkerConfig;

/** A dynamically loaded worker isolate served by the `env.LOADER` binding. */
export interface HostedLoadedWorker {
  getEntrypoint(): { fetch(request: Request): Promise<Response> };
}

/** Structural shape of the `env.LOADER` Dynamic Worker Loader binding. */
export interface HostedLoaderBinding {
  get(
    key: string,
    factory: (env: unknown) => Promise<HostedLoaderWorkerConfig>,
  ): Promise<HostedLoadedWorker>;
}

export const HOSTED_MIN_RESERVE_MILLI_CREDITS = 3;

export interface HostedSponsorGate {
  checkSponsorPool(
    appId: string,
  ): Promise<{ readonly allowed: boolean; readonly balanceMilliCredits: number; readonly unavailable?: boolean }>;
  reserveHostingBudget?(input: {
    readonly appId: string;
    readonly operationId: string;
    readonly maxMilliCredits: number;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly status: 402 | 409 | 503; readonly error: string }>;
  releaseHostingBudget?(input: {
    readonly appId: string;
    readonly operationId: string;
  }): Promise<void | { readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string }>;
  recordHostingUsage(usage: {
    readonly appId: string;
    readonly eventId: string;
    readonly reservationId?: string;
    readonly requests: number;
    readonly computeMs: number;
    readonly egressBytes: number;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly status: 402 | 409 | 503; readonly error: string }>;
}

export interface StoreHostedSponsorGateOptions {
  readonly origin: string;
  readonly serviceToken: string;
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
}

export function createStoreHostedSponsorGate(options: StoreHostedSponsorGateOptions): HostedSponsorGate {
  const baseOrigin = options.origin.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 10_000;

  return {
    async checkSponsorPool(appId: string) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(`${baseOrigin}/api/hosted-apps/hosting-gate/${encodeURIComponent(appId)}`, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            accept: 'application/json',
            'x-aiapp-billing-service-token': options.serviceToken,
          },
          signal: controller.signal,
        });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400) || !res.ok) {
          await res.body?.cancel().catch(() => {});
          return { allowed: false, balanceMilliCredits: 0, unavailable: true };
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          await readResponseBodyBounded(res, 65_536),
        );
        const parsed = parseSafeJson(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return { allowed: false, balanceMilliCredits: 0, unavailable: true };
        }
        const allowed = Reflect.get(parsed, 'allowed') === true;
        const rawBal = Reflect.get(parsed, 'balanceMilliCredits');
        const balanceMilliCredits =
          typeof rawBal === 'number' && Number.isSafeInteger(rawBal) && rawBal >= 0 ? rawBal : 0;
        return { allowed, balanceMilliCredits };
      } catch {
        return { allowed: false, balanceMilliCredits: 0, unavailable: true };
      } finally {
        clearTimeout(timer);
      }
    },

    async reserveHostingBudget(input) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(
          `${baseOrigin}/api/hosted-apps/hosting-gate/${encodeURIComponent(input.appId)}/reserve`,
          {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              'x-aiapp-billing-service-token': options.serviceToken,
            },
            body: JSON.stringify({
              operationId: input.operationId,
              maxMilliCredits: input.maxMilliCredits,
            }),
            signal: controller.signal,
          },
        );
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel().catch(() => {});
          return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          if (res.status === 402) {
            return { ok: false, status: 402, error: 'sponsor_pool_exhausted' };
          }
          if (res.status === 409) {
            return { ok: false, status: 409, error: 'sponsor_meter_conflict' };
          }
          return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          await readResponseBodyBounded(res, 65_536),
        );
        const parsed = parseSafeJson(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Reflect.get(parsed, 'ok') !== true) {
          return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
        }
        return { ok: true };
      } catch {
        return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
      } finally {
        clearTimeout(timer);
      }
    },

    async releaseHostingBudget(input) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(
          `${baseOrigin}/api/hosted-apps/hosting-gate/${encodeURIComponent(input.appId)}/release`,
          {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              'x-aiapp-billing-service-token': options.serviceToken,
            },
            body: JSON.stringify({ operationId: input.operationId }),
            signal: controller.signal,
          },
        );
        await res.body?.cancel().catch(() => {});
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
          return { ok: false as const, status: 503, error: 'hosted_release_redirect_refused' };
        }
        if (!res.ok) {
          return {
            ok: false as const,
            status: res.status === 409 ? 409 : res.status >= 400 && res.status < 500 ? res.status : 503,
            error: `hosted_release_http_${res.status}`,
          };
        }
        return { ok: true as const };
      } catch {
        return { ok: false as const, status: 503, error: 'hosted_release_unreachable' };
      } finally {
        clearTimeout(timer);
      }
    },

    async recordHostingUsage(usage) {
      const events: Array<{ eventId: string; kind: string; quantity: number }> = [
        {
          eventId: `${usage.eventId}-req`,
          kind: 'requests',
          quantity: Math.max(1, Math.trunc(usage.requests)),
        },
      ];
      if (usage.computeMs >= 1) {
        events.push({
          eventId: `${usage.eventId}-cpu`,
          kind: 'compute_milliseconds',
          quantity: Math.trunc(usage.computeMs),
        });
      }
      if (usage.egressBytes >= 1) {
        events.push({
          eventId: `${usage.eventId}-egr`,
          kind: 'egress_bytes',
          quantity: Math.trunc(usage.egressBytes),
        });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(`${baseOrigin}/api/hosted-apps/meter/charge`, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'x-aiapp-billing-service-token': options.serviceToken,
          },
          body: JSON.stringify({
            appId: usage.appId,
            batchKey: usage.eventId,
            ...(usage.reservationId !== undefined ? { reservationId: usage.reservationId } : {}),
            events,
          }),
          signal: controller.signal,
        });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel().catch(() => {});
          return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          if (res.status === 402) {
            return { ok: false, status: 402, error: 'sponsor_pool_exhausted' };
          }
          if (res.status === 409) {
            return { ok: false, status: 409, error: 'sponsor_meter_conflict' };
          }
          return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          await readResponseBodyBounded(res, 65_536),
        );
        const parsed = parseSafeJson(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Reflect.get(parsed, 'ok') !== true) {
          return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
        }
        return { ok: true };
      } catch {
        return { ok: false, status: 503, error: 'sponsor_meter_unavailable' };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface PendingHostedSettlementRecord {
  readonly appId: string;
  readonly eventId: string;
  readonly reservationId?: string;
  readonly action?: 'settle' | 'release';
  readonly requests: number;
  readonly computeMs: number;
  readonly egressBytes: number;
  readonly attempts?: number;
  readonly lastError?: string | null;
}

export interface PendingHostedSettlementStore {
  save(record: PendingHostedSettlementRecord, lastError?: string): Promise<void>;
  listDue(limit: number): Promise<readonly PendingHostedSettlementRecord[]>;
  markResolved(eventId: string): Promise<void>;
  recordAttemptFailure(eventId: string, lastError: string): Promise<void>;
  markTerminalFailure(eventId: string, lastError: string): Promise<void>;
}

interface PendingSettlementD1Prepared {
  bind(...values: unknown[]): PendingSettlementD1Prepared;
  all(): Promise<{ readonly results?: readonly Record<string, unknown>[] }>;
  run(): Promise<unknown>;
}

interface PendingSettlementD1Like {
  prepare(query: string): PendingSettlementD1Prepared;
}

export function createD1PendingHostedSettlementStore(db: PendingSettlementD1Like): PendingHostedSettlementStore {
  return {
    async save(record, lastError) {
      const now = Date.now();
      await db
        .prepare(
          `INSERT INTO pending_hosted_settlements
            (event_id, app_id, reservation_id, requests, compute_ms, egress_bytes, status, attempts, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
           ON CONFLICT(event_id) DO UPDATE SET
            last_error = excluded.last_error,
            updated_at = excluded.updated_at`,
        )
        .bind(
          record.eventId,
          record.appId,
          record.reservationId ?? null,
          record.requests,
          record.computeMs,
          record.egressBytes,
          lastError ?? null,
          now,
          now,
        )
        .run();
    },
    async listDue(limit) {
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const res = await db
        .prepare(
          `SELECT event_id, app_id, reservation_id, requests, compute_ms, egress_bytes, attempts, last_error
             FROM pending_hosted_settlements
            WHERE status = 'pending'
            ORDER BY updated_at ASC
            LIMIT ?`,
        )
        .bind(safeLimit)
        .all();
      const rows: PendingHostedSettlementRecord[] = [];
      for (const row of res.results ?? []) {
        const eventId = row['event_id'];
        const appId = row['app_id'];
        const reservationId = row['reservation_id'];
        const requests = row['requests'];
        const computeMs = row['compute_ms'];
        const egressBytes = row['egress_bytes'];
        const attempts = row['attempts'];
        const lastError = row['last_error'];
        if (
          typeof eventId !== 'string' ||
          typeof appId !== 'string' ||
          typeof requests !== 'number' ||
          typeof computeMs !== 'number' ||
          typeof egressBytes !== 'number'
        ) {
          continue;
        }
        rows.push({
          appId,
          eventId,
          ...(typeof reservationId === 'string' ? { reservationId } : {}),
          action: eventId.startsWith('release-') && requests === 0 ? 'release' : 'settle',
          requests,
          computeMs,
          egressBytes,
          attempts: typeof attempts === 'number' ? attempts : 0,
          lastError: typeof lastError === 'string' ? lastError : null,
        });
      }
      return rows;
    },
    async markResolved(eventId) {
      await db.prepare('DELETE FROM pending_hosted_settlements WHERE event_id = ?').bind(eventId).run();
    },
    async recordAttemptFailure(eventId, lastError) {
      await db
        .prepare(
          'UPDATE pending_hosted_settlements SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE event_id = ?',
        )
        .bind(lastError, Date.now(), eventId)
        .run();
    },
    async markTerminalFailure(eventId, lastError) {
      await db
        .prepare(
          "UPDATE pending_hosted_settlements SET status = 'terminal_failure', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE event_id = ?",
        )
        .bind(lastError, Date.now(), eventId)
        .run();
    },
  };
}

export async function reconcilePendingHostedSettlements(
  store: PendingHostedSettlementStore,
  sponsorGate: HostedSponsorGate,
  limit = 25,
): Promise<{ readonly processed: number; readonly resolved: number; readonly retained: number }> {
  const due = await store.listDue(limit);
  let resolved = 0;
  let retained = 0;
  for (const record of due) {
    if (record.action === 'release') {
      const releaseFn = sponsorGate.releaseHostingBudget;
      if (releaseFn === undefined || record.reservationId === undefined) {
        await store.markTerminalFailure(record.eventId, 'release_unconfigured');
        retained += 1;
        continue;
      }
      let releaseOutcome: Awaited<ReturnType<NonNullable<HostedSponsorGate['releaseHostingBudget']>>>;
      try {
        releaseOutcome = await releaseFn({
          appId: record.appId,
          operationId: record.reservationId,
        });
      } catch (err) {
        await store.recordAttemptFailure(record.eventId, err instanceof Error ? err.message : String(err));
        retained += 1;
        continue;
      }
      if (releaseOutcome === undefined || releaseOutcome.ok) {
        await store.markResolved(record.eventId);
        resolved += 1;
      } else if (releaseOutcome.status === 503) {
        await store.recordAttemptFailure(record.eventId, releaseOutcome.error);
        retained += 1;
      } else {
        await store.markTerminalFailure(record.eventId, `${releaseOutcome.status}:${releaseOutcome.error}`);
        retained += 1;
      }
      continue;
    }

    let outcome: Awaited<ReturnType<typeof sponsorGate.recordHostingUsage>>;
    try {
      outcome = await sponsorGate.recordHostingUsage({
        appId: record.appId,
        eventId: record.eventId,
        ...(record.reservationId !== undefined ? { reservationId: record.reservationId } : {}),
        requests: record.requests,
        computeMs: record.computeMs,
        egressBytes: record.egressBytes,
      });
    } catch (err) {
      await store.recordAttemptFailure(record.eventId, err instanceof Error ? err.message : String(err));
      retained += 1;
      continue;
    }
    if (outcome.ok) {
      await store.markResolved(record.eventId);
      resolved += 1;
    } else if (outcome.status === 503) {
      await store.recordAttemptFailure(record.eventId, outcome.error);
      retained += 1;
    } else {
      await store.markTerminalFailure(record.eventId, `${outcome.status}:${outcome.error}`);
      retained += 1;
    }
  }
  return { processed: due.length, resolved, retained };
}

export interface HostedDispatchRequestInput {
  readonly method: string;
  readonly url: string;
  /** Raw request body as read once by the caller; null for bodyless methods. */
  readonly bodyText: string | null;
  readonly catalog: HostedCatalogFace;
  readonly artifacts: HostedArtifactFace;
  /** `env.LOADER` binding; null = dispatch face not provisioned (404). */
  readonly loader: HostedLoaderBinding | null;
  readonly sponsorGate?: HostedSponsorGate;
  readonly pendingSettlementStore?: PendingHostedSettlementStore;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const HOST_MODULE_ROLE = 'host-module';
const ISOLATE_MAIN_MODULE = 'main.js';
const ISOLATE_COMPATIBILITY_DATE = '2026-07-12';
const ISOLATE_COMPATIBILITY_FLAGS: readonly string[] = ['nodejs_compat'];
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function textBody(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...BASELINE_SECURITY_HEADERS, 'cache-control': 'no-store', ...extra };
}

function emptyResponse(status: number): HostedResponse {
  return { status, headers: baseHeaders({ 'content-length': '0' }), body: null };
}

function constantTextResponse(status: number, text: string, extra: Record<string, string> = {}): HostedResponse {
  const body = textBody(text);
  return {
    status,
    headers: baseHeaders({
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(body.byteLength),
      ...extra,
    }),
    body,
  };
}

function refusalResponse(
  code: string,
  detail: string,
  status: number,
  extra: Record<string, string> = {},
): HostedResponse {
  const body = textBody(JSON.stringify({ outcome: 'refuse', code, detail }));
  return {
    status,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      ...extra,
    }),
    body,
  };
}

function dispatchedResponse(status: number, bodyText: string, releaseId: string): HostedResponse {
  const body = textBody(bodyText);
  return {
    status,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      'x-aiapp-release': releaseId,
    }),
    body,
  };
}

function isDisallowedServiceResponseStatus(res: Response): boolean {
  return (
    res.type === 'opaqueredirect' ||
    (res.status >= 300 && res.status < 400) ||
    res.status < 200 ||
    res.status > 599
  );
}

function methodNotAllowedResponse(): HostedResponse {
  const body = textBody(JSON.stringify({ error: 'method-not-allowed', message: 'POST required' }));
  return {
    status: 405,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      allow: 'POST',
    }),
    body,
  };
}

function pinnedHostModuleDigest(artifacts: HostedEntryResolution & { status: 'ok' }): string | null {
  const matches = artifacts.artifacts.filter((artifact) => artifact.role === HOST_MODULE_ROLE);
  if (matches.length > 1) {
    throw new HostedCatalogUnavailableError('catalog unavailable', {
      cause: new Error('catalog inconsistent: multiple host-module artifacts in one release'),
    });
  }
  const digest = matches[0]?.digest;
  return typeof digest === 'string' && SHA256_DIGEST_RE.test(digest) ? digest : null;
}

interface HostedIsolateCacheScope {
  readonly appId?: string;
  readonly hasAppData?: boolean;
  readonly executedKernelDigest?: string;
  readonly adapterGraphDigest?: string;
  readonly moduleGraphDigest?: string;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function assertValidHostedDshKernelPin(pin: DshKernelPin): void {
  if (
    typeof pin.upstreamTag !== 'string' ||
    pin.upstreamTag.length === 0 ||
    CONTROL_CHAR_RE.test(pin.upstreamTag) ||
    typeof pin.version !== 'string' ||
    pin.version.length === 0 ||
    CONTROL_CHAR_RE.test(pin.version) ||
    typeof pin.commit !== 'string' ||
    pin.commit.length === 0 ||
    CONTROL_CHAR_RE.test(pin.commit) ||
    typeof pin.pluginInterfaceVersion !== 'number' ||
    !Number.isSafeInteger(pin.pluginInterfaceVersion) ||
    pin.pluginInterfaceVersion < 1 ||
    typeof pin.runtimeArtifactSha256 !== 'string' ||
    !SHA256_DIGEST_RE.test(pin.runtimeArtifactSha256)
  ) {
    throw new Error('aiapp-core: invalid dsh kernel pin');
  }
  if (pin.sdkSha256 !== undefined) {
    if (typeof pin.sdkSha256 !== 'string' || !SHA256_DIGEST_RE.test(pin.sdkSha256)) {
      throw new Error('aiapp-core: invalid dsh kernel sdk digest');
    }
    if (pin.sdkSha256 === pin.runtimeArtifactSha256) {
      throw new Error('aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256');
    }
  }
}

function toHostedWorkerModules(
  modules: Readonly<Record<string, string>>,
): Record<string, { js: string }> {
  const out: Record<string, { js: string }> = {};
  for (const name of Object.getOwnPropertyNames(modules)) {
    const src = modules[name];
    if (typeof src === 'string') {
      out[name] = { js: src };
    }
  }
  return out;
}

function buildGatewayDshKernelHeaders(
  pin: DshKernelPin,
  graph: MaterializedWorkerdGraph,
): Record<string, string> {
  const executedKernelDigest = graph.digest.executedKernelDigest;
  const executedKernelByteSize = graph.digest.executedKernelByteSize;
  if (executedKernelDigest === null || executedKernelByteSize === null) {
    throw new Error('aiapp-core: materialized DSH module graph is missing dsh-kernel-base.js');
  }
  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === executedKernelDigest) {
    throw new Error('aiapp-core: dshKernel.sdkSha256 must not equal executedKernelDigest');
  }
  return {
    'x-aiapp-dsh-kernel-pin': JSON.stringify({
      upstreamTag: pin.upstreamTag,
      version: pin.version,
      commit: pin.commit,
      pluginInterfaceVersion: pin.pluginInterfaceVersion,
    }),
    'x-aiapp-executed-module-graph': JSON.stringify({
      executedKernelDigest,
      executedKernelByteSize,
      graphDigest: graph.digest.graphDigest,
      adapterGraphDigest: graph.digest.adapterGraphDigest,
      modules: graph.digest.modules,
      targetTransforms: graph.kernelMaterialization?.targetTransforms ?? [],
      transformedForWorkerd: graph.kernelMaterialization?.transformedForWorkerd ?? false,
      sourceArtifactSha256: graph.kernelMaterialization?.inputDigest ?? null,
    }),
  };
}

/**
 * The `env.LOADER` Dynamic Worker Loader binding caches isolates by key across
 * requests and keeps the limits of the first creation, so this key — not the
 * caller-supplied handle key — decides cross-dispatch reuse. Same key therefore
 * implies the same releaseId, the same attested module digest (and full DSH
 * kernel + adapter + module graph digests when pinned), the same compatibility
 * settings and the same limits; a cache hit can never serve module bytes other
 * than the ones this config pins.
 */
function hostedIsolateCacheKey(
  releaseId: string,
  moduleDigest: string,
  config: HostedLoaderWorkerConfig,
  extraScope?: HostedIsolateCacheScope,
): string {
  return `aiapp-hosted-dispatch:${sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      releaseId,
      moduleDigest,
      compatibilityDate: config.compatibilityDate,
      compatibilityFlags: [...config.compatibilityFlags].sort(),
      mainModule: config.mainModule,
      limits: { cpuMs: config.limits.cpuMs, subRequests: config.limits.subRequests },
      globalOutbound: null,
      ...(extraScope?.appId !== undefined ? { appId: extraScope.appId } : {}),
      ...(extraScope?.hasAppData !== undefined ? { hasAppData: extraScope.hasAppData } : {}),
      ...(extraScope?.executedKernelDigest !== undefined
        ? { executedKernelDigest: extraScope.executedKernelDigest }
        : {}),
      ...(extraScope?.adapterGraphDigest !== undefined
        ? { adapterGraphDigest: extraScope.adapterGraphDigest }
        : {}),
      ...(extraScope?.moduleGraphDigest !== undefined
        ? { moduleGraphDigest: extraScope.moduleGraphDigest }
        : {}),
    }),
  )}`;
}

function createHostedLoaderPlugin(
  loader: HostedLoaderBinding,
  releaseId: string,
  extraScope?: HostedIsolateCacheScope,
  getResolvedDshContext?: () => { readonly pin: DshKernelPin; readonly graph: MaterializedWorkerdGraph } | null,
): LoaderPlugin {
  return {
    async get(_callerKey, makeWorker) {
      const config = await makeWorker({ plugins: [] });
      const dshCtx = getResolvedDshContext?.() ?? null;
      if (dshCtx !== null) {
        const executedKernelDigest = dshCtx.graph.digest.executedKernelDigest;
        if (executedKernelDigest === null) {
          throw new Error('aiapp-core: isolate load failed');
        }
        const hostModuleDigest = dshCtx.graph.digest.hostModuleDigest;
        const gatewayHeaders = buildGatewayDshKernelHeaders(dshCtx.pin, dshCtx.graph);
        const cacheKey = hostedIsolateCacheKey(releaseId, hostModuleDigest, config, {
          ...extraScope,
          executedKernelDigest,
          adapterGraphDigest: dshCtx.graph.digest.adapterGraphDigest,
          moduleGraphDigest: dshCtx.graph.digest.graphDigest,
        });
        const stub = await loader.get(cacheKey, async () => config);
        if (stub === null) {
          throw new Error('aiapp-core: isolate load failed');
        }
        return {
          entrypoint: { getEntrypoint: () => stub.getEntrypoint() },
          artifactDigest: hostModuleDigest,
          gatewayHeaders,
        };
      }
      const mainModule = config.modules[config.mainModule];
      const mainModuleText = typeof mainModule === 'string' ? mainModule : mainModule?.js;
      if (typeof mainModuleText !== 'string') {
        throw new Error('aiapp-core: isolate load failed');
      }
      const moduleDigest = `sha256:${sha256Hex(mainModuleText)}`;
      const stub = await loader.get(hostedIsolateCacheKey(releaseId, moduleDigest, config, extraScope), async () => config);
      if (stub === null) {
        throw new Error('aiapp-core: isolate load failed');
      }
      return {
        entrypoint: { getEntrypoint: () => stub.getEntrypoint() },
        artifactDigest: moduleDigest,
      };
    },
  };
}

export async function handleHostedDispatchRequest(
  input: HostedDispatchRequestInput,
): Promise<HostedResponse> {
  const origin = canonicalRequestOrigin(input.url);
  if (origin === null) {
    return emptyResponse(404);
  }
  if (input.method.toUpperCase() !== 'POST') {
    return methodNotAllowedResponse();
  }
  if (input.loader === null) {
    return emptyResponse(404);
  }

  let resolution: HostedEntryResolution;
  try {
    resolution = await input.catalog.resolveEntry(origin);
  } catch {
    return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
  }
  if (resolution.status !== 'ok') {
    return emptyResponse(404);
  }
  if (resolution.hostDepsRevoked) {
    return constantTextResponse(410, 'aiapp-core: dispatch revoked\n');
  }
  if (resolution.devOnly === true) {
    const devGate = evaluateDevOnlyDispatchGate({
      environment: resolution.environment === 'dev' ? 'dev' : 'production',
      runtimeMode: 'dev-only',
    });
    if (devGate.gate === 'refuse') {
      return refusalResponse(devGate.code, devGate.detail, devGate.httpStatus);
    }
  }
  if (!SHA256_DIGEST_RE.test(resolution.releaseId)) {
    return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
  }

  let hostDigest: string | null;
  try {
    hostDigest = pinnedHostModuleDigest(resolution);
  } catch {
    return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
  }
  if (hostDigest === null) {
    return emptyResponse(404);
  }
  const dshKernelPin = resolution.dshKernel;
  if (dshKernelPin !== undefined) {
    try {
      assertValidHostedDshKernelPin(dshKernelPin);
    } catch {
      return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
    }
  }

  let document: unknown;
  try {
    document = parseSafeJson(input.bodyText ?? '');
  } catch {
    return constantTextResponse(400, 'aiapp-core: dispatch request rejected\n');
  }

  let reservationId: string | undefined;
  const releaseReserved = async (): Promise<void> => {
    if (reservationId === undefined || input.sponsorGate?.releaseHostingBudget === undefined) return;
    const opId = reservationId;
    reservationId = undefined;
    let releaseOutcome:
      | Awaited<ReturnType<NonNullable<HostedSponsorGate['releaseHostingBudget']>>>
      | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        releaseOutcome = await input.sponsorGate.releaseHostingBudget({
          appId: resolution.appId,
          operationId: opId,
        });
        if (releaseOutcome === undefined || releaseOutcome.ok || releaseOutcome.status !== 503) {
          break;
        }
      } catch (err) {
        releaseOutcome = {
          ok: false,
          status: 503,
          error: err instanceof Error ? err.message : 'hosted_release_transient_failure',
        };
      }
    }
    if (releaseOutcome !== undefined && !releaseOutcome.ok) {
      const isTransient503 = releaseOutcome.status === 503;
      const failureLabel = isTransient503
        ? releaseOutcome.error
        : `${releaseOutcome.status}:${releaseOutcome.error}`;
      const releaseRecord: PendingHostedSettlementRecord = {
        appId: resolution.appId,
        eventId: `release-${opId}`,
        reservationId: opId,
        action: 'release',
        requests: 0,
        computeMs: 0,
        egressBytes: 0,
      };
      if (input.pendingSettlementStore !== undefined) {
        try {
          await input.pendingSettlementStore.save(releaseRecord, failureLabel);
          if (!isTransient503) {
            await input.pendingSettlementStore.markTerminalFailure(releaseRecord.eventId, failureLabel);
          }
        } catch (saveErr) {
          console.error(
            JSON.stringify({
              component: 'aiapp-core-hosted',
              kind: 'pending_release_save_failed',
              appId: releaseRecord.appId,
              eventId: releaseRecord.eventId,
              reservationId: opId,
              error: saveErr instanceof Error ? saveErr.message : String(saveErr),
            }),
          );
        }
      } else {
        console.error(
          JSON.stringify({
            component: 'aiapp-core-hosted',
            kind: 'pending_release_unpersisted',
            appId: releaseRecord.appId,
            eventId: releaseRecord.eventId,
            reservationId: opId,
            error: failureLabel,
          }),
        );
      }
    }
  };

  if (input.sponsorGate !== undefined) {
    if (typeof input.sponsorGate.reserveHostingBudget === 'function') {
      const opId = crypto.randomUUID();
      const reserved = await input.sponsorGate.reserveHostingBudget({
        appId: resolution.appId,
        operationId: opId,
        maxMilliCredits: HOSTED_MIN_RESERVE_MILLI_CREDITS,
      });
      if (!reserved.ok) {
        if (reserved.status === 409) {
          return refusalResponse('sponsor_meter_conflict', reserved.error, 409);
        }
        if (reserved.status === 503) {
          return refusalResponse('sponsor_meter_unavailable', reserved.error, 503);
        }
        return refusalResponse('sponsor_pool_exhausted', 'app sponsor pool is exhausted (freeAllowance=0)', 402);
      }
      reservationId = opId;
    } else {
      const gate = await input.sponsorGate.checkSponsorPool(resolution.appId);
      if (gate.unavailable === true) {
        return refusalResponse('sponsor_meter_unavailable', 'app sponsor meter unavailable', 503);
      }
      if (!gate.allowed) {
        return refusalResponse('sponsor_pool_exhausted', 'app sponsor pool is exhausted (freeAllowance=0)', 402);
      }
    }
  }

  const startedAt = performance.now();
  let resolvedDshGraph: MaterializedWorkerdGraph | null = null;
  const dispatcher = createPluginIsolateDispatcher({
    loader: createHostedLoaderPlugin(
      input.loader,
      resolution.releaseId,
      undefined,
      () =>
        dshKernelPin !== undefined && resolvedDshGraph !== null
          ? { pin: dshKernelPin, graph: resolvedDshGraph }
          : null,
    ),
    bindWorker: async (_key, _env, policy) => {
      resolvedDshGraph = null;
      const bytes = await input.artifacts.loadArtifact(hostDigest);
      if (bytes === null) {
        throw new Error('aiapp-core: dispatch artifact unavailable');
      }
      let moduleText: string;
      try {
        moduleText = UTF8_DECODER.decode(bytes);
      } catch {
        throw new Error('aiapp-core: dispatch artifact unavailable');
      }
      if (dshKernelPin !== undefined) {
        const kernelBytes = await input.artifacts.loadArtifact(dshKernelPin.runtimeArtifactSha256);
        if (
          kernelBytes === null ||
          !(await verifyArtifactSha256(kernelBytes, dshKernelPin.runtimeArtifactSha256))
        ) {
          throw new Error('aiapp-core: dispatch kernel artifact unavailable');
        }
        let kernelText: string;
        try {
          kernelText = UTF8_DECODER.decode(kernelBytes);
        } catch {
          throw new Error('aiapp-core: dispatch kernel artifact unavailable');
        }
        const graph = materializeWorkerdModuleGraph({
          hostSource: moduleText,
          dshKernelSource: kernelText,
        });
        if (
          graph.digest.executedKernelDigest === null ||
          (dshKernelPin.sdkSha256 !== undefined &&
            dshKernelPin.sdkSha256 === graph.digest.executedKernelDigest)
        ) {
          throw new Error('aiapp-core: dispatch kernel graph invalid');
        }
        resolvedDshGraph = graph;
        return {
          compatibilityDate: ISOLATE_COMPATIBILITY_DATE,
          compatibilityFlags: ISOLATE_COMPATIBILITY_FLAGS,
          mainModule: graph.mainModule,
          modules: toHostedWorkerModules(graph.modules),
          env: {},
          limits: policy.limits,
          globalOutbound: null,
        };
      }
      return {
        compatibilityDate: ISOLATE_COMPATIBILITY_DATE,
        compatibilityFlags: ISOLATE_COMPATIBILITY_FLAGS,
        mainModule: ISOLATE_MAIN_MODULE,
        modules: { [ISOLATE_MAIN_MODULE]: { js: moduleText } },
        env: {},
        limits: policy.limits,
        globalOutbound: null,
      };
    },
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.maxResponseBytes === undefined ? {} : { maxResponseBytes: input.maxResponseBytes }),
  });

  let outcome: IsolateDispatchOutcome;
  try {
    outcome = await dispatcher.dispatch(document);
  } catch (err) {
    await releaseReserved();
    if (err instanceof ContractError) {
      return constantTextResponse(400, 'aiapp-core: dispatch request rejected\n');
    }
    return constantTextResponse(503, 'aiapp-core: dispatch unavailable\n');
  }
  if (outcome.outcome === 'refuse') {
    await releaseReserved();
    return refusalResponse(outcome.code, outcome.detail, outcome.httpStatus);
  }
  const res = dispatchedResponse(outcome.status, outcome.body, resolution.releaseId);
  if (input.sponsorGate !== undefined) {
    const computeMs = Math.max(1, Math.round(performance.now() - startedAt));
    const egressBytes = Math.max(1, res.body?.byteLength ?? 0);
    const meterPayload = {
      appId: resolution.appId,
      eventId: reservationId !== undefined ? `meter-${reservationId}` : crypto.randomUUID(),
      ...(reservationId !== undefined ? { reservationId } : {}),
      requests: 1,
      computeMs,
      egressBytes,
    };
    let usageResult: Awaited<ReturnType<typeof input.sponsorGate.recordHostingUsage>> | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        usageResult = await input.sponsorGate.recordHostingUsage(meterPayload);
        if (usageResult.ok || usageResult.status !== 503) {
          break;
        }
      } catch {
        usageResult = {
          ok: false,
          status: 503,
          error: 'hosted metering transient failure',
        };
      }
    }
    reservationId = undefined;
    if (usageResult === undefined || !usageResult.ok) {
      const errorDetail = usageResult?.error ?? 'hosted metering unavailable';
      const isTransient503 = usageResult === undefined || usageResult.status === 503;
      const failureLabel =
        usageResult !== undefined && usageResult.status !== 503
          ? `${usageResult.status}:${errorDetail}`
          : errorDetail;
      if (input.pendingSettlementStore !== undefined) {
        try {
          await input.pendingSettlementStore.save(meterPayload, failureLabel);
          if (!isTransient503) {
            await input.pendingSettlementStore.markTerminalFailure(meterPayload.eventId, failureLabel);
          }
        } catch (saveErr) {
          console.error(
            JSON.stringify({
              component: 'aiapp-core-hosted',
              kind: 'pending_settlement_save_failed',
              appId: meterPayload.appId,
              eventId: meterPayload.eventId,
              error: saveErr instanceof Error ? saveErr.message : String(saveErr),
            }),
          );
        }
      }
      if (usageResult?.status === 409) {
        return refusalResponse('sponsor_meter_conflict', usageResult.error, 409);
      }
      if (isTransient503) {
        return refusalResponse('sponsor_meter_unavailable', errorDetail, 503);
      }
      return refusalResponse('sponsor_pool_exhausted', 'app sponsor pool exhausted during execution', 402);
    }
  }
  return res;
}

const SERVICE_ALIAS_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_SERVICE_TIMEOUT_MS = 30_000;
const DEFAULT_SERVICE_MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_MAX_CALL_DEPTH = 4;

export interface HostedTrustedCallerContext {
  readonly userId: string;
  readonly tenantId?: string;
  readonly callerAppId: string;
  readonly callerReleaseId: string;
  readonly callId: string;
  readonly rootCallId: string;
  readonly billingPayer?: BillingPayer;
  readonly maxBudgetMilliCredits?: number;
  readonly grantedScopes: readonly string[];
  readonly callerKind?: 'user' | 'agent';
}

export interface HostedStatefulWorkerBinding {
  fetch(request: Request): Promise<Response>;
  /** Optional per-provider HMAC secret used to mint a short-lived narrowed `x-aiapp-session` header. */
  readonly sessionSecret?: string;
}

export interface HostedServiceDispatchRequestInput {
  readonly method: string;
  readonly url: string;
  readonly alias: string;
  readonly bodyText: string | null;
  readonly verifiedUser: {
    readonly id: string;
    readonly scopes?: readonly string[];
    readonly tenantId?: string;
    readonly callerKind?: 'user' | 'agent';
    readonly agentConfirmed?: boolean;
    readonly agentAutoGrantSideEffects?: readonly ServiceSideEffect[];
  } | null;
  readonly claimedUser?: string | null;
  readonly claimedUserId?: string | null;
  readonly callDepth?: number;
  readonly maxCallDepth?: number;
  readonly rootCallId?: string;
  readonly maxBudgetMilliCredits?: number;
  readonly catalog: HostedCatalogFace;
  readonly artifacts: HostedArtifactFace;
  readonly loader: HostedLoaderBinding | null;
  readonly resolveStatefulWorker?: (providerAppId: string) => HostedStatefulWorkerBinding | null | undefined;
  /** Fallback HMAC secret used when a stateful-worker binding does not specify its own `sessionSecret`. */
  readonly statefulWorkerSessionSecret?: string;
  readonly capabilityBridgeStore?: AppScopedKvStore;
  readonly resolveCapabilityBinding?: (appId: string) => unknown;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

async function verifyArtifactSha256(bytes: Uint8Array, expectedDigest: string): Promise<boolean> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  const actualHex = Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${actualHex}` === expectedDigest;
}

export async function handleHostedServiceDispatchRequest(
  input: HostedServiceDispatchRequestInput,
): Promise<HostedResponse> {
  const origin = canonicalRequestOrigin(input.url);
  if (origin === null) {
    return emptyResponse(404);
  }
  if (input.method.toUpperCase() !== 'POST') {
    return methodNotAllowedResponse();
  }
  if (input.loader === null && input.resolveStatefulWorker === undefined) {
    return emptyResponse(404);
  }
  if (!SERVICE_ALIAS_RE.test(input.alias)) {
    return refusalResponse('invalid_service_alias', 'invalid service alias', 400);
  }

  let resolution: HostedEntryResolution;
  try {
    resolution = await input.catalog.resolveEntry(origin);
  } catch {
    return constantTextResponse(503, 'aiapp-core: service dispatch unavailable\n');
  }
  if (resolution.status !== 'ok') {
    return emptyResponse(404);
  }
  if (resolution.hostDepsRevoked) {
    return constantTextResponse(410, 'aiapp-core: service dispatch revoked\n');
  }

  const serviceRef = resolution.serviceRefs?.find((item) => item.alias === input.alias);
  if (serviceRef === undefined) {
    return refusalResponse('service_ref_not_found', `service alias ${input.alias} is not declared`, 404);
  }

  if (input.rootCallId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.rootCallId)) {
    return refusalResponse('invalid_root_call_id', 'invalid root call id', 400);
  }
  if (
    input.maxBudgetMilliCredits !== undefined &&
    (typeof input.maxBudgetMilliCredits !== 'number' ||
      !Number.isSafeInteger(input.maxBudgetMilliCredits) ||
      input.maxBudgetMilliCredits < 0)
  ) {
    return refusalResponse('invalid_budget_envelope', 'invalid maxBudgetMilliCredits', 400);
  }

  const callId = crypto.randomUUID();
  const rootCallId = input.rootCallId ?? callId;
  const billingPayer = billingPayerForPolicy(serviceRef.billingPolicy);
  const attributionHeaders: Record<string, string> = {
    'x-aiapp-call-id': callId,
    'x-aiapp-root-call-id': rootCallId,
    'x-aiapp-billing-payer': billingPayer,
    'x-aiapp-provider-app': serviceRef.providerAppId,
    ...(serviceRef.sideEffect !== undefined ? { 'x-aiapp-side-effect': serviceRef.sideEffect } : {}),
  };

  const callDepth = input.callDepth ?? 0;
  const maxCallDepth = input.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  if (!Number.isSafeInteger(callDepth) || callDepth < 0) {
    return refusalResponse('invalid_call_depth', 'call depth must be a non-negative integer', 400, attributionHeaders);
  }
  if (!Number.isSafeInteger(maxCallDepth) || maxCallDepth <= 0 || callDepth >= maxCallDepth) {
    return refusalResponse(
      'call_depth_exceeded',
      `service call depth ${String(callDepth)} reaches maxCallDepth ${String(maxCallDepth)}`,
      429,
      attributionHeaders,
    );
  }

  if (input.verifiedUser === null || input.verifiedUser.id.length === 0) {
    return refusalResponse('unauthorized', 'authenticated user session is required', 401, attributionHeaders);
  }
  if (
    (input.claimedUser !== undefined && input.claimedUser !== null && input.claimedUser !== input.verifiedUser.id) ||
    (input.claimedUserId !== undefined && input.claimedUserId !== null && input.claimedUserId !== input.verifiedUser.id)
  ) {
    return refusalResponse('forbidden', 'claimed user does not match verified session user', 403, attributionHeaders);
  }

  const requiredScopes = serviceRef.scopes ?? [];
  const callerScopes = new Set(input.verifiedUser.scopes ?? []);
  const missingScopes = requiredScopes.filter((scope) => !callerScopes.has(scope));
  if (missingScopes.length > 0) {
    return refusalResponse(
      'insufficient_scope',
      `session lacks required scopes: ${missingScopes.join(', ')}`,
      403,
      attributionHeaders,
    );
  }
  const allowedScopePrefixes = new Set([
    `${serviceRef.alias}:`,
    `${serviceRef.exportName}:`,
    `${serviceRef.providerAppId}:`,
  ]);
  const grantedScopes = [
    ...new Set([
      ...requiredScopes,
      ...[...callerScopes].filter((scope) => {
        for (const prefix of allowedScopePrefixes) {
          if (scope.startsWith(prefix)) return true;
        }
        return false;
      }),
    ]),
  ].sort();

  if (input.verifiedUser.callerKind === 'agent') {
    const sideEffect = serviceRef.sideEffect;
    if (sideEffect !== 'read') {
      const autoGranted =
        sideEffect !== undefined && input.verifiedUser.agentAutoGrantSideEffects?.includes(sideEffect) === true;
      if (input.verifiedUser.agentConfirmed !== true && !autoGranted) {
        return refusalResponse(
          'agent_confirmation_required',
          `agent call to ${serviceRef.alias} (${sideEffect ?? 'undeclared'}) requires explicit user confirmation`,
          403,
          attributionHeaders,
        );
      }
    }
  }

  const context: HostedTrustedCallerContext = {
    userId: input.verifiedUser.id,
    ...(input.verifiedUser.tenantId !== undefined ? { tenantId: input.verifiedUser.tenantId } : {}),
    callerAppId: resolution.appId,
    callerReleaseId: resolution.releaseId,
    callId,
    rootCallId,
    billingPayer,
    ...(input.maxBudgetMilliCredits !== undefined ? { maxBudgetMilliCredits: input.maxBudgetMilliCredits } : {}),
    grantedScopes,
    ...(input.verifiedUser.callerKind !== undefined ? { callerKind: input.verifiedUser.callerKind } : {}),
  };

  const timeoutMs = input.timeoutMs ?? DEFAULT_SERVICE_TIMEOUT_MS;
  const maxBytes = input.maxResponseBytes ?? DEFAULT_SERVICE_MAX_RESPONSE_BYTES;
  const deadlineAtMs = Date.now() + timeoutMs;

  const raceWithDeadline = async <T>(work: Promise<T> | T): Promise<T> => {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error('service dispatch timeout');
    }
    let handle: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve(work),
        new Promise<never>((_, reject) => {
          handle = setTimeout(() => reject(new Error('service dispatch timeout')), remainingMs);
        }),
      ]);
    } finally {
      if (handle !== undefined) clearTimeout(handle);
    }
  };

  const statefulWorker = input.resolveStatefulWorker?.(serviceRef.providerAppId) ?? null;
  if (statefulWorker !== null) {
    let managedStateful: HostedManagedServiceResolution | null = null;
    if (typeof input.catalog.resolveManagedService === 'function') {
      try {
        managedStateful = await raceWithDeadline(
          input.catalog.resolveManagedService({
            providerAppId: serviceRef.providerAppId,
            environment: resolution.environment,
            exportName: serviceRef.exportName,
            interfaceVersion: serviceRef.interfaceVersion,
          }),
        );
      } catch (err) {
        if (err instanceof Error && err.message === 'service dispatch timeout') {
          return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
        }
        return constantTextResponse(503, 'aiapp-core: service dispatch unavailable\n', attributionHeaders);
      }
      if (managedStateful.status === 'revoked') {
        return constantTextResponse(410, 'aiapp-core: service revoked\n', attributionHeaders);
      }
      if (managedStateful.status === 'ok' && managedStateful.devOnly) {
        const devGate = evaluateDevOnlyDispatchGate({
          environment: resolution.environment === 'dev' ? 'dev' : 'production',
          runtimeMode: 'dev-only',
        });
        if (devGate.gate === 'refuse') {
          return refusalResponse(devGate.code, devGate.detail, devGate.httpStatus, attributionHeaders);
        }
      }
    }

    let document: unknown;
    try {
      document = parseSafeJson(input.bodyText ?? '{}');
    } catch {
      return constantTextResponse(400, 'aiapp-core: service dispatch request rejected\n', attributionHeaders);
    }

    const envelope = {
      input: document,
      context,
      service: {
        alias: serviceRef.alias,
        providerAppId: serviceRef.providerAppId,
        exportName: serviceRef.exportName,
        interfaceVersion: serviceRef.interfaceVersion,
        ...(serviceRef.sideEffect !== undefined ? { sideEffect: serviceRef.sideEffect } : {}),
      },
    };

    const swHeaders: Record<string, string> = {
      'content-type': 'application/json',
      'x-aiapp-call-id': callId,
      'x-aiapp-root-call-id': rootCallId,
      'x-aiapp-billing-payer': billingPayer,
    };
    const secret = statefulWorker.sessionSecret ?? input.statefulWorkerSessionSecret;
    if (typeof secret === 'string' && secret.length > 0) {
      swHeaders['x-aiapp-session'] = await mintWebSessionToken(
        {
          id: input.verifiedUser.id,
          ...(input.verifiedUser.tenantId !== undefined ? { tenantId: input.verifiedUser.tenantId } : {}),
          scopes: grantedScopes,
          exp: Math.floor(Date.now() / 1000) + 60,
          ...(input.verifiedUser.callerKind !== undefined ? { callerKind: input.verifiedUser.callerKind } : {}),
          ...(input.verifiedUser.agentConfirmed !== undefined ? { agentConfirmed: input.verifiedUser.agentConfirmed } : {}),
          ...(input.verifiedUser.agentAutoGrantSideEffects !== undefined
            ? { agentAutoGrantSideEffects: input.verifiedUser.agentAutoGrantSideEffects }
            : {}),
          rootCallId,
          ...(input.maxBudgetMilliCredits !== undefined ? { maxBudgetMilliCredits: input.maxBudgetMilliCredits } : {}),
        },
        secret,
      );
    }

    const swRequest = new Request(`https://stateful-worker.internal/service/${encodeURIComponent(serviceRef.exportName)}`, {
      method: 'POST',
      headers: swHeaders,
      body: JSON.stringify(envelope),
      redirect: 'manual',
    });

    let swRes: Response;
    try {
      swRes = await raceWithDeadline(statefulWorker.fetch(swRequest));
    } catch {
      return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
    }

    if (isDisallowedServiceResponseStatus(swRes)) {
      await swRes.body?.cancel().catch(() => {});
      return constantTextResponse(502, 'aiapp-core: service dispatch error\n', attributionHeaders);
    }

    const bodyResult = await readBoundedResponseWithDeadline(swRes, maxBytes, deadlineAtMs);
    if (!bodyResult.ok) {
      if (bodyResult.reason === 'timeout') {
        return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
      }
      if (bodyResult.reason === 'too_large') {
        return constantTextResponse(502, 'aiapp-core: service response too large\n', attributionHeaders);
      }
      return constantTextResponse(502, 'aiapp-core: service dispatch error\n', attributionHeaders);
    }
    const rawBuf = bodyResult.bytes;
    const swSideEffect = swRes.headers.get('x-aiapp-side-effect');
    return {
      status: swRes.status,
      headers: baseHeaders({
        'content-type': swRes.headers.get('content-type') ?? 'application/json',
        'content-length': String(rawBuf.byteLength),
        ...(managedStateful?.status === 'ok' ? { 'x-aiapp-provider-release': managedStateful.releaseId } : {}),
        ...attributionHeaders,
        ...(swSideEffect !== null ? { 'x-aiapp-side-effect': swSideEffect } : {}),
      }),
      body: rawBuf,
    };
  }

  if (input.loader === null) {
    return emptyResponse(404);
  }

  if (typeof input.catalog.resolveManagedService !== 'function') {
    return refusalResponse(
      'service_resolution_unavailable',
      'managed service catalog is unavailable',
      503,
      attributionHeaders,
    );
  }

  let managed: HostedManagedServiceResolution;
  try {
    managed = await raceWithDeadline(
      input.catalog.resolveManagedService({
        providerAppId: serviceRef.providerAppId,
        environment: resolution.environment,
        exportName: serviceRef.exportName,
        interfaceVersion: serviceRef.interfaceVersion,
      }),
    );
  } catch (err) {
    if (err instanceof Error && err.message === 'service dispatch timeout') {
      return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
    }
    return constantTextResponse(503, 'aiapp-core: service dispatch unavailable\n', attributionHeaders);
  }
  if (managed.status === 'revoked') {
    return constantTextResponse(410, 'aiapp-core: service revoked\n', attributionHeaders);
  }
  if (managed.status === 'not-found') {
    return refusalResponse(
      'service_not_found',
      `provider ${serviceRef.providerAppId} service not found`,
      404,
      attributionHeaders,
    );
  }
  if (managed.devOnly) {
    const devGate = evaluateDevOnlyDispatchGate({
      environment: resolution.environment === 'dev' ? 'dev' : 'production',
      runtimeMode: 'dev-only',
    });
    if (devGate.gate === 'refuse') {
      return refusalResponse(devGate.code, devGate.detail, devGate.httpStatus, attributionHeaders);
    }
  }

  let document: unknown;
  try {
    document = parseSafeJson(input.bodyText ?? '{}');
  } catch {
    return constantTextResponse(400, 'aiapp-core: service dispatch request rejected\n', attributionHeaders);
  }

  let bytes: Uint8Array | null;
  try {
    bytes = await raceWithDeadline(input.artifacts.loadArtifact(managed.hostModuleDigest));
  } catch (err) {
    if (err instanceof Error && err.message === 'service dispatch timeout') {
      return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
    }
    return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
  }
  if (bytes === null || !(await verifyArtifactSha256(bytes, managed.hostModuleDigest))) {
    return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
  }

  let moduleText: string;
  try {
    moduleText = UTF8_DECODER.decode(bytes);
  } catch {
    return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
  }

  const managedDshKernel = managed.dshKernel;
  let managedDshGraph: MaterializedWorkerdGraph | null = null;
  let managedDshGatewayHeaders: Record<string, string> | null = null;
  if (managedDshKernel !== undefined) {
    try {
      assertValidHostedDshKernelPin(managedDshKernel);
    } catch {
      return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
    }
    let kernelBytes: Uint8Array | null;
    try {
      kernelBytes = await raceWithDeadline(
        input.artifacts.loadArtifact(managedDshKernel.runtimeArtifactSha256),
      );
    } catch (err) {
      if (err instanceof Error && err.message === 'service dispatch timeout') {
        return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
      }
      return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
    }
    if (
      kernelBytes === null ||
      !(await verifyArtifactSha256(kernelBytes, managedDshKernel.runtimeArtifactSha256))
    ) {
      return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
    }
    let kernelText: string;
    try {
      kernelText = UTF8_DECODER.decode(kernelBytes);
    } catch {
      return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
    }
    try {
      managedDshGraph = materializeWorkerdModuleGraph({
        hostSource: moduleText,
        dshKernelSource: kernelText,
      });
      managedDshGatewayHeaders = buildGatewayDshKernelHeaders(managedDshKernel, managedDshGraph);
    } catch {
      return constantTextResponse(503, 'aiapp-core: service artifact unavailable\n', attributionHeaders);
    }
  }

  const capabilityBridge =
    input.capabilityBridgeStore === undefined
      ? undefined
      : createAppScopedCapabilityBridge({
          appId: managed.providerAppId,
          store: input.capabilityBridgeStore,
        });
  const appDataBinding =
    input.resolveCapabilityBinding === undefined
      ? undefined
      : input.resolveCapabilityBinding(managed.providerAppId);
  const isolateEnv: Record<string, unknown> = {};
  if (capabilityBridge !== undefined || appDataBinding !== undefined) {
    isolateEnv['APP_ID'] = managed.providerAppId;
  }
  if (appDataBinding !== undefined) {
    isolateEnv['APP_DATA'] = appDataBinding;
  }

  const workerConfig: HostedLoaderWorkerConfig = {
    compatibilityDate: ISOLATE_COMPATIBILITY_DATE,
    compatibilityFlags: ISOLATE_COMPATIBILITY_FLAGS,
    mainModule: managedDshGraph !== null ? managedDshGraph.mainModule : ISOLATE_MAIN_MODULE,
    modules:
      managedDshGraph !== null
        ? toHostedWorkerModules(managedDshGraph.modules)
        : { [ISOLATE_MAIN_MODULE]: { js: moduleText } },
    env: isolateEnv,
    limits: { cpuMs: 50, subRequests: 16 },
    globalOutbound: null,
  };

  const envelope = {
    input: document,
    context,
    service: {
      alias: serviceRef.alias,
      providerAppId: serviceRef.providerAppId,
      exportName: serviceRef.exportName,
      interfaceVersion: serviceRef.interfaceVersion,
      ...(serviceRef.sideEffect !== undefined ? { sideEffect: serviceRef.sideEffect } : {}),
    },
  };

  const cacheKey = hostedIsolateCacheKey(managed.releaseId, managed.hostModuleDigest, workerConfig, {
    appId: managed.providerAppId,
    hasAppData: appDataBinding !== undefined,
    ...(managedDshGraph !== null && managedDshGraph.digest.executedKernelDigest !== null
      ? {
          executedKernelDigest: managedDshGraph.digest.executedKernelDigest,
          adapterGraphDigest: managedDshGraph.digest.adapterGraphDigest,
          moduleGraphDigest: managedDshGraph.digest.graphDigest,
        }
      : {}),
  });
  let stub: Awaited<ReturnType<HostedLoaderBinding['get']>>;
  try {
    stub = await raceWithDeadline(input.loader.get(cacheKey, async () => workerConfig));
  } catch {
    return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
  }
  const isolateRequest =
    managedDshGraph !== null && managedDshGatewayHeaders !== null
      ? new Request(`https://isolate.internal/${encodeURIComponent(serviceRef.exportName)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-call-id': callId,
            'x-aiapp-root-call-id': rootCallId,
            'x-aiapp-billing-payer': billingPayer,
            'x-aiapp-internal-context': JSON.stringify(context),
            ...managedDshGatewayHeaders,
          },
          body: JSON.stringify(document),
          redirect: 'manual',
        })
      : new Request(`https://isolate.internal/service/${encodeURIComponent(serviceRef.exportName)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aiapp-call-id': callId,
            'x-aiapp-root-call-id': rootCallId,
            'x-aiapp-billing-payer': billingPayer,
          },
          body: JSON.stringify(envelope),
          redirect: 'manual',
        });

  let isolateRes: Response;
  try {
    isolateRes = await raceWithDeadline(stub.getEntrypoint().fetch(isolateRequest));
  } catch {
    return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
  }

  if (isDisallowedServiceResponseStatus(isolateRes)) {
    await isolateRes.body?.cancel().catch(() => {});
    return constantTextResponse(502, 'aiapp-core: service dispatch error\n', attributionHeaders);
  }

  const bodyResult = await readBoundedResponseWithDeadline(isolateRes, maxBytes, deadlineAtMs);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'timeout') {
      return constantTextResponse(504, 'aiapp-core: service dispatch timeout\n', attributionHeaders);
    }
    if (bodyResult.reason === 'too_large') {
      return constantTextResponse(502, 'aiapp-core: service response too large\n', attributionHeaders);
    }
    return constantTextResponse(502, 'aiapp-core: service dispatch error\n', attributionHeaders);
  }
  const rawBuf = bodyResult.bytes;
  return {
    status: isolateRes.status,
    headers: baseHeaders({
      'content-type': isolateRes.headers.get('content-type') ?? 'application/json',
      'content-length': String(rawBuf.byteLength),
      'x-aiapp-provider-release': managed.releaseId,
      ...attributionHeaders,
    }),
    body: rawBuf,
  };
}
