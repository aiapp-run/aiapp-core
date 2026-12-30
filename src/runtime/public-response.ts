// Internal HTTP response helpers for GET/HEAD parity on public read routes.
//
// Invariants:
// - Public read routes (`/`, `/detail`, `lock.publicPages`, `/sitemap.xml`,
//   `/assets/<hex>.js`) accept strictly `GET` and `HEAD` (never generalized to
//   `POST` or internal/private routes such as `/_aiapp/*`, `/host/*`, `/service/*`).
// - `HEAD` emits the exact same status code, `content-type`, `content-length`,
//   `x-aiapp-release`, `link`, `server-timing`, and error headers (e.g.
//   `retry-after`) as `GET`, while ending with an empty body (`res.end()`),
//   matching Node.js `node:http` and RFC 9110 HEAD semantics.
// - Every response starts from the baseline security headers
//   (`x-content-type-options: nosniff`, `x-frame-options: DENY`,
//   `referrer-policy: no-referrer`), applied once per request before any send
//   helper runs; HTML responses additionally carry the fallback
//   `content-security-policy` unless the response already names one. The only
//   relaxation is `applyFrameEmbeddingHeaders` on a public HTML route the
//   frame-embedding policy allows: it drops `x-frame-options` and pins
//   `frame-ancestors <origins>` before any send helper runs.
// - Locked public bytes (`sendPublicBytes`) carry a deterministic strong ETag
//   over (release id, body). A `GET`/`HEAD` whose `If-None-Match` matches the
//   current ETag (weak comparison, list form, or `*`) is answered `304` with an
//   empty body that keeps the ETag, `x-aiapp-release`, `content-type`, extras,
//   baseline security headers, and the HTML fallback CSP.
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';

import { BASELINE_SECURITY_HEADERS, FALLBACK_HTML_CONTENT_SECURITY_POLICY } from './security-headers.js';

const SAFE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_HEADER_VALUE_RE = /[\r\n\x00]/;

export function setSafeExtraHeaders(res: ServerResponse, extra: Record<string, string>): void {
  for (const name of Object.getOwnPropertyNames(extra)) {
    if (FORBIDDEN_HEADER_NAMES.has(name) || !SAFE_HEADER_NAME_RE.test(name)) {
      throw new Error(`aiapp-core: unsafe response header name ${JSON.stringify(name)}`);
    }
    const value = extra[name];
    if (typeof value !== 'string' || UNSAFE_HEADER_VALUE_RE.test(value)) {
      throw new Error(`aiapp-core: unsafe response header value for ${JSON.stringify(name)}`);
    }
    res.setHeader(name, value);
  }
}

/** Pin the baseline security headers on a response before any body is sent. */
export function applyBaselineSecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

/**
 * Relax the framing headers for a public HTML route the frame-embedding
 * policy allows (`frameAncestorsCsp` returned a value): drop the baseline
 * `x-frame-options: DENY` and pin the policy's `frame-ancestors <origins>`
 * CSP before any send helper runs, so `sendPublicBytes` keeps it on both the
 * 200 and the 304 path. A null CSP is a no-op: the response keeps the exact
 * deny posture.
 */
export function applyFrameEmbeddingHeaders(res: ServerResponse, frameCsp: string | null): void {
  if (frameCsp === null) return;
  res.removeHeader('x-frame-options');
  res.setHeader('content-security-policy', frameCsp);
}

/** True strictly for HTTP `HEAD`. */
export function isHeadMethod(method: string): boolean {
  return method === 'HEAD';
}

/** True strictly for public read methods (`GET` or `HEAD`). */
export function isPublicReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** Build optional public HTML headers (`link`, `server-timing`) without empty entries. */
export function buildPublicHtmlHeaders(
  link: string | null,
  timing: string | null,
): Record<string, string> | undefined {
  if (link === null && timing === null) return undefined;
  const headers: Record<string, string> = {};
  if (link !== null) headers['link'] = link;
  if (timing !== null) headers['server-timing'] = timing;
  return headers;
}

