// Hosted-entry loopback server CLI: one port, Host-based entry resolution.
//
// Usage:
//   tsx scripts/hosted-serve.ts --db <catalog.sqlite> --work-dir <dir> --port <n>
//       [--frame-policy <policy.json>] [--scheme http|https]
//       [--tls-cert <cert.pem> --tls-key <key.pem>]
//
// Binds 127.0.0.1 only. The catalog read face wraps the runtime's read-only
// sqlite view (src/runtime/catalog.js); the artifact face reads the
// content-addressed workDir store. Digest pinning and all fail-closed
// judgments live in src/runtime/hosted-entry.js — this adapter only maps
// node:http onto that face, so a D1/R2 Worker adapter can reuse it verbatim.
// `--frame-policy` takes a JSON file parsed by the runtime's
// `parseFrameEmbeddingPolicy` (origin/path validation fail-closed): an invalid
// policy aborts startup before the server binds.
//
// Origin sourcing: the request URL is built from the `Host` header ONLY.
// `X-Forwarded-Host` / `Forwarded` and every other forwarding header are never
// read — routing is decided by what the client actually addressed, pinned by
// behavior tests.
import * as http from 'node:http';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

import { parseSafeJson } from './safe-json.mjs';
import { CatalogUnavailableError, resolveActiveEntry } from '../src/runtime/catalog.js';
import { parseFrameEmbeddingPolicy, type FrameEmbeddingPolicy } from '../src/runtime/frame-policy.js';
import {
  handleHostedRequest,
  HostedCatalogUnavailableError,
  type HostedArtifactFace,
  type HostedCatalogFace,
  type HostedResponse,
} from '../src/runtime/hosted-entry.js';

interface ParsedCliArgs {
  dbPath?: string;
  workDir?: string;
  port?: number;
  framePolicyPath?: string;
  scheme?: 'http' | 'https';
  tlsCertPath?: string;
  tlsKeyPath?: string;
}

const USAGE =
  'usage: tsx scripts/hosted-serve.ts --db <catalog.sqlite> --work-dir <dir> --port <n> [--frame-policy <policy.json>] [--scheme http|https] [--tls-cert <cert.pem> --tls-key <key.pem>]';

