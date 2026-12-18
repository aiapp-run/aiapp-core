import { Miniflare } from 'miniflare';

import { canonicalJson, ContractError, sha256Hex } from '../../contracts/index.js';
import { parseSafeJson } from '../../contracts/safe-json.js';
import type { Digest, DshKernelPin } from '../../contracts/index.js';
import type { SyntheticUser } from '../identity.js';
import {
  CONTRACT_VIOLATION_PREFIX,
  DEFAULT_DSH_ADAPTER_GRAPH_DIGEST,
  DEFAULT_HOST_MODULE_ADAPTER_GRAPH_DIGEST,
  WORKER_JSON_BODY_BYTE_BUDGET,
  WORKER_JSON_GATEWAY_PAYLOAD_BYTE_BUDGET,
  WORKER_SAFE_JSON_HELPERS,
  materializeWorkerdModuleGraph,
} from './module-graph.js';

import { readResponseBodyBounded } from '../response-body-bounded.js';
export { readResponseBodyBounded };
import type {
  MaterializedWorkerdGraph,
  WorkerModuleGraphDigest,
  WorkerModuleRole,
  WorkerModuleSnapshot,
} from './module-graph.js';

export {
  CONTRACT_VIOLATION_PREFIX,
  CORDIS_SHIM_SOURCE,
  DEFAULT_DSH_ADAPTER_GRAPH_DIGEST,
  DEFAULT_HOST_MODULE_ADAPTER_GRAPH_DIGEST,
  DEVICE_FS_UNSUPPORTED_STUB_SOURCE,
  DSH_WRAPPER_SOURCE,
  HOST_NODE_FS_PROMISES_GUARD,
  WORKERD_IMPORT_META_URL_TRANSFORM_ID,
  WRAPPER_SOURCE,
  computeAdapterGraphDigest,
  computeGraphDigest,
  inferWorkerModuleRole,
  materializeDshKernelForWorkerd,
  materializeWorkerdModuleGraph,
} from './module-graph.js';
export type {
  MaterializedKernelResult,
  MaterializedWorkerdGraph,
  MaterializeWorkerdGraphInput,
  WorkerModuleGraphDigest,
  WorkerModuleRole,
  WorkerModuleSnapshot,
} from './module-graph.js';

export interface HostCallContext {
  user: SyntheticUser | null;
  caller: { appId: string; environment: string; releaseId: string } | null;
  provider: { appId: string; environment: string; releaseId: string };
}

export interface HostRunConfig {
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
  limits: { cpuMs: number; subRequests: number };
  globalOutbound: null;
}

export const HOST_RUN_CONFIG: HostRunConfig = {
  compatibilityDate: '2026-07-12',
  compatibilityFlags: ['nodejs_compat'],
  limits: { cpuMs: 5000, subRequests: 0 },
  globalOutbound: null,
};

Object.freeze(HOST_RUN_CONFIG.compatibilityFlags);
Object.freeze(HOST_RUN_CONFIG.limits);
Object.freeze(HOST_RUN_CONFIG);

export interface HostKeyInit {
  appId: string;
  environment: string;
  kernel: string;
  hostArtifactDigest: Digest;
  hostInterfaceVersion: number;
  runConfig: HostRunConfig;
  /**
   * Digest of the ACTUAL executed DSH kernel module (`dsh-kernel-base.js`).
   * Preferred over `dshKernelDigest`; takes precedence if both are provided.
   */
  executedKernelDigest?: Digest;
  /**
   * Backward-compatible alias for `executedKernelDigest` (used by existing
   * `server.ts` call sites).
   */
  dshKernelDigest?: Digest;
  /**
   * Canonical digest over semantic adapter/wrapper/shim/stub/asset modules.
   * Defaults to the active built-in adapter graph digest for DSH or HostModule mode.
   */
  adapterGraphDigest?: Digest;
  /**
   * Optional canonical digest over the entire finalized module graph handed to
   * `env.LOADER.get`.
   */
  moduleGraphDigest?: Digest;
  /** Optional policy digest beyond `runConfig`. */
  policyDigest?: Digest;
  /**
   * Optional guard only: never hashed into the cache key. Throws if equal to
   * `executedKernelDigest` so an SDK digest can never spoof execution identity.
   */
  sdkSha256?: Digest;
}

/**
 * Compute a deterministic dynamic-worker cache key from:
 * - app/environment/core kernel tuple
 * - host artifact digest & interface version
 * - ACTUAL executed DSH kernel digest (when DSH mode is active)
 * - semantic adapter/wrapper/shim graph digest (+ optional full module graph digest)
 * - runtime execution policy (`runConfig` + optional `policyDigest`)
 *
 * Strictly independent of request origin, aliases, static themes, `releaseId`,
 * `sdkSha256`, or display-only pin metadata (`upstreamTag`, `version`, `commit`).
 */
