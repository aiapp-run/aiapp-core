/**
 * Validation helpers shared by the contract parsers (`parse.ts`, `kernel.ts`,
 * `plugin-manifest.ts`, `plugin-layers.ts`).
 *
 * Public surface: `MAX_PUBLIC_PAGES`, `PUBLIC_PAGE_ROLE_PREFIX`,
 * `PUBLIC_PAGE_RESERVED_PATHS`, `PUBLIC_PAGE_RESERVED_PREFIXES`, and
 * `isValidPublicPagePath` enter `index.ts` through the `parse.ts` re-export;
 * every other helper here stays internal. Each helper throws a ContractError
 * with a concrete field path and the offending value; no data is ever
 * silently repaired.
 */
import { ContractError } from './errors.js';
import {
  COMPOSABLE_TRUST_TIERS,
  EXECUTION_TARGETS,
  RENDER_MODES,
  SERVICE_SIDE_EFFECTS,
  type ComposableTrustTier,
  type Digest,
  type ExecutionTarget,
  type KernelIdentityValidationOptions,
  type RenderMode,
  type ServiceSideEffect,
} from './types.js';

export const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
export const VIEW_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const COMMIT_SHA1_PATTERN = /^[0-9a-f]{40}$/;
export const LOCAL_ORIGIN_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
export const SERVICE_ALIAS_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
const PUBLIC_PAGE_SEGMENT_PATTERN = /^[a-z0-9-]+$/;

/** Maximum number of canonical `allowedEgress` origins per manifest. */
export const MAX_ALLOWED_EGRESS = 32;

/** Maximum number of `requiredServices` aliases per manifest. */
export const MAX_REQUIRED_SERVICES = 64;

/** Maximum number of author-declared `publicPages` entries per app. */
export const MAX_PUBLIC_PAGES = 4;

/** Prefix of per-page static HTML artifact roles in `CompositionLock.artifacts`. */
export const PUBLIC_PAGE_ROLE_PREFIX = 'public-page:' as const;

/** Exact built-in routes forbidden from `publicPages`. */
export const PUBLIC_PAGE_RESERVED_PATHS = ['/', '/detail', '/sitemap.xml'] as const;

/** Built-in route namespace prefixes forbidden from `publicPages` (both `/<p>` and `/<p>/*`). */
export const PUBLIC_PAGE_RESERVED_PREFIXES = ['/_aiapp', '/assets', '/host', '/service'] as const;

const PUBLIC_PAGE_RESERVED_EXACT_SET: ReadonlySet<string> = new Set(PUBLIC_PAGE_RESERVED_PATHS);
const PUBLIC_PAGE_RESERVED_FIRST_SEGMENTS: ReadonlySet<string> = new Set(
  PUBLIC_PAGE_RESERVED_PREFIXES.map((prefix) => prefix.slice(1)),
);

export const DIGEST_DESCRIPTION = 'a digest "sha256:" followed by 64 lowercase hex characters';
export const COMMIT_SHA1_DESCRIPTION = 'a 40-character lowercase hex git commit SHA';

const DEV_LOCK_BASENAMES_LOWER = new Set([
  'pnpm-lock.yaml',
  'cargo.lock',
  'package-lock.json',
  'yarn.lock',
]);

/** Compact, deterministic rendering of a value for error messages. */
export function fmt(value: unknown): string {
  let rendered: string;
  if (typeof value === 'string') {
    rendered = JSON.stringify(value);
  } else {
    try {
      rendered = JSON.stringify(value) ?? String(value);
    } catch {
      rendered = String(value);
    }
  }
  return rendered.length > 120 ? `${rendered.slice(0, 117)}...` : rendered;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The prototype-pollution key set every contract-parsed object rejects:
 * a JSON document carrying any of them is attacker-shaped input, and
 * key-building parsers must never iterate one. */
export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function expectObject(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ContractError(`${where}: expected an object, got ${fmt(value)}`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new ContractError(`${where}: forbidden object key "${key}" (prototype pollution)`);
    }
  }
  return value;
}

export function expectArray(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ContractError(`${where}: expected an array, got ${fmt(value)}`);
  }
  return value;
}

/**
 * Reject any field outside `allowed` with a ContractError naming the document
 * (`where`), each rejected field, and the allowed set. Assembly-input contract
 * documents are fail-closed: a typo'd or foreign field must never be silently
 * dropped, because the dropped declaration would assemble defectively.
 */
