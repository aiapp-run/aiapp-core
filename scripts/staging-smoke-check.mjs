#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadAuditTopology } from './audit-6repo-staging.mjs';
import { discardResponseBody, parseDecimalInt, parseSafeJson, readBoundedResponseText } from './safe-json.mjs';

const MAX_SMOKE_BODY_BYTES = 1024 * 1024;

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const STAGING_CONFIG_DIST = path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js');

const stagingConfigModule = existsSync(STAGING_CONFIG_DIST)
  ? await import(pathToFileURL(STAGING_CONFIG_DIST).href)
  : null;

function requireStagingConfig() {
  if (stagingConfigModule === null) {
    throw new Error(
      `Missing built module ${STAGING_CONFIG_DIST}. Run "pnpm run build" before executing scripts/staging-smoke-check.mjs.`,
    );
  }
  return stagingConfigModule;
}

const HEALTH_ENDPOINTS = ['/health', '/healthz', '/_aiapp/health'];
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CONCURRENCY = 4;
const DISCOVERY_WELL_KNOWN_PATH = '/.well-known/oauth-authorization-server';

const SECURITY_HEADER_CHECKS = [
  {
    name: 'x-content-type-options',
    expected: 'nosniff',
    matches: (value) => value.trim().toLowerCase() === 'nosniff',
  },
  {
    name: 'x-frame-options',
    expected: 'DENY',
    matches: (value) => value.trim().toLowerCase() === 'deny',
  },
  {
    name: 'referrer-policy',
    expected: 'no-referrer',
    matches: (value) => value.trim().toLowerCase() === 'no-referrer',
  },
  {
    name: 'content-security-policy',
    expected: "frame-ancestors 'none'",
    matches: (value) => value.replace(/\s+/g, ' ').toLowerCase().includes("frame-ancestors 'none'"),
  },
];

function headerGet(headers, name) {
  if (headers === null || headers === undefined) {
    return null;
  }
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value !== undefined) {
      return value;
    }
  }
  return null;
}

export function evaluateSecurityHeaders(headers) {
  const checks = SECURITY_HEADER_CHECKS.map((spec) => {
    const actual = headerGet(headers, spec.name);
    return {
      name: spec.name,
      expected: spec.expected,
      actual,
      ok: actual !== null && spec.matches(actual),
    };
  });
  return {
    ok: checks.every((check) => check.ok),
    checks,
    failures: checks.filter((check) => !check.ok).map((check) => check.name),
  };
}

function topologyDomains(topology) {
  const domains = [];
  for (const repo of Object.values(topology.repos)) {
    domains.push(...repo.domains);
  }
  return domains;
}

export function parseOriginMap(raw, topology) {
  const trimmed = String(raw).trim();
  let parsed;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    parsed = parseSafeJson(trimmed);
  } else {
    parsed = parseSafeJson(readFileSync(path.resolve(trimmed), 'utf8'));
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('--origin-map must be a JSON object mapping staging domains to http(s) origins');
  }
  const known = new Set(topologyDomains(topology));
  const originByDomain = new Map();
  for (const [domain, origin] of Object.entries(parsed)) {
    if (!known.has(domain)) {
      throw new Error(
        `--origin-map: unknown domain ${JSON.stringify(domain)} (topology domains: ${[...known].join(', ')})`,
      );
    }
    const originText = String(origin).trim();
    let url;
    try {
      url = new URL(originText);
    } catch {
      throw new Error(`--origin-map[${domain}]: not a valid URL: ${JSON.stringify(originText)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`--origin-map[${domain}]: origin must use http or https, got ${url.protocol}`);
    }
    if (url.origin !== originText) {
      throw new Error(
        `--origin-map[${domain}]: expected a bare origin without path or trailing slash, got ${JSON.stringify(originText)}`,
      );
    }
    originByDomain.set(domain, originText);
  }
  return originByDomain;
}

export function mapOriginToOrigin(originString, originByDomain) {
  let url;
  try {
    url = new URL(originString);
  } catch {
    return originString;
  }
  const mapped = originByDomain.get(url.hostname);
  if (mapped !== undefined) {
    return mapped;
  }
  return `${url.protocol}//${url.host}`;
}

export function mapUrlToOrigin(urlString, originByDomain) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return urlString;
  }
  const mapped = originByDomain.get(url.hostname);
  if (mapped === undefined) {
    return urlString;
  }
  return new URL(`${url.pathname}${url.search}`, mapped).href;
}