export function computeHostKey(init: HostKeyInit): string {
  const executedKernelDigest = init.executedKernelDigest ?? init.dshKernelDigest;
  if (init.sdkSha256 !== undefined) {
    if (
      (executedKernelDigest !== undefined && executedKernelDigest === init.sdkSha256) ||
      init.hostArtifactDigest === init.sdkSha256 ||
      (init.moduleGraphDigest !== undefined && init.moduleGraphDigest === init.sdkSha256)
    ) {
      throw new Error(
        'aiapp-core: sdkSha256 must not equal any execution artifact digest (SDK digest cannot substitute execution identity)',
      );
    }
  }
  const executionMode: 'dsh' | 'host-module' =
    executedKernelDigest !== undefined ? 'dsh' : 'host-module';
  const adapterGraphDigest =
    init.adapterGraphDigest ??
    (executionMode === 'dsh'
      ? DEFAULT_DSH_ADAPTER_GRAPH_DIGEST
      : DEFAULT_HOST_MODULE_ADAPTER_GRAPH_DIGEST);

  const sortedFlags = [...new Set(init.runConfig.compatibilityFlags)].sort();
  const normalizedKeyMaterial = {
    schemaVersion: 2,
    appId: init.appId,
    environment: init.environment,
    kernel: init.kernel,
    executionMode,
    hostArtifactDigest: init.hostArtifactDigest,
    hostInterfaceVersion: init.hostInterfaceVersion,
    ...(executedKernelDigest !== undefined ? { executedKernelDigest } : {}),
    adapterGraphDigest,
    ...(init.moduleGraphDigest !== undefined ? { moduleGraphDigest: init.moduleGraphDigest } : {}),
    runConfig: {
      compatibilityDate: init.runConfig.compatibilityDate,
      compatibilityFlags: sortedFlags,
      limits: {
        cpuMs: init.runConfig.limits.cpuMs,
        subRequests: init.runConfig.limits.subRequests,
      },
      globalOutbound: init.runConfig.globalOutbound,
    },
    ...(init.policyDigest !== undefined ? { policyDigest: init.policyDigest } : {}),
  };
  return `aiapp-host:${sha256Hex(canonicalJson(normalizedKeyMaterial))}`;
}

export interface LoaderDispatchRequest {
  hostKey: string;
  hostSource: string;
  service: string;
  input: unknown;
  context?: HostCallContext;
  dshKernelSource?: string;
  dshKernelPin?: DshKernelPin;
  /** Optional pre-materialized module graph (used by HostExecutor / Z3 integration). */
  materializedGraph?: MaterializedWorkerdGraph;
  /** Optional pre-built final module map passed verbatim to `env.LOADER.get`. */
  preBuiltModules?: Record<string, string>;
  /** Optional additional semantic modules (adapters/VFS assets) to include in the graph. */
  extraModules?: Record<string, string>;
  /** Optional explicit role overrides for `preBuiltModules` / `extraModules`. */
  moduleRoles?: Record<string, WorkerModuleRole>;
  /** Optional runConfig override (defaults to `HOST_RUN_CONFIG`). */
  runConfig?: HostRunConfig;
  /** Optional flag to disallow legacy workerd kernel normalization (default true). */
  allowKernelWorkerdCompat?: boolean;
}

/** Gateway-verified digest audit of the actual modules handed to `env.LOADER.get`. */
export interface LastDispatchModuleAudit {
  hostKey: string;
  service: string;
  status: number;
  isDsh: boolean;
  didBind: boolean;
  businessHandlerInvoked: boolean;
  executedKernelDigest: Digest | null;
  executedKernelByteSize: number | null;
  graphDigest: Digest;
  adapterGraphDigest: Digest;
  modules: WorkerModuleSnapshot[];
  targetTransforms: string[];
  transformedForWorkerd: boolean;
  sourceArtifactSha256: Digest | null;
  verifiedInGateway: true;
}

/**
 * Self-proving raw module byte sample from the most recent loader dispatch.
 * Allows external auditors (e.g. Z6) to independently hash `sample.modules[name]`
 * and verify equality against HTTP/stats observations.
 */
export interface LastDispatchModuleSample {
  hostKey: string;
  service: string;
  status: number;
  isDsh: boolean;
  businessHandlerInvoked: boolean;
  /** Defensive copy of the exact UTF-8 module strings handed to `env.LOADER.get`. */
  modules: Record<string, string>;
  /** Gateway-verified digest audit for those exact bytes. */
  audit: LastDispatchModuleAudit;
}

/** Boundary event emitted right before modules cross into `env.LOADER.get`. */
export interface LoaderAuditBoundaryEvent {
  hostKey: string;
  service: string;
  isDsh: boolean;
  modules: Readonly<Record<string, string>>;
  moduleGraph: WorkerModuleGraphDigest;
  runConfig: HostRunConfig;
}

export interface TestAppStorageBinding {
  appId: string;
  environment: string;
  handler: (req: Request) => Promise<Response>;
}