export function expectKnownFields(
  value: Record<string, unknown>,
  where: string,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.getOwnPropertyNames(value).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    throw new ContractError(
      `${where}: unknown field ${unknown.map((key) => JSON.stringify(key)).join(', ')} ` +
        `(allowed fields: ${allowed.join(', ')})`,
    );
  }
}

export function expectString(value: unknown, where: string): string {
  if (typeof value !== 'string') {
    throw new ContractError(`${where}: expected a string, got ${fmt(value)}`);
  }
  return value;
}

export function expectNonEmptyString(value: unknown, where: string): string {
  const s = expectString(value, where);
  if (s.length === 0) {
    throw new ContractError(`${where}: expected a non-empty string, got ""`);
  }
  return s;
}

export function expectPattern(value: unknown, where: string, pattern: RegExp, description: string): string {
  const s = expectString(value, where);
  if (!pattern.test(s)) {
    throw new ContractError(`${where}: expected ${description}, got ${JSON.stringify(s)}`);
  }
  return s;
}

/**
 * Non-empty array of strings, each an exact local origin
 * (`http://127.0.0.1:<port>` or `http://localhost:<port>`, no path/query,
 * port in 1..65535).
 */
export function expectLocalOriginList(value: unknown, where: string): string[] {
  const arr = expectArray(value, where);
  if (arr.length === 0) {
    throw new ContractError(`${where}: must be a non-empty array of local origins`);
  }
  return arr.map((item, index) => expectLocalOrigin(item, `${where}[${index}]`));
}

/** Non-empty array of unique, non-empty strings. */
export function expectUniqueStringList(value: unknown, where: string): string[] {
  const arr = expectArray(value, where);
  if (arr.length === 0) {
    throw new ContractError(`${where}: must be a non-empty array of strings`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, item] of arr.entries()) {
    const s = expectNonEmptyString(item, `${where}[${index}]`);
    if (seen.has(s)) {
      throw new ContractError(`${where}[${index}]: duplicate entry ${JSON.stringify(s)} (must be unique)`);
    }
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function expectNonNegativeInt(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContractError(`${where}: expected a non-negative safe integer, got ${fmt(value)}`);
  }
  return value;
}

export function expectBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ContractError(`${where}: expected a boolean, got ${fmt(value)}`);
  }
  return value;
}

export function expectPositiveSafeInt(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ContractError(`${where}: expected a positive safe integer (>= 1), got ${fmt(value)}`);
  }
  return value;
}

/** A plugin export entry with non-empty, normalized segments inside its plugin directory. */
export function expectSafePluginEntry(value: unknown, where: string): string {
  const entry = expectNonEmptyString(value, where);
  if (entry.length > 200) {
    throw new ContractError(`${where}: entry must be at most 200 characters (got ${entry.length})`);
  }
  if (!entry.startsWith('./')) {
    throw new ContractError(`${where}: entry must start with "./" (got ${JSON.stringify(entry)})`);
  }
  if (entry.includes('\\')) {
    throw new ContractError(`${where}: entry must use "/" separators (got ${JSON.stringify(entry)})`);
  }
  if (entry.includes('\0') || entry.includes('?') || entry.includes('#') || /[\x00-\x1f\x7f]/.test(entry)) {
    throw new ContractError(
      `${where}: entry must not contain NUL, "?", "#", or ASCII control characters (got ${JSON.stringify(entry)})`,
    );
  }
  for (const segment of entry.slice(2).split('/')) {
    if (segment.length === 0) {
      throw new ContractError(
        `${where}: entry must not contain empty path segments (got ${JSON.stringify(entry)})`,
      );
    }
    if (segment.startsWith('.')) {
      throw new ContractError(
        `${where}: entry must not contain dot-prefixed path segments such as "..", ".git", ".env" or hidden files (got ${JSON.stringify(entry)})`,
      );
    }
  }
  return entry;
}

/**
 * One exact local origin: `http://127.0.0.1:<port>` or
 * `http://localhost:<port>`, no path, no query. The port must be a valid
 * TCP port in 1..65535 (e.g. 0, 65536 and 99999 are refused).
 */
