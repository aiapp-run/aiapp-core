import { parseSafeJson } from '../contracts/safe-json.js';
import { D1AppScopedKvStore } from './app-capability-bridge.js';
import { D1HostedCatalogFace, type D1DatabaseLike } from './d1-catalog.js';
import { parseFrameEmbeddingPolicy, type FrameEmbeddingPolicy } from './frame-policy.js';
import {
  createD1PendingHostedSettlementStore,
  createStoreHostedSponsorGate,
  handleHostedDispatchRequest,
  handleHostedServiceDispatchRequest,
  reconcilePendingHostedSettlements,
  type HostedLoaderBinding,
  type HostedSponsorGate,
  type HostedStatefulWorkerBinding,
} from './hosted-dispatch.js';
import { handleHostedRequest, type HostedResponse } from './hosted-entry.js';
import { BASELINE_SECURITY_HEADERS } from './security-headers.js';
import { createR2ArtifactFace, type R2BucketLike } from './r2-artifacts.js';
import { canonicalHttpOrigin, verifyWebSessionToken } from './web-session-token.js';

export interface HostedWorkerEnv {
  readonly CATALOG_DB: D1DatabaseLike;
  readonly ARTIFACTS_BUCKET: R2BucketLike;
  readonly LOADER?: HostedLoaderBinding;
  readonly AIAPP_SESSION_SECRET?: string;
  readonly HOSTED_ORIGIN_SCHEME?: 'https' | 'http';
  readonly HOSTED_FRAME_POLICY_JSON?: string;
  readonly HOSTED_METER_ORIGIN?: string;
  readonly STORE_ORIGIN?: string;
  readonly AIAPP_BILLING_SERVICE_TOKEN?: string;
  readonly AIAPP_COMMERCIAL_MODE?: string;
  readonly STORE_SERVICE?: { fetch(request: Request): Promise<Response> };
  readonly [binding: `STATEFUL_WORKER_${string}`]: unknown;
}

export interface HostedWorkerHandlerOptions {
  readonly framePolicy?: FrameEmbeddingPolicy;
  readonly sponsorGate?: HostedSponsorGate;
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly verifySession?: (
    request: Request,
  ) =>
    | Promise<{
        readonly id: string;
        readonly origin?: string;
        readonly scopes?: readonly string[];
        readonly tenantId?: string;
        readonly rootCallId?: string;
        readonly maxBudgetMilliCredits?: number;
      } | null>
    | {
        readonly id: string;
        readonly origin?: string;
        readonly scopes?: readonly string[];
        readonly tenantId?: string;
        readonly rootCallId?: string;
        readonly maxBudgetMilliCredits?: number;
      }
    | null;
  readonly resolveCapabilityBinding?: (appId: string, bindings: HostedWorkerBindings) => unknown;
  readonly resolveStatefulWorker?: (
    providerAppId: string,
    bindings: HostedWorkerBindings,
  ) => HostedStatefulWorkerBinding | null | undefined;
}

const SERVICE_PATH_RE = /^\/service\/([A-Za-z0-9._-]+)$/;

type HostedOriginScheme = 'https' | 'http';

export type HostedWorkerBindings = {
  readonly catalog: D1DatabaseLike;
  readonly artifacts: R2BucketLike;
  readonly loader: HostedLoaderBinding | null;
  readonly sessionSecret: string | undefined;
  readonly scheme: HostedOriginScheme;
  readonly framePolicyJson: string | undefined;
  readonly hostedMeterOrigin: string | undefined;
  readonly billingServiceToken: string | undefined;
  readonly commercialMode: boolean;
  readonly storeService: { fetch(request: Request): Promise<Response> } | undefined;
};

const HOSTED_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isD1DatabaseLike(value: unknown): value is D1DatabaseLike {
  if (!isRecord(value)) return false;
  return (
    typeof value['prepare'] === 'function' &&
    typeof value['batch'] === 'function' &&
    typeof value['exec'] === 'function'
  );
}

function isR2BucketLike(value: unknown): value is R2BucketLike {
  if (!isRecord(value)) return false;
  return (
    typeof value['get'] === 'function' &&
    typeof value['put'] === 'function' &&
    typeof value['head'] === 'function'
  );
}

function isHostedLoaderBinding(value: unknown): value is HostedLoaderBinding {
  if (!isRecord(value)) return false;
  return typeof value['get'] === 'function';
}