export interface CreateLoaderGatewayOptions {
  /** Optional audit hook called right before modules are sent to `env.LOADER.get`. */
  onBeforeLoaderGet?: (event: LoaderAuditBoundaryEvent) => void;
  /**
   * Optional opt-in per-scope APP_STORAGE service bindings for tests and examples.
   * When omitted or empty, Miniflare is constructed without serviceBindings and
   * dynamic workers receive `env: {}`.
   */
  testAppStorageBindings?: ReadonlyArray<TestAppStorageBinding>;
}

export interface LoaderDispatchResult {
  status: number;
  body: string;
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  businessDispatches: number;
  unregisteredRejects: number;
  contractViolations: number;
  digestFailures: number;
  businessHandlerInvoked: boolean;
  actualAudit: LastDispatchModuleAudit | null;
}

export interface LoaderGatewayStats {
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  boundKeys: string[];
  /** Count of dispatches where an actual registered business handler executed. */
  businessDispatches: number;
  /** Count of 404 dispatches where zero business handler executed. */
  unregisteredRejects: number;
  /** Count of HostModule contract violation failures (no bind, no business dispatch). */
  contractViolations: number;
  /** Count of pre-load module digest verification failures (rejected before `env.LOADER.get`). */
  digestFailures: number;
  /** Gateway-verified actual module digest audit of the most recent dispatch. */
  lastDispatchAudit: LastDispatchModuleAudit | null;
}

export interface LoaderGateway {
  dispatch(req: LoaderDispatchRequest): Promise<LoaderDispatchResult>;
  stats(): LoaderGatewayStats;
  /** Return a defensive copy of the most recent dispatch's exact module bytes + digests. */
  lastDispatchModuleSample(): LastDispatchModuleSample | null;
  dispose(): Promise<void>;
}

/**
 * Module-level audit slot recording the most recent dispatch's exact module
 * bytes handed to `env.LOADER.get`, so black-box tests using `startDevServer` /
 * `launchDev` can independently re-hash the real bytes without touching internals.
 */
let latestProcessDispatchSample: LastDispatchModuleSample | null = null;

function cloneDispatchSample(sample: LastDispatchModuleSample | null): LastDispatchModuleSample | null {
  if (sample === null) return null;
  return {
    hostKey: sample.hostKey,
    service: sample.service,
    status: sample.status,
    isDsh: sample.isDsh,
    businessHandlerInvoked: sample.businessHandlerInvoked,
    modules: { ...sample.modules },
    audit: {
      ...sample.audit,
      modules: sample.audit.modules.map((m) => ({ ...m })),
    },
  };
}

/** Return a defensive copy of the most recent dispatch's raw module bytes + verified digests. */
export function getLastLoaderDispatchSample(): LastDispatchModuleSample | null {
  return cloneDispatchSample(latestProcessDispatchSample);
}

/** Reset the module-level last-dispatch audit slot (useful between isolated test cases). */
export function resetLastLoaderDispatchSample(): void {
  latestProcessDispatchSample = null;
}

/**
 * Parent workerd gateway script.
 *
 * Guarantees:
 * - ZERO text replacement or mutation of any module string inside the gateway.
 * - Independently computes SHA-256 (Web Crypto) on every `workerCode.modules[name].js`
 *   string AND canonical `graphDigest` / `adapterGraphDigest` before `env.LOADER.get`.
 * - Rejects before `env.LOADER.get` if any module digest, graph digest, or bound
 *   hostKey graph diverges.
 * - Passes gateway-verified actual execution digests to the dynamic worker via
 *   `x-aiapp-executed-module-graph` (pin digests are stripped before forwarding).
 * - Separates loader counters (`loaderGets`, `loaderBinds`, `codeFetches`) from
 *   business execution counters (`businessDispatches`, `unregisteredRejects`).
 */