/**
 * Deterministic strong ETag for a locked public representation: a SHA-256 over
 * the serving release id followed by the exact body bytes, quoted per RFC
 * 9110. Same release + same bytes always yields the same value; a release
 * switch rotates it even when the bytes are unchanged.
 */
function publicEtag(releaseId: string, body: Buffer): string {
  return `"${createHash('sha256').update(releaseId, 'utf8').update(body).digest('hex')}"`;
}

function splitEtagListTokens(header: string): string[] {
  const tokens: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      tokens.push(header.slice(start, i));
      start = i + 1;
    }
  }
  if (inQuotes) return [];
  tokens.push(header.slice(start));
  return tokens;
}

/**
 * RFC 9110 If-None-Match evaluation with weak comparison: the header may be a
 * standalone `*` or a comma-separated validator list (optionally `W/`).
 * Empty, absent, or mixed `*, <tag>` headers never match.
 */
export function ifNoneMatchSatisfies(header: string | null | undefined, etag: string): boolean {
  if (header === null || header === undefined || header.length === 0 || etag.length === 0) {
    return false;
  }
  for (const token of splitEtagListTokens(header)) {
    const candidate = token.trim();
    if (candidate.length === 0) continue;
    if (candidate === '*') return true;
    const opaque = candidate.startsWith('W/') ? candidate.slice(2) : candidate;
    if (opaque === etag) return true;
  }
  return false;
}

/**
 * RFC 9110 If-Match evaluation with strong comparison: weak (`W/`) validators
 * never match, even against themselves. Only standalone `*` or an exact strong
 * ETag match satisfies the precondition.
 */
export function ifMatchSatisfies(header: string | null | undefined, etag: string): boolean {
  if (header === null || header === undefined || header.length === 0 || etag.length === 0) {
    return false;
  }
  if (etag.startsWith('W/')) return false;
  if (header.trim() === '*') return true;
  for (const token of splitEtagListTokens(header)) {
    const candidate = token.trim();
    if (candidate.length === 0 || candidate === '*') continue;
    if (!candidate.startsWith('W/') && candidate === etag) return true;
  }
  return false;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MEDIA_TYPE_TOKEN_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/;
const Q_VALUE_RE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;

export type AcceptEvaluation = 'ok' | 'malformed' | 'not-acceptable';

/**
 * Validate an HTTP `Accept` header and check whether it permits `offeredMediaType`.
 * Absent `Accept` is equivalent to wildcard-all per RFC 9110.
 */
export function evaluateAcceptHeader(
  header: string | null | undefined,
  offeredMediaType: string,
): AcceptEvaluation {
  if (header === null || header === undefined) return 'ok';
  if (CONTROL_CHAR_RE.test(header) || header.trim().length === 0) return 'malformed';

  const baseOffered = (offeredMediaType.split(';', 1)[0] ?? '').trim().toLowerCase();
  const slashIdx = baseOffered.indexOf('/');
  const offeredType = slashIdx > 0 ? baseOffered.slice(0, slashIdx) : '';

  let exactQ: number | null = null;
  let typeQ: number | null = null;
  let wildQ: number | null = null;
  for (const rawItem of header.split(',')) {
    const item = rawItem.trim();
    if (item.length === 0) return 'malformed';
    const parts = item.split(';');
    const mediaRange = (parts[0] ?? '').trim().toLowerCase();
    if (!MEDIA_TYPE_TOKEN_RE.test(mediaRange)) return 'malformed';

    let q = 1;
    for (let i = 1; i < parts.length; i += 1) {
      const param = (parts[i] ?? '').trim();
      if (param.length === 0) return 'malformed';
      const eqIdx = param.indexOf('=');
      if (eqIdx <= 0) return 'malformed';
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      const val = param.slice(eqIdx + 1).trim();
      if (key === 'q') {
        if (!Q_VALUE_RE.test(val)) return 'malformed';
        q = Number(val);
      }
    }

    if (offeredType.length > 0) {
      if (mediaRange === baseOffered) {
        exactQ = exactQ === null ? q : Math.max(exactQ, q);
      } else if (mediaRange === `${offeredType}/*`) {
        typeQ = typeQ === null ? q : Math.max(typeQ, q);
      } else if (mediaRange === '*/*') {
        wildQ = wildQ === null ? q : Math.max(wildQ, q);
      }
    }
  }
  const effectiveQ = exactQ ?? typeQ ?? wildQ ?? 0;
  return effectiveQ > 0 ? 'ok' : 'not-acceptable';
}

export type ByteRangeParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'range'; readonly start: number; readonly end: number }
  | { readonly kind: 'unsatisfiable' };