function failUsage(message: string): never {
  console.error(`hosted-serve: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--db requires a catalog sqlite path');
      parsed.dbPath = value.trim();
    } else if (arg === '--work-dir') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--work-dir requires a directory');
      parsed.workDir = value.trim();
    } else if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) failUsage('--port expects an integer in 1..65535');
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1 || n > 65535) failUsage('--port expects an integer in 1..65535');
      parsed.port = n;
    } else if (arg === '--frame-policy') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--frame-policy requires a policy JSON path');
      parsed.framePolicyPath = value.trim();
    } else if (arg === '--scheme') {
      const value = argv[++i];
      if (value !== 'http' && value !== 'https') failUsage('--scheme expects "http" or "https"');
      parsed.scheme = value;
    } else if (arg === '--tls-cert') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--tls-cert requires a certificate PEM path');
      parsed.tlsCertPath = value.trim();
    } else if (arg === '--tls-key') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--tls-key requires a private key PEM path');
      parsed.tlsKeyPath = value.trim();
    } else if (arg === '--help' || arg === '-h') {
      console.error(USAGE);
      process.exit(0);
    } else {
      failUsage(`unknown argument: ${String(arg)}`);
    }
  }
  if (parsed.dbPath === undefined) failUsage('--db is required');
  if (parsed.workDir === undefined) failUsage('--work-dir is required');
  if (parsed.port === undefined) failUsage('--port is required');
  return parsed;
}

/**
 * Resolve the `--frame-policy` startup option: absent = deny; a JSON file is
 * parsed safely and handed to the runtime's fail-closed validator. Any invalid
 * shape, origin, or path throws BEFORE the server binds (startup failure).
 */
export function resolveFramePolicy(policyFileText: string | undefined): FrameEmbeddingPolicy {
  if (policyFileText === undefined) return parseFrameEmbeddingPolicy(undefined);
  return parseFrameEmbeddingPolicy(parseSafeJson(policyFileText));
}

/**
 * Node sqlite catalog read face over resolveActiveEntry, mapped onto the
 * hosted face contract. Exported so the dual-face contract test
 * (tests/hosted-catalog-d1.test.ts) drives the exact production adapter.
 */
export function makeCatalogFace(dbPath: string): HostedCatalogFace {
  return {
    resolveEntry(origin: string) {
      let resolution;
      try {
        resolution = resolveActiveEntry(dbPath, origin);
      } catch (err) {
        if (err instanceof CatalogUnavailableError) {
          throw new HostedCatalogUnavailableError('catalog unavailable', { cause: err });
        }
        throw err;
      }
      if (resolution.status !== 'ok') return resolution;
      if (
        resolution.lock.kernelIdentity !== undefined &&
        resolution.lock.kernelIdentity.executionTarget.platform !== 'workerd'
      ) {
        throw new HostedCatalogUnavailableError('catalog unavailable', {
          cause: new CatalogUnavailableError(
            `catalog inconsistent: kernelIdentity executionTarget platform "${resolution.lock.kernelIdentity.executionTarget.platform}" is not workerd`,
          ),
        });
      }
      const dshKernel =
        resolution.lock.dshKernel ??
        (resolution.lock.kernelIdentity !== undefined
          ? {
              upstreamTag: resolution.lock.kernelIdentity.upstream.tag,
              version: resolution.lock.kernelIdentity.upstream.version,
              commit: resolution.lock.kernelIdentity.upstream.commit,
              pluginInterfaceVersion: resolution.lock.kernelIdentity.abi.pluginInterfaceVersion,
              runtimeArtifactSha256: resolution.lock.kernelIdentity.executionTarget.kernelArtifactSha256,
              ...(resolution.lock.kernelIdentity.sdk !== undefined
                ? { sdkSha256: resolution.lock.kernelIdentity.sdk.digest }
                : {}),
            }
          : undefined);
      if (
        dshKernel !== undefined &&
        dshKernel.sdkSha256 !== undefined &&
        dshKernel.sdkSha256 === dshKernel.runtimeArtifactSha256
      ) {
        throw new HostedCatalogUnavailableError('catalog unavailable', {
          cause: new CatalogUnavailableError(
            'catalog inconsistent: dshKernel.sdkSha256 must not equal runtimeArtifactSha256',
          ),
        });
      }
      return {
        status: 'ok',
        appId: resolution.appId,
        environment: resolution.environment,
        releaseId: resolution.releaseId,
        canonicalOrigin: resolution.canonicalOrigin,
        publicOrigins: resolution.publicOrigins,
        hostDepsRevoked: resolution.hostDepsRevoked,
        artifacts: resolution.lock.artifacts.map((a) => ({
          role: a.role,
          digest: a.digest,
          mediaType: a.mediaType,
        })),
        ...(dshKernel !== undefined ? { dshKernel } : {}),
      };
    },
  };
}

const ARTIFACT_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Disk-backed artifact face. Defense in depth: the digest is validated against
 * the exact hex contract BEFORE any path is built, so a caller that skipped the
 * runtime's digest gate can never turn a crafted digest into a store path
 * escape. Exported for the contract test.
 */
export function makeArtifactFace(workDir: string): HostedArtifactFace {
  return {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      const prefix = 'sha256:';
      if (!digest.startsWith(prefix)) return null;
      const hex = digest.slice(prefix.length);
      if (!ARTIFACT_HEX_RE.test(hex)) return null;
      const { readFile } = await import('node:fs/promises');
      const path = await import('node:path');
      try {
        return new Uint8Array(await readFile(path.join(workDir, 'artifacts', hex)));
      } catch {
        return null;
      }
    },
  };
}

function requestUrlFromHost(req: IncomingMessage, scheme: 'http' | 'https'): string {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return '';
  return `${scheme}://${hostHeader}${req.url ?? '/'}`;
}

async function writeResponse(res: ServerResponse, outcome: HostedResponse): Promise<void> {
  res.statusCode = outcome.status;
  for (const [name, value] of Object.entries(outcome.headers)) {
    res.setHeader(name, value);
  }
  if (outcome.body === null) {
    res.end();
    return;
  }
  res.end(Buffer.from(outcome.body));
}

/**
 * Injectable request handler factory: the node:http mapping over the hosted
 * entry face, exported so behavior tests drive the exact production handler.
 * `scheme` decides the origin scheme derived from the Host header: 'http'
 * (default, legacy loopback shape) or 'https' (production hosted origins,
 * `https://<slug>.<zone>`); the transport TLS mode is orthogonal (`--tls-cert`
 * / `--tls-key`), so a plain-HTTP test harness can drive https-origin routing.
 */
export function createHostedRequestHandler(deps: {
  catalog: HostedCatalogFace;
  artifacts: HostedArtifactFace;
  framePolicy?: FrameEmbeddingPolicy;
  scheme?: 'http' | 'https';
}): (req: IncomingMessage, res: ServerResponse) => void {
  const scheme = deps.scheme ?? 'http';
  return (req, res) => {
    const requestUrl = requestUrlFromHost(req, scheme);
    void handleHostedRequest({
      method: req.method ?? 'GET',
      url: requestUrl,
      catalog: deps.catalog,
      artifacts: deps.artifacts,
      ...(deps.framePolicy === undefined ? {} : { framePolicy: deps.framePolicy }),
    })
      .then(async (outcome) => {
        console.log(`${new Date().toISOString()} ${req.method} ${requestUrl === '' ? '(no host)' : requestUrl} -> ${outcome.status}`);
        await writeResponse(res, outcome);
      })
      .catch((err: unknown) => {
        console.error(`hosted-serve: unhandled request error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.setHeader('x-content-type-options', 'nosniff');
          res.setHeader('x-frame-options', 'DENY');
          res.setHeader('referrer-policy', 'no-referrer');
          res.setHeader('cache-control', 'no-store');
        }
        res.end('aiapp-core: internal error\n');
      });
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let framePolicyText: string | undefined;
  if (args.framePolicyPath !== undefined) {
    try {
      framePolicyText = readFileSync(args.framePolicyPath, 'utf8');
    } catch (err) {
      failUsage(`--frame-policy unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const framePolicy = resolveFramePolicy(framePolicyText);
  const catalog = makeCatalogFace(args.dbPath as string);
  const artifacts = makeArtifactFace(args.workDir as string);
  const port = args.port as number;
  const tlsConfigured = args.tlsCertPath !== undefined || args.tlsKeyPath !== undefined;
  if (tlsConfigured && (args.tlsCertPath === undefined || args.tlsKeyPath === undefined)) {
    failUsage('--tls-cert and --tls-key must be given together');
  }
  const scheme: 'http' | 'https' = tlsConfigured ? 'https' : (args.scheme ?? 'http');
  const handler = createHostedRequestHandler({
    catalog,
    artifacts,
    scheme,
    ...(framePolicy.kind === 'allowlist' ? { framePolicy } : {}),
  });

  const server = tlsConfigured
    ? await (async (): Promise<import('node:https').Server> => {
        const https = await import('node:https');
        return https.createServer(
          {
            cert: readFileSync(args.tlsCertPath as string),
            key: readFileSync(args.tlsKeyPath as string),
          },
          handler,
        );
      })()
    : http.createServer(handler);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  console.log(`hosted-serve: listening on ${scheme}://127.0.0.1:${port} (db=${args.dbPath}, workDir=${args.workDir}, framePolicy=${framePolicy.kind}, tls=${tlsConfigured})`);

  const shutdown = (): void => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void main().catch((err: unknown) => {
    console.error(`hosted-serve: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
