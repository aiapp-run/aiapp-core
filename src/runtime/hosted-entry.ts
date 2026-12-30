// Hosted-entry face: one request entry that resolves an origin against a
// release catalog read face, pins served bytes to the composition lock's
// artifact digests, and answers the static public surface (index-html,
// digest-addressed JS assets). Pure Web APIs — no node builtins — so the same
// judgment runs behind the Node adapter (scripts/hosted-serve.ts over
// src/runtime/catalog.js) and behind a future D1/R2 Worker adapter.
//
// Fail-closed posture (mirrors src/runtime/server.ts and src/runtime/catalog.ts):
// - Unknown origin / revoked entry / missing index-html role -> bare 404 with an
//   empty body. The public face deliberately collapses "never existed" and
//   "revoked" into 404 (existence minimization); the internal dev runtime's 410
//   distinction stays an internal-face concern.
// - Catalog read failures (the face throws HostedCatalogUnavailableError) and
//   structurally inconsistent face data (releaseId or artifact digest that does
//   not match the sha256 contract) answer 503.
// - Every artifact byte is re-hashed with Web Crypto before leaving the face; a
//   mismatch with the lock digest answers 503 and never the stored bytes.
// - Only GET/HEAD are accepted (405 otherwise); HEAD mirrors headers with a null
//   body and an explicit content-length.
// - HTML responses carry the same frame-embedding semantics as the dev runtime:
//   the optional `framePolicy` (absent = deny) relaxes a LISTED path to
//   `frame-ancestors <origins>` and drops `x-frame-options`; everything else
//   keeps the baseline deny posture with the fallback CSP.
import type { ServiceBillingPolicy } from '../contracts/billing.js';
import type { DshKernelPin, ServiceSideEffect } from '../contracts/types.js';
import { htmlDeclaresNoIndex, resolveRelativeCanonicalLink } from './canonical-html.js';
import { FRAME_EMBEDDING_DENY_POLICY, frameAncestorsCsp, type FrameEmbeddingPolicy } from './frame-policy.js';
import { BASELINE_SECURITY_HEADERS, FALLBACK_HTML_CONTENT_SECURITY_POLICY } from './security-headers.js';

export class HostedCatalogUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HostedCatalogUnavailableError';
  }
}

export interface HostedArtifactRef {
  readonly role: string;
  readonly digest: string;
  readonly mediaType: string | null;
}

export interface HostedServiceRef {
  readonly alias: string;
  readonly providerAppId: string;
  readonly exportName: string;
  readonly interfaceVersion: number;
  readonly scopes?: readonly string[];
  readonly sideEffect?: ServiceSideEffect;
  readonly billingPolicy?: ServiceBillingPolicy;
}

export interface HostedManagedServiceQuery {
  readonly providerAppId: string;
  readonly environment: string;
  readonly exportName: string;
  readonly interfaceVersion: number;
}

export type HostedManagedServiceResolution =
  | {
      readonly status: 'ok';
      readonly providerAppId: string;
      readonly environment: string;
      readonly releaseId: string;
      readonly exportName: string;
      readonly interfaceVersion: number;
      readonly hostModuleDigest: string;
      readonly devOnly: boolean;
      readonly dshKernel?: DshKernelPin;
    }
  | { readonly status: 'not-found' }
  | { readonly status: 'revoked' };

export type HostedEntryResolution =
  | {
      status: 'ok';
      appId: string;
      environment: string;
      releaseId: string;
      canonicalOrigin: string | null;
      publicOrigins: readonly string[];
      hostDepsRevoked: boolean;
      artifacts: readonly HostedArtifactRef[];
      serviceRefs?: readonly HostedServiceRef[];
      devOnly?: boolean;
      dshKernel?: DshKernelPin;
    }
  | { status: 'not-found' }
  | { status: 'revoked' };

export interface HostedCatalogFace {
  resolveEntry(origin: string): HostedEntryResolution | Promise<HostedEntryResolution>;
  resolveManagedService?(
    query: HostedManagedServiceQuery,
  ): HostedManagedServiceResolution | Promise<HostedManagedServiceResolution>;
}

export interface HostedArtifactFace {
  loadArtifact(digest: string): Promise<Uint8Array | null>;
}

export interface HostedResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
}