/**
 * Parse a single `bytes=` Range header against `totalLength`.
 * Non-`bytes=` units and multi-range lists return `none` (serve full 200 per RFC 9110);
 * malformed `bytes=` syntax or out-of-bounds ranges return `unsatisfiable` (416).
 */
export function parseByteRange(
  header: string | null | undefined,
  totalLength: number,
): ByteRangeParseResult {
  if (header === null || header === undefined) return { kind: 'none' };
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return { kind: 'none' };
  const spec = trimmed.slice('bytes='.length).trim();
  if (spec.length === 0) return { kind: 'unsatisfiable' };
  if (spec.includes(',')) {
    const items = spec.split(',');
    for (const item of items) {
      const part = item.trim();
      const multiMatch = /^(\d*)-(\d*)$/.exec(part);
      if (multiMatch === null || ((multiMatch[1] ?? '').length === 0 && (multiMatch[2] ?? '').length === 0)) {
        return { kind: 'unsatisfiable' };
      }
    }
    return { kind: 'none' };
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (match === null) return { kind: 'unsatisfiable' };
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (rawStart.length === 0 && rawEnd.length === 0) return { kind: 'unsatisfiable' };

  if (rawStart.length === 0) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || totalLength === 0) {
      return { kind: 'unsatisfiable' };
    }
    return {
      kind: 'range',
      start: Math.max(0, totalLength - suffix),
      end: totalLength - 1,
    };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= totalLength) {
    return { kind: 'unsatisfiable' };
  }
  if (rawEnd.length === 0) {
    return { kind: 'range', start, end: totalLength - 1 };
  }
  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: 'unsatisfiable' };
  }
  return {
    kind: 'range',
    start,
    end: Math.min(parsedEnd, totalLength - 1),
  };
}

/** Send an empty response with `content-length: 0` (identical for GET and HEAD). */
export function sendEmpty(res: ServerResponse, code: number): void {
  res.statusCode = code;
  if (code >= 400 && res.getHeader('cache-control') === undefined) {
    res.setHeader('cache-control', 'no-store');
  }
  res.setHeader('content-length', '0');
  res.end();
}

/**
 * Send a plain-text response (e.g. 410 revoked, 503 catalog unavailable, 500 error).
 * Preserves the exact GET `content-length` and headers on `HEAD` while emitting no body.
 */
