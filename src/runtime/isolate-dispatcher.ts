/**
 * PluginIsolateDispatcher: the runtime dispatch face for closed-source cloud
 * plugins executed inside a zero-source-visibility isolate.
 *
 * The dispatcher is pure control plane over an injected minimal loader seam
 * (the `env.LOADER` Dynamic Worker Loader shape — `get(key, factory)` — kept
 * as a replaceable abstraction; no real loader is required):
 * - `LoaderPlugin.get(key, makeWorker)` mirrors the injected loader binding;
 * - `IsolateWorkerBinder(key, env, policy)` is the closed-source side that
 *   resolves the registered artifact into a worker config; the dispatcher
 *   composes the two without ever inspecting or holding module text.
 *
 * Every dispatch runs the shared contract judgments in a pinned order and
 * short-circuits on the first named refusal:
 *   parse -> consent -> capabilities -> loader.get -> digest pin -> fetch.
 * A digest-pin drift refuses AFTER the loader resolves the artifact but
 * BEFORE the isolate is invoked, so no request input ever reaches an
 * artifact the control plane did not pin. The forwarded request body is the
 * canonical JSON of `input`, so downstream digest evidence is stable under
 * key reordering.
 *
 * Every failure that crosses this face is a freshly created error naming its
 * envelope — 'aiapp-core: isolate dispatch aborted',
 * 'aiapp-core: isolate dispatch timed out after <ms>ms',
 * 'aiapp-core: isolate load failed' (loader.get / bindWorker failures),
 * 'aiapp-core: isolate execution failed' — never the underlying error object,
 * so no loader-internal path, upstream text, source text, or abort-signal
 * dispatch frames reach the caller. The single exception is the loader seam's
 * typed refusal channel: a `ContractError` from loader.get / bindWorker is a
 * named control-plane refusal about caller-owned handles (e.g. an
 * unregistered isolate key) and propagates verbatim — no silent fallback.
 */
import {
  judgeArtifactDigestPin,
  judgeIsolateCapabilities,
  judgeIsolateConsent,
  parsePluginIsolateDispatchRequest,
  type IsolateDispatchRefusalCode,
  type IsolateLimits,
  type IsolateRefusal,
} from '../contracts/isolate-dispatch.js';
import { ContractError } from '../contracts/errors.js';
import type { Digest } from '../contracts/types.js';
import { canonicalJson } from '../contracts/hash.js';
import { parseReleaseEnvironment } from '../contracts/dev-profile.js';

export interface IsolateWorkerConfig {
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly mainModule: string;
  readonly modules: Readonly<Record<string, { js: string }>>;
  readonly env: Readonly<Record<string, unknown>>;
  readonly limits: IsolateLimits;
  readonly globalOutbound: null;
}

export interface LoaderEnvironment {
  readonly plugins: readonly LoaderPlugin[];
}

export interface LoaderIsolateEntrypoint {
  getEntrypoint(): { fetch(request: Request): Promise<Response> };
}

export interface LoadedIsolate {
  readonly entrypoint: LoaderIsolateEntrypoint;
  /** SHA-256 the loader attests over the artifact it actually loaded. */
  readonly artifactDigest: Digest;
  /** Optional gateway-verified internal headers injected exclusively by the loader seam (never caller-supplied). */
  readonly gatewayHeaders?: Readonly<Record<string, string>>;
}

export type LoaderWorkerFactory = (
  env: LoaderEnvironment,
) => Promise<IsolateWorkerConfig>;

export interface LoaderPlugin {
  get(key: string, makeWorker: LoaderWorkerFactory): Promise<LoadedIsolate>;
}

export interface IsolateExecutionPolicy {
  readonly environment: ReturnType<typeof parseReleaseEnvironment>;
  readonly limits: IsolateLimits;
  readonly capabilities: readonly string[];
}

export type IsolateWorkerBinder = (
  key: string,
  env: LoaderEnvironment,
  policy: IsolateExecutionPolicy,
) => Promise<IsolateWorkerConfig>;

export const DEFAULT_MAX_ISOLATE_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_ISOLATE_DISPATCH_TIMEOUT_MS = 30_000;
export const MAX_ISOLATE_DISPATCH_TIMEOUT_MS = 120_000;