function isFetcherLike(value: unknown): value is { fetch(request: Request): Promise<Response> } {
  return isRecord(value) && typeof value['fetch'] === 'function';
}

export function statefulWorkerBindingName(providerAppId: string): string {
  return `STATEFUL_WORKER_${providerAppId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export function resolveStatefulWorkerFromEnv(providerAppId: string, env: unknown): HostedStatefulWorkerBinding | null {
  if (!isRecord(env)) return null;
  const bindingName = statefulWorkerBindingName(providerAppId);
  const candidate = Reflect.get(env, bindingName);
  if (!isFetcherLike(candidate)) return null;
  const rawSecret = Reflect.get(env, `${bindingName}_SESSION_SECRET`);
  const sessionSecret = typeof rawSecret === 'string' && rawSecret.length > 0 ? rawSecret : undefined;
  return {
    fetch: (req: Request) => Promise.resolve(candidate.fetch(req)),
    ...(sessionSecret !== undefined ? { sessionSecret } : {}),
  };
}

function hasStatefulWorkerBindingInEnv(env: unknown): boolean {
  if (!isRecord(env)) return false;
  return Object.getOwnPropertyNames(env).some(
    (k) => k.startsWith('STATEFUL_WORKER_') && !k.endsWith('_SESSION_SECRET') && isFetcherLike(Reflect.get(env, k)),
  );
}

function parseBindings(value: unknown): HostedWorkerBindings | null {
  if (!isRecord(value)) return null;
  const catalog = value['CATALOG_DB'];
  const artifacts = value['ARTIFACTS_BUCKET'];
  if (!isD1DatabaseLike(catalog) || !isR2BucketLike(artifacts)) return null;

  const loaderInput = value['LOADER'];
  if (loaderInput !== undefined && !isHostedLoaderBinding(loaderInput)) return null;

  const schemeInput = value['HOSTED_ORIGIN_SCHEME'];
  const scheme = schemeInput === undefined ? 'https' : schemeInput;
  if (scheme !== 'https' && scheme !== 'http') return null;

  const framePolicyJsonInput = value['HOSTED_FRAME_POLICY_JSON'];
  if (framePolicyJsonInput !== undefined && typeof framePolicyJsonInput !== 'string') return null;

  const sessionSecretInput = value['AIAPP_SESSION_SECRET'];
  if (sessionSecretInput !== undefined && typeof sessionSecretInput !== 'string') return null;

  const meterOriginRaw = value['HOSTED_METER_ORIGIN'] ?? value['STORE_ORIGIN'];
  if (meterOriginRaw !== undefined && typeof meterOriginRaw !== 'string') return null;
  const hostedMeterOrigin =
    typeof meterOriginRaw === 'string' && meterOriginRaw.trim().length > 0 ? meterOriginRaw.trim() : undefined;

  const billingTokenRaw = value['AIAPP_BILLING_SERVICE_TOKEN'];
  if (billingTokenRaw !== undefined && typeof billingTokenRaw !== 'string') return null;
  const billingServiceToken =
    typeof billingTokenRaw === 'string' && billingTokenRaw.trim().length > 0 ? billingTokenRaw.trim() : undefined;

  const storeServiceRaw = value['STORE_SERVICE'];
  const storeService = isFetcherLike(storeServiceRaw) ? storeServiceRaw : undefined;
  const commercialMode = value['AIAPP_COMMERCIAL_MODE'] === '1';

  return {
    catalog,
    artifacts,
    loader: loaderInput === undefined ? null : loaderInput,
    sessionSecret: sessionSecretInput,
    scheme,
    framePolicyJson: framePolicyJsonInput,
    hostedMeterOrigin,
    billingServiceToken,
    commercialMode,
    storeService,
  };
}

function canonicalHostedOrigin(scheme: HostedOriginScheme, hostHeader: string | null): string | null {
  if (hostHeader === null || hostHeader.length === 0 || hostHeader.length > 253) return null;
  const labels = hostHeader.split('.');
  if (labels.length < 2 || !labels.every((label) => HOSTED_HOST_LABEL_RE.test(label))) return null;
  const origin = `${scheme}://${hostHeader}`;
  try {
    const url = new URL(origin);
    if (
      url.protocol !== `${scheme}:` ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.hostname !== hostHeader ||
      url.origin !== origin
    ) {
      return null;
    }
    return origin;
  } catch {
    return null;
  }
}