export function sendText(
  res: ServerResponse,
  code: number,
  body: string,
  extra?: Record<string, string>,
  headOnly = false,
): void {
  res.statusCode = code;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  if (code >= 400 && res.getHeader('cache-control') === undefined) {
    res.setHeader('cache-control', 'no-store');
  }
  if (extra !== undefined) {
    setSafeExtraHeaders(res, extra);
  }
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

/**
 * Send a locked static public artifact (HTML page or JS asset).
 * Preserves exact status, `content-type`, `content-length`, `x-aiapp-release`,
 * and any extra headers (`link`, `server-timing`) on `HEAD` with an empty body.
 * HTML responses fall back to `FALLBACK_HTML_CONTENT_SECURITY_POLICY` unless the
 * caller already supplied a `content-security-policy` header.
 *
 * The response carries the deterministic strong ETag over (releaseId, body).
 * When `code` is 200 and `ifNoneMatch` satisfies that ETag, the response is
 * `304 Not Modified` with an empty body that keeps the ETag, `x-aiapp-release`,
 * `content-type`, extras, and the HTML fallback CSP.
 */
export function sendPublicBytes(
  res: ServerResponse,
  code: number,
  body: Buffer,
  contentType: string,
  releaseId: string,
  extra?: Record<string, string>,
  headOnly = false,
  ifNoneMatch?: string | null,
  ifMatch?: string | null,
  rangeHeader?: string | null,
  ifRange?: string | null,
): void {
  const etag = publicEtag(releaseId, body);
  const isHtml = contentType.startsWith('text/html');
  const hasExtraCsp =
    extra !== undefined &&
    Object.getOwnPropertyNames(extra).some((k) => k.toLowerCase() === 'content-security-policy');
  const needsCspFallback =
    isHtml &&
    !hasExtraCsp &&
    res.getHeader('content-security-policy') === undefined;

  const applyCommon = (includeExtra: boolean): void => {
    res.setHeader('etag', etag);
    res.setHeader('content-type', contentType);
    res.setHeader('x-aiapp-release', releaseId);
    if (includeExtra && extra !== undefined) {
      setSafeExtraHeaders(res, extra);
    }
    if (needsCspFallback) {
      res.setHeader('content-security-policy', FALLBACK_HTML_CONTENT_SECURITY_POLICY);
    }
  };

  if (code === 200 && ifMatch !== null && ifMatch !== undefined && !ifMatchSatisfies(ifMatch, etag)) {
    res.statusCode = 412;
    res.setHeader('etag', etag);
    res.setHeader('x-aiapp-release', releaseId);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', '0');
    res.end();
    return;
  }

  if (code === 200 && ifNoneMatchSatisfies(ifNoneMatch, etag)) {
    res.statusCode = 304;
    applyCommon(true);
    res.end();
    return;
  }

  let payload = body;
  let statusCode = code;
  if (code === 200) {
    res.setHeader('accept-ranges', 'bytes');
    const ifRangeMatches =
      ifRange === null || ifRange === undefined || (!etag.startsWith('W/') && ifRange.trim() === etag);
    const rangeResult = ifRangeMatches ? parseByteRange(rangeHeader, body.byteLength) : { kind: 'none' as const };
    if (rangeResult.kind === 'unsatisfiable') {
      res.statusCode = 416;
      res.setHeader('content-range', `bytes */${body.byteLength}`);
      res.setHeader('x-aiapp-release', releaseId);
      res.setHeader('cache-control', 'no-store');
      res.setHeader('content-length', '0');
      res.end();
      return;
    }
    if (rangeResult.kind === 'range') {
      statusCode = 206;
      payload = body.subarray(rangeResult.start, rangeResult.end + 1);
      res.setHeader('content-range', `bytes ${rangeResult.start}-${rangeResult.end}/${body.byteLength}`);
    }
  }

  res.statusCode = statusCode;
  res.setHeader('content-length', String(payload.byteLength));
  applyCommon(true);
  if (headOnly) {
    res.end();
  } else {
    res.end(payload);
  }
}

/**
 * Send a dynamically generated XML document (e.g. `/sitemap.xml`).
 * Preserves exact status, `content-type`, `content-length`, and `x-aiapp-release`
 * on `HEAD` with an empty body.
 */
export function sendPublicXml(
  res: ServerResponse,
  code: number,
  body: string,
  releaseId: string,
  headOnly = false,
): void {
  res.statusCode = code;
  res.setHeader('content-type', 'application/xml; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.setHeader('x-aiapp-release', releaseId);
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

/**
 * Send a dynamically generated plain-text document (e.g. `/robots.txt`).
 * Preserves exact status, `content-type`, `content-length`, and `x-aiapp-release`
 * on `HEAD` with an empty body.
 */
export function sendPublicText(
  res: ServerResponse,
  code: number,
  body: string,
  releaseId: string,
  headOnly = false,
): void {
  res.statusCode = code;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.setHeader('x-aiapp-release', releaseId);
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

import { htmlDeclaresNoIndex, resolveRelativeCanonicalLink } from './canonical-html.js';
export { htmlDeclaresNoIndex, resolveRelativeCanonicalLink };

/** Node Buffer wrapper around `resolveRelativeCanonicalLink`. */
export function resolveRelativeCanonicalLinkBuffer(
  body: Buffer,
  canonicalBase: string | null,
): Buffer {
  const resolved = resolveRelativeCanonicalLink(body, canonicalBase);
  if (resolved === body) return body;
  return Buffer.from(resolved.buffer, resolved.byteOffset, resolved.byteLength);
}