function resolveEffectiveTimeoutMs(rawTimeoutMs: number | undefined): number {
  if (rawTimeoutMs === undefined || !Number.isFinite(rawTimeoutMs) || rawTimeoutMs < 1) {
    return DEFAULT_ISOLATE_DISPATCH_TIMEOUT_MS;
  }
  return Math.min(Math.trunc(rawTimeoutMs), MAX_ISOLATE_DISPATCH_TIMEOUT_MS);
}

function parseMaxResponseBytes(raw: number | undefined, where: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new ContractError(`${where}: expected a positive safe integer, got ${String(raw)}`);
  }
  return raw;
}

export interface PluginIsolateDispatcherDeps {
  readonly loader: LoaderPlugin;
  readonly bindWorker: IsolateWorkerBinder;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface IsolateDispatchOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export type IsolateDispatchOutcome =
  | {
      readonly outcome: 'refuse';
      readonly code: IsolateDispatchRefusalCode;
      readonly httpStatus: IsolateRefusal['httpStatus'];
      readonly detail: string;
    }
  | {
      readonly outcome: 'dispatched';
      readonly artifactDigest: Digest;
      readonly status: number;
      readonly body: string;
    };

export interface PluginIsolateDispatcher {
  dispatch(request: unknown, options?: IsolateDispatchOptions): Promise<IsolateDispatchOutcome>;
}

const ISOLATE_ORIGIN = 'https://isolate.invalid';
const isolateUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class IsolateResponseBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IsolateResponseBoundaryError';
  }
}

async function readBoundedIsolateResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      await response.body?.cancel().catch(() => {});
      throw new IsolateResponseBoundaryError(
        'aiapp-core: isolate response carries invalid content-length',
      );
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared)) {
      await response.body?.cancel().catch(() => {});
      throw new IsolateResponseBoundaryError(
        'aiapp-core: isolate response carries invalid content-length',
      );
    }
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new IsolateResponseBoundaryError(
        `aiapp-core: isolate response exceeds max ${String(maxBytes)} bytes`,
      );
    }
  }

  if (response.body === null) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new IsolateResponseBoundaryError(
        `aiapp-core: isolate response exceeds max ${String(maxBytes)} bytes`,
      );
    }
    try {
      return isolateUtf8Decoder.decode(buf);
    } catch {
      throw new IsolateResponseBoundaryError('aiapp-core: isolate response is not valid UTF-8');
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new IsolateResponseBoundaryError(
            `aiapp-core: isolate response exceeds max ${String(maxBytes)} bytes`,
          );
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return isolateUtf8Decoder.decode(combined);
  } catch {
    throw new IsolateResponseBoundaryError('aiapp-core: isolate response is not valid UTF-8');
  }
}