export function deriveDiscoveryTarget(topology) {
  const expectedIssuer = topology.ssoIssuerUrl;
  const auth = topology.repos.auth;
  if (auth.oauth.kind === 'issuer') {
    return { url: auth.oauth.discoveryUrl, expectedIssuer };
  }
  const issuerPath = new URL(expectedIssuer).pathname;
  return {
    url: new URL(`${DISCOVERY_WELL_KNOWN_PATH}${issuerPath}`, topology.ssoIssuerOrigin).href,
    expectedIssuer,
  };
}

async function probeRequest(urlString, { method, timeoutMs, headers }) {
  try {
    const response = await fetch(urlString, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: response.ok, status: response.status, headers: response.headers, response, error: null };
  } catch (err) {
    return { ok: false, status: null, headers: null, response: null, error: describeFetchError(err, timeoutMs) };
  }
}

function describeFetchError(err, timeoutMs) {
  const name = err?.name ?? '';
  const message = err instanceof Error ? err.message : String(err);
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `request timed out after ${String(timeoutMs)}ms`;
  }
  const code = err?.cause?.code ?? err?.code;
  return code === undefined ? message : `${message} (${String(code)})`;
}

async function probeWorkerHealth(origin, timeoutMs) {
  const attempts = [];
  for (const endpoint of HEALTH_ENDPOINTS) {
    const probe = await probeRequest(`${origin}${endpoint}`, { method: 'HEAD', timeoutMs });
    if (probe.response !== null) {
      await discardResponseBody(probe.response);
    }
    attempts.push({ path: endpoint, ok: probe.ok, httpStatus: probe.status, error: probe.error });
    if (probe.ok) {
      return { ok: true, endpoint, httpStatus: probe.status, attempts };
    }
  }
  return { ok: false, endpoint: null, httpStatus: attempts.at(-1)?.httpStatus ?? null, attempts };
}

async function verifyEntryEtag(origin, entryHeaders, timeoutMs) {
  const etagHeader = headerGet(entryHeaders, 'etag');
  const etag = etagHeader === null ? '' : String(etagHeader).trim();
  if (etag.length === 0) {
    return {
      ok: false,
      etag: null,
      revalidationStatus: null,
      error: 'entry response is missing an ETag header',
    };
  }
  const revalidation = await probeRequest(`${origin}/`, {
    method: 'GET',
    timeoutMs,
    headers: { 'if-none-match': etag },
  });
  if (revalidation.error !== null) {
    return {
      ok: false,
      etag,
      revalidationStatus: null,
      error: `etag revalidation request failed: ${revalidation.error}`,
    };
  }
  await discardResponseBody(revalidation.response);
  if (revalidation.status !== 304) {
    return {
      ok: false,
      etag,
      revalidationStatus: revalidation.status,
      error: `expected 304 Not Modified for If-None-Match ${etag}, got status ${String(revalidation.status)}`,
    };
  }
  return { ok: true, etag, revalidationStatus: revalidation.status, error: null };
}