export interface HostedRequestInput {
  readonly method: string;
  readonly url: string;
  readonly catalog: HostedCatalogFace;
  readonly artifacts: HostedArtifactFace;
  /**
   * Frame-embedding policy for HTML responses. Absent = deny (the same
   * fallback posture as the dev runtime): `x-frame-options: DENY` stays and
   * HTML answers carry the fallback CSP. An allowlist policy relaxes exactly
   * the LISTED paths (per `frameAncestorsCsp`): `frame-ancestors <origins>`
   * replaces the fallback CSP and `x-frame-options` is dropped.
   */
  readonly framePolicy?: FrameEmbeddingPolicy;
}

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ASSET_PATH_RE = /^\/assets\/([0-9a-f]+)\.js$/;

function textBody(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...BASELINE_SECURITY_HEADERS, 'cache-control': 'no-store', ...extra };
}

function emptyResponse(status: number): HostedResponse {
  return { status, headers: baseHeaders({ 'content-length': '0' }), body: null };
}

function textResponse(status: number, text: string): HostedResponse {
  const body = textBody(text);
  return {
    status,
    headers: baseHeaders({ 'content-type': 'text/plain; charset=utf-8', 'content-length': String(body.byteLength) }),
    body,
  };
}

function jsonErrorResponse(status: number, payload: Record<string, string>, allow?: string): HostedResponse {
  const body = textBody(JSON.stringify(payload));
  return {
    status,
    headers: baseHeaders({
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      ...(allow === undefined ? {} : { allow }),
    }),
    body,
  };
}

function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch === "'" ? '&apos;' : '&quot;');
}

function buildHostedRobotsTxt(target: string | null): string {
  const sitemapLine = target === null ? '' : `Sitemap: ${target.replace(/\/+$/, '')}/sitemap.xml\n`;
  return `User-agent: *\nAllow: /\n${sitemapLine}`;
}

function buildHostedSitemapXml(target: string | null): string {
  const urlEntry =
    target === null ? '' : `  <url>\n    <loc>${escapeXml(`${target.replace(/\/+$/, '')}/`)}</loc>\n  </url>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlEntry}</urlset>\n`;
}

function canonicalLinkHeader(canonicalOrigin: string | null, pathname: string): string | null {
  if (canonicalOrigin === null || canonicalOrigin.trim() === '') return null;
  if (!pathname.startsWith('/') || /[<> \t\r\n]/.test(pathname)) return null;
  const value = `<${canonicalOrigin.replace(/\/+$/, '')}${pathname}>; rel="canonical"`;
  return /^[\x20-\x7E]+$/.test(value) ? value : null;
}

/**
 * Derive the exact origin string the catalog face resolves with. Mirrors the
 * canonical bare-http(s) origin gate of `resolveActiveEntry`: http/https only,
 * no userinfo, canonical form. Anything else is simply an origin no entry can
 * ever be registered under, so it answers 404 — it is not an error condition.
 */