export function expectLocalOrigin(value: unknown, where: string): string {
  const s = expectPattern(
    value,
    where,
    LOCAL_ORIGIN_PATTERN,
    'an exact local origin "http://127.0.0.1:<port>" or "http://localhost:<port>" (no path, no query)',
  );
  const portText = s.slice(s.lastIndexOf(':') + 1);
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ContractError(`${where}: port must be in 1..65535, got ${portText} (in ${JSON.stringify(s)})`);
  }
  return s;
}

export function expectDigest(value: unknown, where: string): Digest {
  return expectPattern(value, where, DIGEST_PATTERN, DIGEST_DESCRIPTION);
}

/**
 * One DNS label of a hosted origin hostname. Character class is aligned with
 * the store's `SLUG_PATTERN` (`[a-z0-9][a-z0-9-]{0,79}`) but bounded by the
 * DNS label length limit (63): the 64..80-character tail of that pattern
 * cannot be a DNS label and is refused here.
 */
const HOSTED_ORIGIN_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * One canonical hosted origin: `https://` + a DNS name of at least two labels
 * (e.g. `https://<slug>.aiapp.run`), no explicit port (443 implied), no
 * userinfo, no path/query/fragment/trailing dot, hostname lowercase, at most
 * 253 hostname characters. The string must equal its own URL canonicalization
 * (`new URL(s).origin === s`), so every non-canonical spelling (uppercase,
 * trailing slash, added port) is refused rather than silently repaired — the
 * catalog and the hosted entry face match origins by exact string, and the
 * contract never rewrites declared identity.
 */
export function isCanonicalHostedOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  if (!value.startsWith('https://')) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') {
    return false;
  }
  if (url.origin !== value || url.hostname.length > 253) {
    return false;
  }
  const labels = url.hostname.split('.');
  if (labels.length < 2) {
    return false;
  }
  return labels.every((label) => HOSTED_ORIGIN_LABEL_PATTERN.test(label));
}

/**
 * Non-empty array of unique canonical origins — the deployer's admission list
 * (the publish control plane's `scope.allowedOrigins` projection). Each entry
 * is either an exact loopback origin (the legacy `expectLocalOrigin` shape) or
 * a canonical hosted origin (`isCanonicalHostedOrigin`); anything else is a
 * deployment configuration error, not data to repair, and fails the
 * build/publish face with a readable error naming `where`.
 */
export function expectHostedOriginAllowlist(value: unknown, where: string): readonly string[] {
  const arr = expectArray(value, where);
  if (arr.length === 0) {
    throw new ContractError(
      `${where}: must be a non-empty array of canonical origins (loopback "http://127.0.0.1:<port>" / "http://localhost:<port>" or hosted "https://<dns-name>")`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, item] of arr.entries()) {
    const itemWhere = `${where}[${index}]`;
    let origin: string;
    try {
      origin = expectLocalOrigin(item, itemWhere);
    } catch (loopbackErr) {
      if (!(loopbackErr instanceof ContractError)) throw loopbackErr;
      if (!isCanonicalHostedOrigin(item)) {
        throw new ContractError(
          `${itemWhere}: expected a canonical origin (loopback "http://127.0.0.1:<port>" / "http://localhost:<port>" or hosted "https://<dns-name>" — lowercase DNS labels, at least two labels, no port, no path/query/userinfo/fragment/trailing dot), got ${fmt(item)}`,
        );
      }
      origin = item;
    }
    if (seen.has(origin)) {
      throw new ContractError(`${itemWhere}: duplicate origin ${JSON.stringify(origin)} (must be unique)`);
    }
    seen.add(origin);
    out.push(origin);
  }
  return out;
}

/** Which origins a `domains` list may contain. */
export type OriginAdmission =
  | { readonly kind: 'loopback-only' }
  | { readonly kind: 'allowlist'; readonly origins: readonly string[] }
  | { readonly kind: 'published' };

/**
 * Resolve the origin admission rule from parse options. Passing both the
 * explicit deployer allowlist and the published read-face mode is a caller
 * contradiction and fails closed.
 */