async function probeWorkerEntry(origin, timeoutMs, { verifyEtag = false } = {}) {
  const probe = await probeRequest(`${origin}/`, { method: 'GET', timeoutMs });
  if (probe.error !== null) {
    return {
      ok: false,
      reason: 'entry-unreachable',
      httpStatus: null,
      error: probe.error,
      failures: [],
      checks: [],
    };
  }
  await discardResponseBody(probe.response);
  if (!probe.ok) {
    return {
      ok: false,
      reason: 'entry-status',
      httpStatus: probe.status,
      error: null,
      failures: [],
      checks: [],
    };
  }
  const evaluation = evaluateSecurityHeaders(probe.headers);
  let etag = null;
  if (verifyEtag) {
    etag = await verifyEntryEtag(origin, probe.headers, timeoutMs);
  }
  const ok = evaluation.ok && (etag === null || etag.ok);
  return {
    ok,
    reason: !evaluation.ok ? 'entry-headers' : ok ? null : 'entry-etag',
    httpStatus: probe.status,
    error: !evaluation.ok || ok ? null : etag.error,
    failures: evaluation.failures,
    checks: evaluation.checks,
    ...(verifyEtag ? { etag } : {}),
  };
}

async function probeDiscovery(target, originByDomain, timeoutMs) {
  const url = mapUrlToOrigin(target.url, originByDomain);
  const probe = await probeRequest(url, { method: 'GET', timeoutMs });
  if (probe.error !== null) {
    return {
      ok: false,
      url,
      reason: 'discovery-unreachable',
      httpStatus: null,
      issuer: null,
      expectedIssuer: target.expectedIssuer,
      error: probe.error,
    };
  }
  const bodyText = await readBoundedResponseText(probe.response, MAX_SMOKE_BODY_BYTES).catch(() => null);
  if (!probe.ok) {
    return {
      ok: false,
      url,
      reason: 'discovery-status',
      httpStatus: probe.status,
      issuer: null,
      expectedIssuer: target.expectedIssuer,
      error: null,
    };
  }
  let issuer = null;
  try {
    const parsed = parseSafeJson(bodyText ?? '');
    issuer = typeof parsed.issuer === 'string' ? parsed.issuer : null;
  } catch {
    return {
      ok: false,
      url,
      reason: 'discovery-json',
      httpStatus: probe.status,
      issuer: null,
      expectedIssuer: target.expectedIssuer,
      error: 'response body is not valid JSON',
    };
  }
  if (issuer !== target.expectedIssuer) {
    return {
      ok: false,
      url,
      reason: 'issuer-drift',
      httpStatus: probe.status,
      issuer,
      expectedIssuer: target.expectedIssuer,
      error: null,
    };
  }
  return {
    ok: true,
    url,
    reason: null,
    httpStatus: probe.status,
    issuer,
    expectedIssuer: target.expectedIssuer,
    error: null,
  };
}

async function probeWorkerTarget(repoId, repo, worker, originByDomain, timeoutMs, verifyEtag) {
  const probedOrigin = mapOriginToOrigin(worker.origin, originByDomain);
  const healthStartedAt = Date.now();
  const health = await probeWorkerHealth(probedOrigin, timeoutMs);
  health.latencyMs = Date.now() - healthStartedAt;
  const entryStartedAt = Date.now();
  const entry = await probeWorkerEntry(probedOrigin, timeoutMs, { verifyEtag });
  entry.latencyMs = Date.now() - entryStartedAt;
  return {
    repoId,
    repoName: repo.repoName,
    workerName: worker.name,
    role: worker.role,
    domain: worker.domain,
    topologyOrigin: worker.origin,
    probedOrigin,
    health,
    entry,
    latencyMs: health.latencyMs + entry.latencyMs,
  };
}