export function canonicalRequestOrigin(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  const origin = url.origin;
  if (typeof origin !== 'string' || origin.length === 0) return null;
  try {
    const reparsed = new URL(origin);
    return reparsed.origin === origin ? origin : null;
  } catch {
    return null;
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

async function loadPinnedArtifact(
  artifacts: HostedArtifactFace,
  digest: string,
): Promise<Uint8Array> {
  if (!SHA256_DIGEST_RE.test(digest)) {
    throw new HostedCatalogUnavailableError(`catalog inconsistent: artifact digest ${JSON.stringify(digest.slice(0, 16))} violates the digest contract`);
  }
  const bytes = await artifacts.loadArtifact(digest);
  if (bytes === null) {
    throw new HostedCatalogUnavailableError(`artifact store unavailable: ${digest.slice(0, 16)}… unreadable`);
  }
  const computed = await sha256Hex(bytes);
  if (computed !== digest.slice('sha256:'.length)) {
    throw new HostedCatalogUnavailableError(`artifact integrity failure: stored bytes do not hash to ${digest.slice(0, 16)}…`);
  }
  return bytes;
}

function findArtifactForPath(
  artifacts: readonly HostedArtifactRef[],
  pathname: string,
): HostedArtifactRef | null {
  if (pathname === '/') {
    return artifacts.find((artifact) => artifact.role === 'index-html') ?? null;
  }
  const assetMatch = ASSET_PATH_RE.exec(pathname);
  if (assetMatch === null) return null;
  const hex = assetMatch[1];
  if (hex === undefined || hex.length === 0) return null;
  return (
    artifacts.find(
      (artifact) =>
        artifact.mediaType === 'text/javascript' &&
        (artifact.role === 'client-script' || artifact.role.startsWith('view-module:')) &&
        artifact.digest === `sha256:${hex}`,
    ) ?? null
  );
}

export async function handleHostedRequest(input: HostedRequestInput): Promise<HostedResponse> {
  let origin: string | null;
  let pathname: string;
  try {
    origin = canonicalRequestOrigin(input.url);
    pathname = origin === null ? '/' : new URL(input.url).pathname;
  } catch {
    origin = null;
    pathname = '/';
  }
  if (origin === null) {
    return emptyResponse(404);
  }

  let resolution: HostedEntryResolution;
  try {
    resolution = await input.catalog.resolveEntry(origin);
  } catch (err) {
    if (err instanceof HostedCatalogUnavailableError) {
      return textResponse(503, 'aiapp-core: catalog unavailable\n');
    }
    throw err;
  }
  if (resolution.status !== 'ok') {
    return emptyResponse(404);
  }
  if (!SHA256_DIGEST_RE.test(resolution.releaseId)) {
    return textResponse(503, 'aiapp-core: catalog unavailable\n');
  }

  const method = input.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return jsonErrorResponse(405, { error: 'method-not-allowed', message: 'GET, HEAD required' }, 'GET, HEAD');
  }

  if (pathname === '/robots.txt' || pathname === '/sitemap.xml') {
    const indexArtifact = findArtifactForPath(resolution.artifacts, '/');
    let indexable = false;
    if (indexArtifact !== null) {
      let indexBytes: Uint8Array;
      try {
        indexBytes = await loadPinnedArtifact(input.artifacts, indexArtifact.digest);
      } catch (err) {
        if (err instanceof HostedCatalogUnavailableError) {
          return textResponse(503, 'aiapp-core: artifact integrity failure\n');
        }
        throw err;
      }
      indexable = !htmlDeclaresNoIndex(indexBytes);
    }
    const seoTarget = indexable ? (resolution.canonicalOrigin ?? origin) : null;
    const isRobots = pathname === '/robots.txt';
    const doc = isRobots ? buildHostedRobotsTxt(seoTarget) : buildHostedSitemapXml(seoTarget);
    const encoded = new TextEncoder().encode(doc);
    return {
      status: 200,
      headers: baseHeaders({
        'content-type': isRobots ? 'text/plain; charset=utf-8' : 'application/xml; charset=utf-8',
        'content-length': String(encoded.byteLength),
        'x-aiapp-release': resolution.releaseId,
      }),
      body: method === 'HEAD' ? null : encoded,
    };
  }

  const artifact = findArtifactForPath(resolution.artifacts, pathname);
  if (artifact === null) {
    return emptyResponse(404);
  }

  let bytes: Uint8Array;
  try {
    bytes = await loadPinnedArtifact(input.artifacts, artifact.digest);
  } catch (err) {
    if (err instanceof HostedCatalogUnavailableError) {
      return textResponse(503, 'aiapp-core: artifact integrity failure\n');
    }
    throw err;
  }

  const responseBytes =
    artifact.mediaType === 'text/html'
      ? resolveRelativeCanonicalLink(bytes, resolution.canonicalOrigin ?? origin)
      : bytes;
  const responseDigest =
    responseBytes === bytes ? artifact.digest : `sha256:${await sha256Hex(responseBytes)}`;

  const headers = baseHeaders({
    'content-type': artifact.mediaType === 'text/html' ? 'text/html; charset=utf-8' : `${artifact.mediaType ?? 'application/octet-stream'}; charset=utf-8`,
    'content-length': String(responseBytes.byteLength),
    etag: `"${resolution.releaseId}:${responseDigest}"`,
    'x-aiapp-release': resolution.releaseId,
  });
  if (artifact.mediaType === 'text/javascript') {
    headers['cache-control'] = 'public, max-age=31536000, immutable';
  }
  if (artifact.mediaType === 'text/html') {
    const frameCsp = frameAncestorsCsp(input.framePolicy ?? FRAME_EMBEDDING_DENY_POLICY, pathname);
    if (frameCsp === null) {
      headers['content-security-policy'] = FALLBACK_HTML_CONTENT_SECURITY_POLICY;
    } else {
      delete headers['x-frame-options'];
      headers['content-security-policy'] = frameCsp;
    }
  }
  const link = canonicalLinkHeader(resolution.canonicalOrigin, pathname);
  if (link !== null) {
    headers['link'] = link;
  }
  return { status: 200, headers, body: method === 'HEAD' ? null : responseBytes };
}