export function resolveOriginAdmission(options?: KernelIdentityValidationOptions): OriginAdmission {
  const hasAllowlist = options?.hostedOriginAllowlist !== undefined;
  const hasPublished = options?.admitPublishedHostedOrigins === true;
  if (hasAllowlist && hasPublished) {
    throw new ContractError(
      'options.hostedOriginAllowlist and options.admitPublishedHostedOrigins are mutually exclusive: pick the explicit deployer allowlist (build/publish faces) or the published read face',
    );
  }
  if (hasAllowlist) {
    return {
      kind: 'allowlist',
      origins: expectHostedOriginAllowlist(options.hostedOriginAllowlist, 'options.hostedOriginAllowlist'),
    };
  }
  return hasPublished ? { kind: 'published' } : { kind: 'loopback-only' };
}

function expectAdmittedOrigin(value: unknown, where: string, admission: OriginAdmission): string {
  try {
    return expectLocalOrigin(value, where);
  } catch (err) {
    if (!(err instanceof ContractError)) throw err;
  }
  const s = expectString(value, where);
  if (admission.kind === 'allowlist' && admission.origins.includes(s)) {
    return s;
  }
  if (admission.kind === 'published' && isCanonicalHostedOrigin(s)) {
    return s;
  }
  throw new ContractError(
    `${where}: origin ${JSON.stringify(s)} is not admitted: ${
      admission.kind === 'allowlist'
        ? `it must be a loopback origin ("http://127.0.0.1:<port>" / "http://localhost:<port>") or an exact entry of options.hostedOriginAllowlist (${JSON.stringify(admission.origins)})`
        : 'it must be a loopback origin ("http://127.0.0.1:<port>" / "http://localhost:<port>") or a canonical hosted origin "https://<dns-name>" already admitted by the publish control plane'
    }`,
  );
}

/**
 * A non-empty `domains` list under the given admission rule. `loopback-only`
 * delegates to `expectLocalOriginList` so the no-option behavior stays
 * byte-identical to the legacy contract (same acceptance, same messages).
 */
export function expectAdmittedOriginList(value: unknown, where: string, admission: OriginAdmission): string[] {
  if (admission.kind === 'loopback-only') {
    return expectLocalOriginList(value, where);
  }
  const arr = expectArray(value, where);
  if (arr.length === 0) {
    throw new ContractError(`${where}: must be a non-empty array of local origins`);
  }
  return arr.map((item, index) => expectAdmittedOrigin(item, `${where}[${index}]`, admission));
}

/**
 * Validate a canonical normalized POSIX relative path (no leading `/` or `./`,
 * no trailing `/`, no backslashes, no query/fragment, no empty or dot-prefixed
 * segments such as `.`, `..`, `.git`, `.local`).
 *
 * When `forbidDevLocks` is true, development toolchain lockfiles such as
 * `pnpm-lock.yaml` and `Cargo.lock` are explicitly refused so dev locks cannot
 * masquerade as runtime execution modules.
 */
export function expectCanonicalRelativePath(
  value: unknown,
  where: string,
  opts?: { forbidDevLocks?: boolean },
): string {
  const s = expectNonEmptyString(value, where);
  if (s.length > 200) {
    throw new ContractError(`${where}: path must be at most 200 characters (got ${s.length})`);
  }
  if (s.includes('\\') || s.includes('\0') || s.includes('?') || s.includes('#')) {
    throw new ContractError(
      `${where}: path must be a normalized POSIX relative path without "\\", NUL, "?" or "#" (got ${JSON.stringify(s)})`,
    );
  }
  if (s.startsWith('/') || s.startsWith('./') || s.endsWith('/')) {
    throw new ContractError(
      `${where}: path must be normalized without leading "/", leading "./", or trailing "/" (got ${JSON.stringify(s)})`,
    );
  }
  const segments = s.split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new ContractError(`${where}: path must not contain empty segments (got ${JSON.stringify(s)})`);
    }
    if (segment.startsWith('.')) {
      throw new ContractError(
        `${where}: path must not contain dot-prefixed segments such as ".", "..", ".git", or ".local" (got ${JSON.stringify(s)})`,
      );
    }
  }
  if (opts?.forbidDevLocks === true) {
    const basename = segments[segments.length - 1]!.toLowerCase();
    if (DEV_LOCK_BASENAMES_LOWER.has(basename)) {
      throw new ContractError(
        `${where}: development lockfile ${JSON.stringify(s)} cannot be used as a composition execution module (do not confuse pnpm/Cargo dev locks with composition release locks)`,
      );
    }
  }
  return s;
}