export async function runSmokeProbes({
  topology,
  topologySource,
  topologyPath,
  originByDomain = new Map(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  verifyEtag = false,
}) {
  const { STAGING_REPO_IDS } = requireStagingConfig();
  const startedAt = Date.now();
  const discoveryTarget = deriveDiscoveryTarget(topology);
  const workerTargets = [];
  for (const repoId of STAGING_REPO_IDS) {
    const repo = topology.repos[repoId];
    for (const worker of repo.workers) {
      workerTargets.push({ repoId, repo, worker });
    }
  }
  const totalTasks = workerTargets.length + 1;
  const taskLimit = Math.max(1, Math.min(concurrency, totalTasks));
  const results = new Array(totalTasks);
  let nextTaskIndex = 0;
  const runNextTask = async () => {
    while (nextTaskIndex < totalTasks) {
      const taskIndex = nextTaskIndex;
      nextTaskIndex += 1;
      if (taskIndex < workerTargets.length) {
        const target = workerTargets[taskIndex];
        results[taskIndex] = {
          kind: 'worker',
          value: await probeWorkerTarget(
            target.repoId,
            target.repo,
            target.worker,
            originByDomain,
            timeoutMs,
            verifyEtag,
          ),
        };
      } else {
        const discoveryStartedAt = Date.now();
        const discovery = await probeDiscovery(discoveryTarget, originByDomain, timeoutMs);
        discovery.latencyMs = Date.now() - discoveryStartedAt;
        results[taskIndex] = { kind: 'discovery', value: discovery };
      }
    }
  };
  await Promise.all(Array.from({ length: taskLimit }, () => runNextTask()));

  const workers = [];
  let discovery = null;
  for (const result of results) {
    if (result.kind === 'worker') {
      workers.push(result.value);
    } else {
      discovery = result.value;
    }
  }
  const workersFailed = workers.filter((worker) => !worker.health.ok || !worker.entry.ok).length;
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: workersFailed === 0 && discovery.ok,
    topologySource,
    topologyPath,
    topologyDigest: topology.topologyDigest,
    timeoutMs,
    concurrency,
    originMap: Object.fromEntries(originByDomain),
    workers,
    discovery,
    summary: {
      workersTotal: workers.length,
      workersPassed: workers.length - workersFailed,
      workersFailed,
      discoveryOk: discovery.ok,
      totalDurationMs: Date.now() - startedAt,
      maxWorkerLatencyMs: workers.reduce((max, worker) => Math.max(max, worker.latencyMs), 0),
    },
  };
}