function hostedRequestUrl(request: Request, origin: string): string | null {
  try {
    const url = new URL(request.url);
    if (url.username !== '' || url.password !== '') return null;
    return `${origin}${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function securityHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({
    ...BASELINE_SECURITY_HEADERS,
    'cache-control': 'no-store',
    ...extra,
  });
}

function emptySecurityResponse(status: number): Response {
  return new Response(null, {
    status,
    headers: securityHeaders({ 'content-length': '0' }),
  });
}

function errorSecurityResponse(
  status: number,
  message: string,
  extra: Record<string, string> = {},
): Response {
  const body = new TextEncoder().encode(message);
  return new Response(body, {
    status,
    headers: securityHeaders({
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(body.byteLength),
      ...extra,
    }),
  });
}

function toResponse(outcome: HostedResponse): Response {
  return new Response(outcome.body, {
    status: outcome.status,
    headers: new Headers(outcome.headers),
  });
}

const MAX_DISPATCH_BODY_BYTES = 1024 * 1024;
const DECLARED_CONTENT_LENGTH_RE = /^\d+$/;

class DispatchBodyTooLargeError extends Error {
  constructor() {
    super(`dispatch request body exceeds the ${String(MAX_DISPATCH_BODY_BYTES)} byte limit`);
    this.name = 'DispatchBodyTooLargeError';
  }
}

/**
 * Stream the dispatch request body under a hard byte budget: the declared
 * content-length is rejected before buffering, and the accumulated stream size
 * is checked per chunk so a lying header cannot bypass the cap.
 */
async function readBoundedDispatchBody(request: Request): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!DECLARED_CONTENT_LENGTH_RE.test(trimmed)) {
      await request.body?.cancel().catch(() => {});
      throw new Error('invalid content-length header');
    }
    const declaredBytes = Number(trimmed);
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes > MAX_DISPATCH_BODY_BYTES) {
      await request.body?.cancel().catch(() => {});
      throw new DispatchBodyTooLargeError();
    }
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DISPATCH_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new DispatchBodyTooLargeError();
      }
      try {
        text += decoder.decode(value, { stream: true });
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      }
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function framePolicyFromBindings(bindings: HostedWorkerBindings): FrameEmbeddingPolicy {
  if (bindings.framePolicyJson === undefined) return parseFrameEmbeddingPolicy(undefined);
  return parseFrameEmbeddingPolicy(parseSafeJson(bindings.framePolicyJson));
}

function resolveCtxAppDataBridge(ctx: unknown): ((appId: string) => unknown) | undefined {
  if (!isRecord(ctx)) return undefined;
  const exportsValue = ctx['exports'];
  if (!isRecord(exportsValue)) return undefined;
  const appDataBridge = exportsValue['AppDataBridge'];
  if (typeof appDataBridge !== 'function') return undefined;
  return (appId: string) => appDataBridge({ props: { appId } });
}

function safeRequestPathname(request: Request): string | null {
  try {
    const url = new URL(request.url);
    if (url.username !== '' || url.password !== '') return null;
    return url.pathname;
  } catch {
    return null;
  }
}

export type HostedWorkerHandler = (request: Request, env: unknown, ctx?: unknown) => Promise<Response>;

export function createHostedWorkerHandler(options: HostedWorkerHandlerOptions = {}): HostedWorkerHandler {
  return async (request, env, ctx) => {
    try {
      const bindings = parseBindings(env);
      if (bindings === null) return errorSecurityResponse(503, 'aiapp-core: hosted service unavailable\n');

      const hostOrigin = canonicalHostedOrigin(bindings.scheme, request.headers.get('host'));
      const pathname = safeRequestPathname(request);
      if (pathname === null) return emptySecurityResponse(404);

      const serviceMatch = SERVICE_PATH_RE.exec(pathname);
      if (serviceMatch !== null) {
        const alias = serviceMatch[1] ?? '';
        let callDepth = 0;
        const rawCallDepth = request.headers.get('x-aiapp-call-depth');
        if (rawCallDepth !== null) {
          const trimmedDepth = rawCallDepth.trim();
          callDepth = /^\d{1,3}$/.test(trimmedDepth) ? Number(trimmedDepth) : -1;
        }

        let verifiedUser: {
          readonly id: string;
          readonly origin?: string;
          readonly scopes?: readonly string[];
          readonly tenantId?: string;
          readonly callerKind?: 'user' | 'agent';
          readonly agentConfirmed?: boolean;
          readonly agentAutoGrantSideEffects?: readonly ('read' | 'write' | 'destructive' | 'billing')[];
          readonly rootCallId?: string;
          readonly maxBudgetMilliCredits?: number;
        } | null = null;
        if (options.verifySession !== undefined) {
          verifiedUser = await options.verifySession(request);
        } else if (bindings.sessionSecret !== undefined && bindings.sessionSecret.length > 0) {
          const token = request.headers.get('x-aiapp-session');
          if (token !== null) {
            const verified = await verifyWebSessionToken(token, bindings.sessionSecret);
            if (verified !== null) {
              verifiedUser = {
                id: verified.id,
                scopes: verified.scopes,
                ...(verified.tenantId !== undefined ? { tenantId: verified.tenantId } : {}),
                ...(verified.origin !== undefined ? { origin: verified.origin } : {}),
                ...(verified.callerKind !== undefined ? { callerKind: verified.callerKind } : {}),
                ...(verified.agentConfirmed !== undefined ? { agentConfirmed: verified.agentConfirmed } : {}),
                ...(verified.agentAutoGrantSideEffects !== undefined
                  ? { agentAutoGrantSideEffects: verified.agentAutoGrantSideEffects }
                  : {}),
                ...(verified.rootCallId !== undefined ? { rootCallId: verified.rootCallId } : {}),
                ...(verified.maxBudgetMilliCredits !== undefined
                  ? { maxBudgetMilliCredits: verified.maxBudgetMilliCredits }
                  : {}),
              };
            }
          }
        }
        const signedOrigin =
          verifiedUser?.origin !== undefined ? canonicalHttpOrigin(verifiedUser.origin) : null;
        const effectiveOrigin = signedOrigin ?? hostOrigin;
        if (effectiveOrigin === null) return emptySecurityResponse(404);

        const envHasStatefulWorker =
          options.resolveStatefulWorker === undefined && hasStatefulWorkerBindingInEnv(env);
        const effectiveResolveStatefulWorker =
          options.resolveStatefulWorker !== undefined
            ? (providerAppId: string) => options.resolveStatefulWorker!(providerAppId, bindings)
            : envHasStatefulWorker
              ? (providerAppId: string) => resolveStatefulWorkerFromEnv(providerAppId, env)
              : undefined;

        let bodyText: string | null = null;
        if (
          request.method.toUpperCase() === 'POST' &&
          (bindings.loader !== null || effectiveResolveStatefulWorker !== undefined)
        ) {
          try {
            bodyText = await readBoundedDispatchBody(request);
          } catch (err) {
            if (err instanceof DispatchBodyTooLargeError) {
              return errorSecurityResponse(413, 'aiapp-core: dispatch request too large\n');
            }
            return errorSecurityResponse(400, 'aiapp-core: dispatch request rejected\n');
          }
        }
        const resolveCapabilityBinding =
          options.resolveCapabilityBinding !== undefined
            ? (appId: string) => options.resolveCapabilityBinding!(appId, bindings)
            : resolveCtxAppDataBridge(ctx);
        const outcome = await handleHostedServiceDispatchRequest({
          method: request.method,
          url: `${effectiveOrigin}${pathname}`,
          alias,
          bodyText,
          verifiedUser,
          claimedUser: request.headers.get('x-aiapp-user'),
          claimedUserId: request.headers.get('x-aiapp-user-id'),
          callDepth,
          ...(verifiedUser?.rootCallId !== undefined ? { rootCallId: verifiedUser.rootCallId } : {}),
          ...(verifiedUser?.maxBudgetMilliCredits !== undefined
            ? { maxBudgetMilliCredits: verifiedUser.maxBudgetMilliCredits }
            : {}),
          catalog: new D1HostedCatalogFace(bindings.catalog),
          artifacts: createR2ArtifactFace(bindings.artifacts),
          loader: bindings.loader,
          ...(effectiveResolveStatefulWorker !== undefined
            ? { resolveStatefulWorker: effectiveResolveStatefulWorker }
            : {}),
          ...(bindings.sessionSecret !== undefined ? { statefulWorkerSessionSecret: bindings.sessionSecret } : {}),
          capabilityBridgeStore: new D1AppScopedKvStore(bindings.catalog),
          ...(resolveCapabilityBinding !== undefined ? { resolveCapabilityBinding } : {}),
        });
        return toResponse(outcome);
      }

      if (pathname === '/_aiapp/health') {
        const method = request.method.toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
          return errorSecurityResponse(405, 'aiapp-core: method not allowed\n', { allow: 'GET, HEAD' });
        }
        const headers = securityHeaders({
          'content-type': 'application/json; charset=utf-8',
        });
        return new Response(
          method === 'HEAD'
            ? null
            : JSON.stringify({
                ok: true,
                service: 'aiapp-core-hosted',
                commercialMode: bindings.commercialMode,
              }),
          { status: 200, headers },
        );
      }

      if (hostOrigin === null) return emptySecurityResponse(404);

      const url = hostedRequestUrl(request, hostOrigin);
      if (url === null) return emptySecurityResponse(404);

      if (pathname === '/host') {
        let bodyText: string | null = null;
        if (request.method.toUpperCase() === 'POST' && bindings.loader !== null) {
          try {
            bodyText = await readBoundedDispatchBody(request);
          } catch (err) {
            if (err instanceof DispatchBodyTooLargeError) {
              return errorSecurityResponse(413, 'aiapp-core: dispatch request too large\n');
            }
            return errorSecurityResponse(400, 'aiapp-core: dispatch request rejected\n');
          }
        }
        const effectiveSponsorGate =
          options.sponsorGate ??
          (bindings.hostedMeterOrigin !== undefined && bindings.billingServiceToken !== undefined
            ? createStoreHostedSponsorGate({
                origin: bindings.hostedMeterOrigin,
                serviceToken: bindings.billingServiceToken,
                ...(bindings.storeService !== undefined
                  ? { fetchImpl: (targetUrl, init) => bindings.storeService!.fetch(new Request(targetUrl, init)) }
                  : options.fetch !== undefined
                    ? { fetchImpl: options.fetch }
                    : {}),
              })
            : undefined);
        if (bindings.commercialMode && effectiveSponsorGate === undefined) {
          return errorSecurityResponse(503, 'aiapp-core: hosted sponsor gate unconfigured\n');
        }
        const outcome = await handleHostedDispatchRequest({
          method: request.method,
          url,
          bodyText,
          catalog: new D1HostedCatalogFace(bindings.catalog),
          artifacts: createR2ArtifactFace(bindings.artifacts),
          loader: bindings.loader,
          ...(effectiveSponsorGate !== undefined
            ? {
                sponsorGate: effectiveSponsorGate,
                pendingSettlementStore: createD1PendingHostedSettlementStore(bindings.catalog),
              }
            : {}),
        });
        return toResponse(outcome);
      }

      const framePolicy = options.framePolicy ?? framePolicyFromBindings(bindings);
      const outcome = await handleHostedRequest({
        method: request.method,
        url,
        catalog: new D1HostedCatalogFace(bindings.catalog),
        artifacts: createR2ArtifactFace(bindings.artifacts),
        framePolicy,
      });
      return toResponse(outcome);
    } catch {
      return errorSecurityResponse(500, 'aiapp-core: internal error\n');
    }
  };
}

const hostedWorkerHandler = createHostedWorkerHandler();

const hostedWorker = {
  fetch(request: Request, env: HostedWorkerEnv, ctx?: unknown): Promise<Response> {
    return hostedWorkerHandler(request, env, ctx);
  },
  async scheduled(_event: unknown, env: HostedWorkerEnv): Promise<void> {
    const bindings = parseBindings(env);
    if (bindings === null) return;
    if (bindings.hostedMeterOrigin === undefined || bindings.billingServiceToken === undefined) return;
    const sponsorGate = createStoreHostedSponsorGate({
      origin: bindings.hostedMeterOrigin,
      serviceToken: bindings.billingServiceToken,
      ...(bindings.storeService !== undefined
        ? { fetchImpl: (targetUrl, init) => bindings.storeService!.fetch(new Request(targetUrl, init)) }
        : {}),
    });
    await reconcilePendingHostedSettlements(
      createD1PendingHostedSettlementStore(bindings.catalog),
      sponsorGate,
    );
  },
};

export default hostedWorker;