export function isCanonicalRelativePath(
  value: unknown,
  opts?: { forbidDevLocks?: boolean },
): value is string {
  try {
    expectCanonicalRelativePath(value, 'path', opts);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a portable upstream source identifier (e.g. `deepseek-ai/dsh`,
 * `github:deepseek-ai/dsh`, `https://github.com/deepseek-ai/dsh`).
 * Explicitly rejects machine-local filesystem paths and `.local` probe paths.
 */
export function expectPortableUpstreamSource(value: unknown, where: string): string {
  const s = expectNonEmptyString(value, where);
  if (s.length > 200) {
    throw new ContractError(`${where}: upstream source must be at most 200 characters (got ${s.length})`);
  }
  if (/[\s\0]/.test(s)) {
    throw new ContractError(`${where}: upstream source must not contain whitespace or control chars (got ${JSON.stringify(s)})`);
  }
  if (
    s.startsWith('/') ||
    s.startsWith('./') ||
    s.startsWith('../') ||
    s.startsWith('~') ||
    s.startsWith('file:') ||
    s.includes('\\') ||
    /^[A-Za-z]:/.test(s) ||
    /(^|\/)\.local(\/|$)/.test(s)
  ) {
    throw new ContractError(
      `${where}: upstream source must be a portable repository/origin identifier, never a machine-local path (got ${JSON.stringify(s)})`,
    );
  }
  return s;
}

/**
 * Validate a canonical, disambiguated author-chosen public page path
 * (e.g. `"/guide/start"`):
 * - non-empty string, at most 200 chars, starts with `"/"`
 * - no trailing slash, no empty segments (`"//"`), no dot segments (`"."`, `".."`),
 *   no query (`"?"`), fragment (`"#"`), backslash (`"\\"`), percent-encoding (`"%"`),
 *   whitespace, or control characters
 * - rejects built-in reserved paths (`"/"`, `"/detail"`, `"/sitemap.xml"`) and
 *   reserved namespaces (`"/_aiapp/*"`, `"/assets/*"`, `"/host/*"`, `"/service/*"`,
 *   including their bare namespace roots)
 * - every path segment matches `/^[a-z0-9-]+$/` (lowercase ASCII letters, digits,
 *   and hyphens only)
 *
 * Strictly validates without mutating or silently repairing non-canonical input.
 */
export function expectPublicPagePath(value: unknown, where: string): string {
  const s = expectNonEmptyString(value, where);
  if (s.length > 200) {
    throw new ContractError(`${where}: public page path must be at most 200 characters (got ${s.length})`);
  }
  if (!s.startsWith('/')) {
    throw new ContractError(
      `${where}: public page path must start with "/" (got ${JSON.stringify(s)})`,
    );
  }
  if (
    s.includes('\\') ||
    s.includes('?') ||
    s.includes('#') ||
    s.includes('%') ||
    /[\s\x00-\x1f\x7f]/.test(s)
  ) {
    throw new ContractError(
      `${where}: public page path must not contain "\\", "?", "#", "%", whitespace, or control chars (got ${JSON.stringify(s)})`,
    );
  }
  if (PUBLIC_PAGE_RESERVED_EXACT_SET.has(s)) {
    throw new ContractError(
      `${where}: ${JSON.stringify(s)} is a reserved built-in path and cannot be declared in publicPages`,
    );
  }
  if (s.endsWith('/')) {
    throw new ContractError(
      `${where}: public page path must not end with "/" (non-canonical trailing slash; got ${JSON.stringify(s)})`,
    );
  }
  const segments = s.slice(1).split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new ContractError(
        `${where}: public page path must not contain empty segments (non-canonical "//"; got ${JSON.stringify(s)})`,
      );
    }
  }
  const firstSegment = segments[0]!;
  if (PUBLIC_PAGE_RESERVED_FIRST_SEGMENTS.has(firstSegment)) {
    throw new ContractError(
      `${where}: ${JSON.stringify(s)} collides with reserved built-in namespace "/${firstSegment}/*" and cannot be declared in publicPages`,
    );
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new ContractError(
        `${where}: public page path must not contain dot segments "." or ".." (non-canonical path; got ${JSON.stringify(s)})`,
      );
    }
    if (!PUBLIC_PAGE_SEGMENT_PATTERN.test(segment)) {
      throw new ContractError(
        `${where}: invalid path segment ${JSON.stringify(segment)} in ${JSON.stringify(s)} — each segment must match /^[a-z0-9-]+$/ (lowercase ASCII letters, digits, hyphens only)`,
      );
    }
  }
  return s;
}