export function parseSmokeCliArgs(argv) {
  const opts = {
    json: false,
    topologyPath: null,
    useDefaultTopology: false,
    originMapRaw: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    concurrency: DEFAULT_CONCURRENCY,
    verifyEtag: false,
    help: false,
  };
  const readValue = (arg, index, label) => {
    const value = argv[index + 1];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`${label} requires a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--use-default-topology') {
      opts.useDefaultTopology = true;
    } else if (arg === '--verify-etag') {
      opts.verifyEtag = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--topology') {
      opts.topologyPath = readValue(arg, i, '--topology');
      i += 1;
    } else if (arg === '--origin-map') {
      opts.originMapRaw = readValue(arg, i, '--origin-map');
      i += 1;
    } else if (arg === '--timeout-ms') {
      const value = readValue(arg, i, '--timeout-ms');
      const parsed = parseDecimalInt(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`--timeout-ms requires a positive integer, got ${JSON.stringify(value)}`);
      }
      opts.timeoutMs = parsed;
      i += 1;
    } else if (arg === '--concurrency') {
      const value = readValue(arg, i, '--concurrency');
      const parsed = parseDecimalInt(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`--concurrency requires a positive integer, got ${JSON.stringify(value)}`);
      }
      opts.concurrency = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

const USAGE_TEXT = [
  'Usage: node scripts/staging-smoke-check.mjs [options]',
  '  --json                    Emit the structured smoke report as JSON to stdout',
  '  --topology <path>         Explicit staging-topology.json path (fail-closed on digest/schema error)',
  '  --use-default-topology    Use the built-in DEFAULT_STAGING_TOPOLOGY without reading the sync file',
  '  --origin-map <json|file>  Map topology domains to probe origins, as inline JSON or a JSON file path',
  '  --verify-etag             Re-GET each HTML entry with If-None-Match and require 304 Not Modified',
  '  --timeout-ms <n>          Per-request timeout in milliseconds (default: 10000)',
  '  --concurrency <n>         Max workers probed in parallel (default: 4)',
  '  --help, -h                Show this help text',
  '',
  'Probes every staging worker health endpoint (HEAD /health, /healthz, /_aiapp/health),',
  'the HTML entry security headers, and the Domon OAuth discovery issuer. Read-only:',
  'only HEAD and GET requests are sent. Exit code 0 means every probe passed.',
  '',
].join('\n');

function describeWorkerVerdict(worker) {
  const parts = [];
  if (worker.health.ok) {
    parts.push(`health=ok(${worker.health.endpoint} ${String(worker.health.httpStatus)})`);
  } else {
    const detail =
      worker.health.attempts.at(-1)?.error ??
      `last status ${String(worker.health.attempts.at(-1)?.httpStatus ?? 'n/a')}`;
    parts.push(`health=FAIL(${detail})`);
  }
  if (worker.entry.ok) {
    parts.push(`entry=ok(${String(worker.entry.httpStatus)})`);
  } else if (worker.entry.reason === 'entry-status') {
    parts.push(`entry=FAIL(status ${String(worker.entry.httpStatus)})`);
  } else if (worker.entry.reason === 'entry-unreachable') {
    parts.push(`entry=FAIL(${worker.entry.error})`);
  } else if (worker.entry.reason === 'entry-etag') {
    parts.push(`entry=FAIL(etag: ${worker.entry.error ?? 'etag validation failed'})`);
  } else {
    parts.push(`entry=FAIL(headers: ${worker.entry.failures.join(', ')})`);
  }
  return parts.join(' ');
}

function formatTextReport(report) {
  const lines = [
    `staging smoke check (workers=${String(report.summary.workersTotal)}, source=${report.topologySource}, timeoutMs=${String(report.timeoutMs)}, concurrency=${String(report.concurrency)}, durationMs=${String(report.summary.totalDurationMs)})`,
    `topologyDigest=${report.topologyDigest}`,
  ];
  for (const worker of report.workers) {
    lines.push(`  ${worker.workerName} [${worker.repoId}] ${worker.probedOrigin}: ${describeWorkerVerdict(worker)}`);
  }
  const discovery = report.discovery;
  lines.push(
    discovery.ok
      ? `  discovery ${discovery.url}: ok(issuer=${discovery.issuer})`
      : `  discovery ${discovery.url}: FAIL(${discovery.reason}${discovery.error === null ? '' : `: ${discovery.error}`})`,
  );
  lines.push(report.ok ? 'verdict: SMOKE-PASS' : 'verdict: SMOKE-FAIL');
  return `${lines.join('\n')}\n`;
}

export async function runSmokeCheckCli(argv, streamOptions = {}) {
  const stdout = streamOptions.stdout ?? process.stdout;
  const stderr = streamOptions.stderr ?? process.stderr;

  let cli;
  try {
    cli = parseSmokeCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`staging-smoke-check failed: ${message}\n`);
    return 1;
  }
  if (cli.help) {
    stdout.write(USAGE_TEXT);
    return 0;
  }

  try {
    const { artifact, topologySource, topologyPath } = loadAuditTopology({
      topologyPath: cli.topologyPath,
      useDefaultTopology: cli.useDefaultTopology,
    });
    const originByDomain = cli.originMapRaw === null ? new Map() : parseOriginMap(cli.originMapRaw, artifact);
    const report = await runSmokeProbes({
      topology: artifact,
      topologySource,
      topologyPath,
      originByDomain,
      timeoutMs: cli.timeoutMs,
      concurrency: cli.concurrency,
      verifyEtag: cli.verifyEtag,
    });
    stdout.write(cli.json ? `${JSON.stringify(report, null, 2)}\n` : formatTextReport(report));
    return report.ok ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`staging-smoke-check failed: ${message}\n`);
    return 1;
  }
}

const isDirectCli =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  try {
    requireStagingConfig();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  runSmokeCheckCli(process.argv.slice(2)).then((exitCode) => {
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  });
}