export function createPluginIsolateDispatcher(
  deps: PluginIsolateDispatcherDeps,
): PluginIsolateDispatcher {
  const depsMaxResponseBytes = parseMaxResponseBytes(
    deps.maxResponseBytes,
    'createPluginIsolateDispatcher.maxResponseBytes',
  );
  return {
    async dispatch(
      request: unknown,
      options?: IsolateDispatchOptions,
    ): Promise<IsolateDispatchOutcome> {
      const optionMaxResponseBytes = parseMaxResponseBytes(
        options?.maxResponseBytes,
        'isolateDispatch.options.maxResponseBytes',
      );
      const maxResponseBytes =
        depsMaxResponseBytes !== undefined && optionMaxResponseBytes !== undefined
          ? Math.min(depsMaxResponseBytes, optionMaxResponseBytes)
          : (optionMaxResponseBytes ?? depsMaxResponseBytes ?? DEFAULT_MAX_ISOLATE_RESPONSE_BYTES);

      const parsed = parsePluginIsolateDispatchRequest(request);

      const consent = judgeIsolateConsent({
        consent: parsed.consent,
        pluginId: parsed.pluginId,
        artifactDigest: parsed.handle.artifactDigest,
      });
      if (consent.verdict === 'refuse') {
        return refusalOutcome(consent);
      }

      const capabilities = judgeIsolateCapabilities({
        declaredCapabilities: parsed.declaredCapabilities,
        requestedCapabilities: parsed.requestedCapabilities,
      });
      if (capabilities.verdict === 'refuse') {
        return refusalOutcome(capabilities);
      }

      const requestBody = canonicalJson(parsed.input);

      const externalSignal = options?.signal;
      if (externalSignal?.aborted) {
        throw new Error('aiapp-core: isolate dispatch aborted');
      }
      const effectiveTimeoutMs = resolveEffectiveTimeoutMs(options?.timeoutMs ?? deps.timeoutMs);
      const controller = new AbortController();
      let timedOut = false;
      let abortedBySignal = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let rejectAbort: ((err: Error) => void) | undefined;

      const abortPromise = new Promise<never>((_, reject) => {
        rejectAbort = reject;
      });
      abortPromise.catch(() => {});

      const onExternalAbort = (): void => {
        abortedBySignal = true;
        controller.abort();
        rejectAbort?.(new Error('aiapp-core: isolate dispatch aborted'));
      };
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        rejectAbort?.(
          new Error(`aiapp-core: isolate dispatch timed out after ${String(effectiveTimeoutMs)}ms`),
        );
      }, effectiveTimeoutMs);
      timer.unref?.();

      const policy: IsolateExecutionPolicy = {
        environment: parsed.environment,
        limits: parsed.limits,
        capabilities: parsed.requestedCapabilities,
      };

      try {
        let isolate: LoadedIsolate;
        try {
          const loaderTask = deps.loader.get(parsed.handle.key, (env) =>
            deps.bindWorker(parsed.handle.key, env, policy),
          );
          loaderTask.catch(() => {});
          isolate = await Promise.race([loaderTask, abortPromise]);
        } catch (caught: unknown) {
          if (timedOut) {
            throw new Error(`aiapp-core: isolate dispatch timed out after ${String(effectiveTimeoutMs)}ms`);
          }
          if (abortedBySignal || externalSignal?.aborted) {
            throw new Error('aiapp-core: isolate dispatch aborted');
          }
          if (caught instanceof ContractError) {
            throw caught;
          }
          throw new Error('aiapp-core: isolate load failed');
        }

        const pin = judgeArtifactDigestPin({
          pin: parsed.handle.artifactDigest,
          attestedDigest: isolate.artifactDigest,
        });
        if (pin.verdict === 'refuse') {
          return refusalOutcome(pin);
        }

        const target = `${ISOLATE_ORIGIN}/${parsed.service}`;

        const fetchTask = (async (): Promise<{ status: number; body: string }> => {
          const requestHeaders: Record<string, string> = {
            ...(isolate.gatewayHeaders ?? {}),
            'content-type': 'application/json',
          };
          const response = await isolate.entrypoint.getEntrypoint().fetch(
            new Request(target, {
              method: 'POST',
              headers: requestHeaders,
              body: requestBody,
              redirect: 'manual',
              signal: controller.signal,
            }),
          );
          if (
            response.type === 'opaqueredirect' ||
            (response.status >= 300 && response.status < 400) ||
            response.status < 200 ||
            response.status > 599
          ) {
            await response.body?.cancel().catch(() => {});
            throw new IsolateResponseBoundaryError(
              'aiapp-core: isolate returned disallowed redirect or invalid HTTP status',
            );
          }
          const body = await readBoundedIsolateResponseText(response, maxResponseBytes);
          return { status: response.status, body };
        })();
        fetchTask.catch(() => {});

        let result: { status: number; body: string };
        try {
          result = await Promise.race([fetchTask, abortPromise]);
        } catch (err) {
          if (timedOut) {
            throw new Error(`aiapp-core: isolate dispatch timed out after ${String(effectiveTimeoutMs)}ms`);
          }
          if (abortedBySignal || externalSignal?.aborted) {
            throw new Error('aiapp-core: isolate dispatch aborted');
          }
          if (err instanceof IsolateResponseBoundaryError) {
            throw err;
          }
          throw new Error('aiapp-core: isolate execution failed');
        }

        return {
          outcome: 'dispatched',
          artifactDigest: isolate.artifactDigest,
          status: result.status,
          body: result.body,
        };
      } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function refusalOutcome(refusal: IsolateRefusal): IsolateDispatchOutcome {
  return {
    outcome: 'refuse',
    code: refusal.code,
    httpStatus: refusal.httpStatus,
    detail: refusal.detail,
  };
}