export function isValidPublicPagePath(value: unknown): value is string {
  try {
    expectPublicPagePath(value, 'publicPage.path');
    return true;
  } catch {
    return false;
  }
}

export function expectRenderMode(value: unknown, where: string): RenderMode {
  if (value !== 'static' && value !== 'ssr') {
    throw new ContractError(
      `${where}: expected one of ${RENDER_MODES.map((m) => JSON.stringify(m)).join(' | ')}, got ${fmt(value)}`,
    );
  }
  return value;
}

export function expectExecutionTarget(value: unknown, where: string): ExecutionTarget {
  if (
    value !== 'shared-isolate' &&
    value !== 'stateful-worker' &&
    value !== 'external-sandbox'
  ) {
    throw new ContractError(
      `${where}: expected one of ${EXECUTION_TARGETS.map((t) => JSON.stringify(t)).join(' | ')}, got ${fmt(value)}`,
    );
  }
  return value;
}

export function expectServiceSideEffect(value: unknown, where: string): ServiceSideEffect {
  if (
    value !== 'read' &&
    value !== 'write' &&
    value !== 'destructive' &&
    value !== 'billing'
  ) {
    throw new ContractError(
      `${where}: expected one of ${SERVICE_SIDE_EFFECTS.map((s) => JSON.stringify(s)).join(' | ')}, got ${fmt(value)}`,
    );
  }
  return value;
}

export function expectAllowedEgressList(value: unknown, where: string): string[] {
  const arr = expectArray(value, where);
  if (arr.length > MAX_ALLOWED_EGRESS) {
    throw new ContractError(
      `${where}: at most ${MAX_ALLOWED_EGRESS} allowedEgress origins may be declared (got ${arr.length})`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, raw] of arr.entries()) {
    const itemWhere = `${where}[${index}]`;
    const item = expectNonEmptyString(raw, itemWhere);
    if (item.length > 256) {
      throw new ContractError(
        `${itemWhere}: allowedEgress origin must be at most 256 characters (got ${item.length})`,
      );
    }
    if (item.trim() !== item) {
      throw new ContractError(
        `${itemWhere}: allowedEgress origin must not contain leading or trailing whitespace (got ${JSON.stringify(item)})`,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(item);
    } catch {
      throw new ContractError(
        `${itemWhere}: expected a canonical http(s) origin, got ${JSON.stringify(item)}`,
      );
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.origin !== item
    ) {
      throw new ContractError(
        `${itemWhere}: expected a canonical http(s) origin without credentials, path, query, fragment, or non-canonical casing/port, got ${JSON.stringify(item)}`,
      );
    }
    if (seen.has(item)) {
      throw new ContractError(
        `${itemWhere}: duplicate allowedEgress origin ${JSON.stringify(item)} (origins must be unique)`,
      );
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function expectRequiredServicesList(value: unknown, where: string): string[] {
  const arr = expectArray(value, where);
  if (arr.length > MAX_REQUIRED_SERVICES) {
    throw new ContractError(
      `${where}: at most ${MAX_REQUIRED_SERVICES} requiredServices aliases may be declared (got ${arr.length})`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, raw] of arr.entries()) {
    const itemWhere = `${where}[${index}]`;
    const alias = expectPattern(
      raw,
      itemWhere,
      SERVICE_ALIAS_PATTERN,
      'a service alias matching /^[a-z][a-z0-9._-]{0,63}$/',
    );
    if (seen.has(alias)) {
      throw new ContractError(
        `${itemWhere}: duplicate requiredServices alias ${JSON.stringify(alias)} (aliases must be unique)`,
      );
    }
    seen.add(alias);
    out.push(alias);
  }
  return out;
}

export function expectComposableTrustTier(value: unknown, where: string): ComposableTrustTier {
  if (typeof value === 'string' && (COMPOSABLE_TRUST_TIERS as readonly string[]).includes(value)) {
    return value as ComposableTrustTier;
  }
  throw new ContractError(
    `${where}: expected one of ${COMPOSABLE_TRUST_TIERS.map((t) => JSON.stringify(t)).join(', ')}, got ${fmt(value)}`,
  );
}