const GATEWAY_SOURCE = `
${WORKER_SAFE_JSON_HELPERS}
let loaderGets = 0;
let loaderBinds = 0;
let codeFetches = 0;
let businessDispatches = 0;
let unregisteredRejects = 0;
let contractViolations = 0;
let digestFailures = 0;
const MAX_BOUND_AUDITS = 256;
const boundAudits = new Map();
const CONTRACT_VIOLATION_PREFIX = ${JSON.stringify(CONTRACT_VIOLATION_PREFIX)};
const encoder = new TextEncoder();

function compareName(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'number' || t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error('canonicalJson: prototype-pollution key "' + key + '"');
    }
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

async function sha256Digest(text) {
  const bytes = encoder.encode(text);
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < arr.length; i += 1) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return { digest: 'sha256:' + hex, byteSize: bytes.byteLength };
}

export default {
  async fetch(req, env) {
    let payload;
    try {
      payload = await readJsonBodyBounded(req.body, ${WORKER_JSON_GATEWAY_PAYLOAD_BYTE_BUDGET});
    } catch {
      contractViolations += 1;
      return Response.json({
        status: 400,
        body: JSON.stringify({ error: 'invalid_gateway_payload' }),
        loaderGets,
        loaderBinds,
        codeFetches,
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        didBind: false,
        businessHandlerInvoked: false,
        actualAudit: null,
      });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      contractViolations += 1;
      return Response.json({
        status: 400,
        body: JSON.stringify({ error: 'invalid_gateway_payload_object' }),
        loaderGets,
        loaderBinds,
        codeFetches,
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        didBind: false,
        businessHandlerInvoked: false,
        actualAudit: null,
      });
    }
    const {
      hostKey,
      modules,
      moduleRoles,
      expectedModuleDigests,
      expectedGraphDigest,
      expectedAdapterGraphDigest,
      expectedExecutedKernelDigest,
      runConfig,
      service,
      input,
      context,
      dshKernelMeta,
      targetTransforms,
      transformedForWorkerd,
      sourceArtifactSha256,
      appStorageBindingName,
    } = payload;

    if (!modules || typeof modules !== 'object' || typeof modules['main.js'] !== 'string' || typeof modules['host.js'] !== 'string') {
      digestFailures += 1;
      return Response.json({
        status: 500,
        body: JSON.stringify({ error: 'module_digest_verification_failed: invalid finalized module map' }),
        loaderGets,
        loaderBinds,
        codeFetches,
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        didBind: false,
        businessHandlerInvoked: false,
        actualAudit: null,
      });
    }

    const sortedNames = Object.getOwnPropertyNames(modules).sort(compareName);
    for (const name of sortedNames) {
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        digestFailures += 1;
        return Response.json({
          status: 500,
          body: JSON.stringify({ error: 'module_digest_verification_failed: prototype-pollution module key ' + name }),
          loaderGets,
          loaderBinds,
          codeFetches,
          businessDispatches,
          unregisteredRejects,
          contractViolations,
          digestFailures,
          didBind: false,
          businessHandlerInvoked: false,
          actualAudit: null,
        });
      }
    }
    const workerModules = {};
    const actualSnapshots = [];
    for (const name of sortedNames) {
      const src = modules[name];
      if (typeof src !== 'string') {
        digestFailures += 1;
        return Response.json({
          status: 500,
          body: JSON.stringify({ error: 'module_digest_verification_failed: non-string module ' + name }),
          loaderGets,
          loaderBinds,
          codeFetches,
          businessDispatches,
          unregisteredRejects,
          contractViolations,
          digestFailures,
          didBind: false,
          businessHandlerInvoked: false,
          actualAudit: null,
        });
      }
      const { digest, byteSize } = await sha256Digest(src);
      const expectedDigest = expectedModuleDigests && Object.hasOwn(expectedModuleDigests, name)
        ? expectedModuleDigests[name]
        : undefined;
      if (!expectedModuleDigests || expectedDigest !== digest) {
        digestFailures += 1;
        return Response.json({
          status: 500,
          body: JSON.stringify({
            error: 'module_digest_verification_failed: module "' + name + '" expected ' +
              String(expectedDigest) + ' got ' + digest,
          }),
          loaderGets,
          loaderBinds,
          codeFetches,
          businessDispatches,
          unregisteredRejects,
          contractViolations,
          digestFailures,
          didBind: false,
          businessHandlerInvoked: false,
          actualAudit: null,
        });
      }
      const role = (moduleRoles && Object.hasOwn(moduleRoles, name) ? moduleRoles[name] : undefined) || 'plugin-dep';
      workerModules[name] = { js: src };
      actualSnapshots.push({ name, role, sha256: digest, digest, byteSize });
    }

    const graphHash = await sha256Digest(
      canonicalJson({
        schema: 'aiapp-kernel-module-graph-v1',
        modules: actualSnapshots.map((m) => ({
          name: m.name,
          role: m.role,
          sha256: m.sha256,
          byteSize: m.byteSize,
        })),
      }),
    );
    const adapterSnapshots = actualSnapshots.filter((m) => m.role !== 'plugin-host' && m.role !== 'kernel-base');
    const adapterHash = await sha256Digest(
      canonicalJson({
        schema: 'aiapp-kernel-adapter-graph-v1',
        adapters: adapterSnapshots.map((m) => ({
          name: m.name,
          role: m.role,
          sha256: m.sha256,
          byteSize: m.byteSize,
        })),
      }),
    );
    const kernelSnap = actualSnapshots.find((m) => m.name === 'dsh-kernel-base.js') || null;
    const isDsh = kernelSnap !== null;
    const actualExecutedKernelDigest = kernelSnap ? kernelSnap.sha256 : null;
    const actualExecutedKernelByteSize = kernelSnap ? kernelSnap.byteSize : null;

    if (
      graphHash.digest !== expectedGraphDigest ||
      adapterHash.digest !== expectedAdapterGraphDigest ||
      actualExecutedKernelDigest !== (expectedExecutedKernelDigest ?? null)
    ) {
      digestFailures += 1;
      return Response.json({
        status: 500,
        body: JSON.stringify({
          error: 'module_digest_verification_failed: graph digest mismatch',
        }),
        loaderGets,
        loaderBinds,
        codeFetches,
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        didBind: false,
        businessHandlerInvoked: false,
        actualAudit: null,
      });
    }

    const existingBound = boundAudits.get(hostKey);
    if (existingBound && existingBound.graphDigest !== graphHash.digest) {
      digestFailures += 1;
      return Response.json({
        status: 500,
        body: JSON.stringify({
          error: 'host_key_module_graph_collision: hostKey already bound to ' +
            existingBound.graphDigest + ' but received ' + graphHash.digest,
        }),
        loaderGets,
        loaderBinds,
        codeFetches,
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        didBind: false,
        businessHandlerInvoked: false,
        actualAudit: null,
      });
    }

    const verifiedModuleSummary = {
      executedKernelDigest: actualExecutedKernelDigest,
      executedKernelByteSize: actualExecutedKernelByteSize,
      graphDigest: graphHash.digest,
      adapterGraphDigest: adapterHash.digest,
      modules: actualSnapshots,
      targetTransforms: Array.isArray(targetTransforms) ? targetTransforms : [],
      transformedForWorkerd: Boolean(transformedForWorkerd),
      sourceArtifactSha256: sourceArtifactSha256 || null,
    };

    const workerCode = {
      compatibilityDate: runConfig.compatibilityDate,
      compatibilityFlags: runConfig.compatibilityFlags,
      mainModule: 'main.js',
      modules: workerModules,
      env:
        appStorageBindingName && env[appStorageBindingName]
          ? { APP_STORAGE: env[appStorageBindingName] }
          : {},
      globalOutbound: runConfig.globalOutbound,
      limits: runConfig.limits,
    };

    let didLoad = false;
    loaderGets += 1;
    const stub = env.LOADER.get(hostKey, async () => {
      codeFetches += 1;
      didLoad = true;
      if (!boundAudits.has(hostKey) && boundAudits.size >= MAX_BOUND_AUDITS) {
        const oldestKey = boundAudits.keys().next().value;
        if (oldestKey !== undefined) boundAudits.delete(oldestKey);
      }
      boundAudits.set(hostKey, verifiedModuleSummary);
      return workerCode;
    });

    const activeSummary = boundAudits.get(hostKey) || verifiedModuleSummary;

    let res;
    let body;
    try {
      const headers = {
        'content-type': 'application/json',
        'x-aiapp-executed-module-graph': JSON.stringify(activeSummary),
      };
      if (context !== undefined) {
        headers['x-aiapp-internal-context'] = JSON.stringify(context);
      }
      if (dshKernelMeta !== undefined) {
        headers['x-aiapp-dsh-kernel-pin'] = JSON.stringify(dshKernelMeta);
      }
      res = await stub.getEntrypoint().fetch(
        'https://host.invalid/' + encodeURIComponent(service),
        {
          method: 'POST',
          headers,
          body: JSON.stringify(input),
          redirect: 'manual',
        },
      );
      body = new TextDecoder('utf-8', { fatal: true }).decode(
        await readBodyBytesBounded(res.body, ${WORKER_JSON_BODY_BYTE_BUDGET}),
      );
    } catch (err) {
      const rawMsg = (err && err.message) || String(err);
      const safeMsg = rawMsg.includes('had hung and would never generate a response')
        ? 'had hung and would never generate a response'
        : 'worker execution rejected';
      contractViolations += 1;
      return Response.json({
        status: 500,
        body: JSON.stringify({
          error:
            'host bundle violates the HostModule contract: default export must expose a "services" record (worker load failed: ' +
            safeMsg +
            ')',
        }),
        loaderGets,
        loaderBinds,
        codeFetches,
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        didBind: false,
        businessHandlerInvoked: false,
        actualAudit: null,
      });
    }

    const isContractViolation =
      res.status === 500 && body.startsWith(CONTRACT_VIOLATION_PREFIX);
    if (isContractViolation) {
      contractViolations += 1;
    }
    const didBind = didLoad && !isContractViolation;
    if (didBind) {
      loaderBinds += 1;
    }
    const businessHandlerInvoked =
      !isContractViolation && res.headers.get('x-aiapp-business-invoked') === '1';
    if (businessHandlerInvoked) {
      businessDispatches += 1;
    } else if (res.status === 404 && !isContractViolation) {
      unregisteredRejects += 1;
    }

    const actualAudit = {
      hostKey,
      service,
      status: res.status,
      isDsh,
      didBind,
      businessHandlerInvoked,
      executedKernelDigest: activeSummary.executedKernelDigest,
      executedKernelByteSize: activeSummary.executedKernelByteSize,
      graphDigest: activeSummary.graphDigest,
      adapterGraphDigest: activeSummary.adapterGraphDigest,
      modules: activeSummary.modules,
      targetTransforms: activeSummary.targetTransforms,
      transformedForWorkerd: activeSummary.transformedForWorkerd,
      sourceArtifactSha256: activeSummary.sourceArtifactSha256,
      verifiedInGateway: true,
    };

    return Response.json({
      status: res.status,
      body,
      loaderGets,
      loaderBinds,
      codeFetches,
      businessDispatches,
      unregisteredRejects,
      contractViolations,
      digestFailures,
      didBind,
      businessHandlerInvoked,
      actualAudit,
    });
  },
};
`;

export interface GatewayWireResponse {
  status: number;
  body: string;
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  businessDispatches: number;
  unregisteredRejects: number;
  contractViolations: number;
  digestFailures: number;
  didBind: boolean;
  businessHandlerInvoked: boolean;
  actualAudit: LastDispatchModuleAudit | null;
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function isWorkerModuleRole(value: unknown): value is WorkerModuleRole {
  return (
    value === 'kernel-base' ||
    value === 'wrapper' ||
    value === 'shim' ||
    value === 'bridge' ||
    value === 'plugin-host' ||
    value === 'plugin-dep'
  );
}

function isDigestString(value: unknown): value is Digest {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

function isWorkerModuleSnapshot(value: unknown): value is WorkerModuleSnapshot {
  return (
    isPlainRecord(value) &&
    typeof value['name'] === 'string' &&
    isWorkerModuleRole(value['role']) &&
    isDigestString(value['sha256']) &&
    isDigestString(value['digest']) &&
    isNonNegativeSafeInt(value['byteSize'])
  );
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseLastDispatchModuleAudit(value: unknown): LastDispatchModuleAudit | null {
  if (value === null) return null;
  if (
    !isPlainRecord(value) ||
    typeof value['hostKey'] !== 'string' ||
    typeof value['service'] !== 'string' ||
    !isNonNegativeSafeInt(value['status']) ||
    typeof value['isDsh'] !== 'boolean' ||
    typeof value['didBind'] !== 'boolean' ||
    typeof value['businessHandlerInvoked'] !== 'boolean' ||
    (value['executedKernelDigest'] !== null && !isDigestString(value['executedKernelDigest'])) ||
    (value['executedKernelByteSize'] !== null && !isNonNegativeSafeInt(value['executedKernelByteSize'])) ||
    !isDigestString(value['graphDigest']) ||
    !isDigestString(value['adapterGraphDigest']) ||
    !Array.isArray(value['modules']) ||
    !value['modules'].every(isWorkerModuleSnapshot) ||
    !Array.isArray(value['targetTransforms']) ||
    !value['targetTransforms'].every((item): item is string => typeof item === 'string') ||
    typeof value['transformedForWorkerd'] !== 'boolean' ||
    (value['sourceArtifactSha256'] !== null && !isDigestString(value['sourceArtifactSha256'])) ||
    value['verifiedInGateway'] !== true
  ) {
    throw new Error('aiapp-core: invalid loader gateway actualAudit wire payload');
  }
  return {
    hostKey: value['hostKey'],
    service: value['service'],
    status: value['status'],
    isDsh: value['isDsh'],
    didBind: value['didBind'],
    businessHandlerInvoked: value['businessHandlerInvoked'],
    executedKernelDigest: value['executedKernelDigest'],
    executedKernelByteSize: value['executedKernelByteSize'],
    graphDigest: value['graphDigest'],
    adapterGraphDigest: value['adapterGraphDigest'],
    modules: value['modules'],
    targetTransforms: value['targetTransforms'],
    transformedForWorkerd: value['transformedForWorkerd'],
    sourceArtifactSha256: value['sourceArtifactSha256'],
    verifiedInGateway: true,
  };
}

/**
 * Strict parse of the loader gateway's IPC answer. Every numeric face
 * (status, loader counters) must be a non-negative safe integer: the parent
 * feeds these through `Math.max` bookkeeping, and one NaN on the wire would
 * permanently poison the stats surface. A broken or mismatched gateway answer
 * refuses here by name instead.
 */
export function parseLoaderGatewayWireResponse(raw: unknown): GatewayWireResponse {
  if (
    !isPlainRecord(raw) ||
    !isNonNegativeSafeInt(raw['status']) ||
    typeof raw['body'] !== 'string' ||
    !isNonNegativeSafeInt(raw['loaderGets']) ||
    !isNonNegativeSafeInt(raw['loaderBinds']) ||
    !isNonNegativeSafeInt(raw['codeFetches']) ||
    !isNonNegativeSafeInt(raw['businessDispatches']) ||
    !isNonNegativeSafeInt(raw['unregisteredRejects']) ||
    !isNonNegativeSafeInt(raw['contractViolations']) ||
    !isNonNegativeSafeInt(raw['digestFailures']) ||
    typeof raw['didBind'] !== 'boolean' ||
    typeof raw['businessHandlerInvoked'] !== 'boolean'
  ) {
    throw new Error('aiapp-core: invalid loader gateway wire response');
  }
  return {
    status: raw['status'],
    body: raw['body'],
    loaderGets: raw['loaderGets'],
    loaderBinds: raw['loaderBinds'],
    codeFetches: raw['codeFetches'],
    businessDispatches: raw['businessDispatches'],
    unregisteredRejects: raw['unregisteredRejects'],
    contractViolations: raw['contractViolations'],
    digestFailures: raw['digestFailures'],
    didBind: raw['didBind'],
    businessHandlerInvoked: raw['businessHandlerInvoked'],
    actualAudit: parseLastDispatchModuleAudit(raw['actualAudit']),
  };
}

function scopeBindingKey(appId: string, environment: string): string {
  return JSON.stringify([appId, environment]);
}

/**
 * Create a single-Miniflare-instance Worker Loader gateway.
 * All dynamic host isolates are loaded and cached inside this parent instance.
 */
export async function createLoaderGateway(
  opts?: CreateLoaderGatewayOptions,
): Promise<LoaderGateway> {
  const testBindings = opts?.testAppStorageBindings;
  const scopeBindingMap = new Map<string, string>();
  type MiniflareServiceBindings = NonNullable<ConstructorParameters<typeof Miniflare>[0]['serviceBindings']>;
  const serviceBindings: MiniflareServiceBindings = {};
  const hasTestBindings = testBindings !== undefined && testBindings.length > 0;

  if (hasTestBindings) {
    testBindings.forEach((binding, idx) => {
      if (binding.appId.trim().length === 0 || binding.environment.trim().length === 0) {
        throw new ContractError(
          `createLoaderGateway: testAppStorageBindings[${idx}] appId and environment must be non-empty`,
        );
      }
      const scopeKey = scopeBindingKey(binding.appId, binding.environment);
      if (scopeBindingMap.has(scopeKey)) {
        throw new ContractError(
          `createLoaderGateway: duplicate APP_STORAGE binding for (${binding.appId}, ${binding.environment})`,
        );
      }
      const bindingName = `__AIAPP_TEST_STORAGE_${idx}`;
      scopeBindingMap.set(scopeKey, bindingName);
      serviceBindings[bindingName] = (async (mfReq: unknown) =>
        binding.handler(mfReq as Request)) as MiniflareServiceBindings[string];
    });
  }

  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: 'gateway.mjs', contents: GATEWAY_SOURCE }],
    compatibilityDate: '2026-07-12',
    compatibilityFlags: ['nodejs_compat', 'experimental'],
    workerLoaders: { LOADER: {} },
    ...(hasTestBindings ? { serviceBindings } : {}),
    outboundService: () => {
      throw new Error('External network prohibited');
    },
  });

  await mf.ready;

  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  let loaderGets = 0;
  let loaderBinds = 0;
  let codeFetches = 0;
  let businessDispatches = 0;
  let unregisteredRejects = 0;
  let contractViolations = 0;
  let digestFailures = 0;
  const boundKeys = new Set<string>();
  let lastDispatchAudit: LastDispatchModuleAudit | null = null;
  let lastDispatchSample: LastDispatchModuleSample | null = null;

  return {
    async dispatch(req: LoaderDispatchRequest): Promise<LoaderDispatchResult> {
      if (disposed) {
        throw new Error('aiapp-core: loader gateway has been disposed');
      }

      if (
        req.dshKernelPin !== undefined &&
        req.dshKernelPin.sdkSha256 !== undefined &&
        req.dshKernelPin.sdkSha256 === req.dshKernelPin.runtimeArtifactSha256
      ) {
        throw new Error(
          'aiapp-core: dshKernel.sdkSha256 must not equal runtimeArtifactSha256 (SDK digest cannot substitute runtime artifact)',
        );
      }

      const graph =
        req.materializedGraph ??
        materializeWorkerdModuleGraph({
          hostSource: req.hostSource,
          ...(req.dshKernelSource !== undefined ? { dshKernelSource: req.dshKernelSource } : {}),
          ...(req.preBuiltModules !== undefined ? { preBuiltModules: req.preBuiltModules } : {}),
          ...(req.extraModules !== undefined ? { extraModules: req.extraModules } : {}),
          ...(req.moduleRoles !== undefined ? { moduleRoles: req.moduleRoles } : {}),
          ...(req.allowKernelWorkerdCompat !== undefined
            ? { allowKernelWorkerdCompat: req.allowKernelWorkerdCompat }
            : {}),
        });

      const runConfig = req.runConfig ?? HOST_RUN_CONFIG;
      const expectedModuleDigests: Record<string, Digest> = {};
      for (const snap of graph.digest.modules) {
        expectedModuleDigests[snap.name] = snap.digest;
      }

      // Emit boundary event with the exact raw module strings before IPC handoff.
      opts?.onBeforeLoaderGet?.({
        hostKey: req.hostKey,
        service: req.service,
        isDsh: graph.isDsh,
        modules: { ...graph.modules },
        moduleGraph: {
          ...graph.digest,
          modules: graph.digest.modules.map((m) => ({ ...m })),
        },
        runConfig,
      });

      // Only pass provenance labels (never runtimeArtifactSha256 or sdkSha256)
      // to the dynamic worker — execution digests are injected exclusively from
      // the gateway's independent Web Crypto verification over workerCode.modules.
      const dshKernelMeta =
        req.dshKernelPin !== undefined
          ? {
              upstreamTag: req.dshKernelPin.upstreamTag,
              version: req.dshKernelPin.version,
              commit: req.dshKernelPin.commit,
              pluginInterfaceVersion: req.dshKernelPin.pluginInterfaceVersion,
            }
          : undefined;

      const provider = req.context?.provider;
      const appStorageBindingName =
        provider !== undefined
          ? (scopeBindingMap.get(scopeBindingKey(provider.appId, provider.environment)) ?? null)
          : null;

      const res = await mf.dispatchFetch('https://gateway.invalid/dispatch', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hostKey: req.hostKey,
          modules: graph.modules,
          moduleRoles: graph.moduleRoles,
          expectedModuleDigests,
          expectedGraphDigest: graph.digest.graphDigest,
          expectedAdapterGraphDigest: graph.digest.adapterGraphDigest,
          expectedExecutedKernelDigest: graph.digest.executedKernelDigest,
          runConfig: {
            compatibilityDate: runConfig.compatibilityDate,
            compatibilityFlags: [...runConfig.compatibilityFlags],
            limits: {
              cpuMs: runConfig.limits.cpuMs,
              subRequests: runConfig.limits.subRequests,
            },
            globalOutbound: runConfig.globalOutbound,
          },
          service: req.service,
          input: req.input,
          ...(req.context !== undefined ? { context: req.context } : {}),
          ...(dshKernelMeta !== undefined ? { dshKernelMeta } : {}),
          targetTransforms: graph.kernelMaterialization?.targetTransforms ?? [],
          transformedForWorkerd: graph.kernelMaterialization?.transformedForWorkerd ?? false,
          sourceArtifactSha256: graph.kernelMaterialization?.transformedForWorkerd
            ? graph.kernelMaterialization.inputDigest
            : null,
          appStorageBindingName,
        }),
      });

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`aiapp-core: loader gateway returned HTTP ${String(res.status)}`);
      }
      const payload = parseLoaderGatewayWireResponse(
        parseSafeJson(
          new TextDecoder('utf-8', { fatal: true }).decode(
            await readResponseBodyBounded(res, WORKER_JSON_BODY_BYTE_BUDGET),
          ),
        ),
      );
      loaderGets = Math.max(loaderGets, payload.loaderGets);
      loaderBinds = Math.max(loaderBinds, payload.loaderBinds);
      codeFetches = Math.max(codeFetches, payload.codeFetches);
      businessDispatches = Math.max(businessDispatches, payload.businessDispatches);
      unregisteredRejects = Math.max(unregisteredRejects, payload.unregisteredRejects);
      contractViolations = Math.max(contractViolations, payload.contractViolations);
      digestFailures = Math.max(digestFailures, payload.digestFailures);
      if (payload.didBind) {
        boundKeys.add(req.hostKey);
      }
      if (payload.actualAudit !== null) {
        lastDispatchAudit = payload.actualAudit;
        lastDispatchSample = {
          hostKey: req.hostKey,
          service: req.service,
          status: payload.status,
          isDsh: graph.isDsh,
          businessHandlerInvoked: payload.businessHandlerInvoked,
          modules: { ...graph.modules },
          audit: payload.actualAudit,
        };
        latestProcessDispatchSample = cloneDispatchSample(lastDispatchSample);
      }

      return {
        status: payload.status,
        body: payload.body,
        loaderGets: payload.loaderGets,
        loaderBinds: payload.loaderBinds,
        codeFetches: payload.codeFetches,
        businessDispatches: payload.businessDispatches,
        unregisteredRejects: payload.unregisteredRejects,
        contractViolations: payload.contractViolations,
        digestFailures: payload.digestFailures,
        businessHandlerInvoked: payload.businessHandlerInvoked,
        actualAudit: payload.actualAudit,
      };
    },

    stats(): LoaderGatewayStats {
      return {
        loaderGets,
        loaderBinds,
        codeFetches,
        boundKeys: [...boundKeys],
        businessDispatches,
        unregisteredRejects,
        contractViolations,
        digestFailures,
        lastDispatchAudit: lastDispatchAudit
          ? {
              ...lastDispatchAudit,
              modules: lastDispatchAudit.modules.map((m) => ({ ...m })),
            }
          : null,
      };
    },

    lastDispatchModuleSample(): LastDispatchModuleSample | null {
      return cloneDispatchSample(lastDispatchSample);
    },

    async dispose(): Promise<void> {
      disposed = true;
      disposePromise ??= mf.dispose();
      await disposePromise;
    },
  };
}
