import { lstatSync, readFileSync } from 'node:fs';

import { ContractError } from '../contracts/errors.js';
import { forbiddenJsonKeyOf, parseSafeJson } from '../contracts/safe-json.js';
import { digestOfJson } from '../contracts/hash.js';
import type { Digest } from '../contracts/types.js';
import {
  expectArray,
  expectBoolean,
  expectCanonicalRelativePath,
  expectDigest,
  expectNonEmptyString,
  expectObject,
  expectPositiveSafeInt,
  expectString,
  fmt,
} from '../contracts/validate.js';

export type NonEmpty<T> = readonly [T, ...T[]];

export type WorkerName = string & { readonly __brand: 'WorkerName' };
export type CompatibilityDate = string & { readonly __brand: 'CompatibilityDate' };
export type BindingIdentifier = string & { readonly __brand: 'BindingIdentifier' };
export type HttpsOrigin = string & { readonly __brand: 'HttpsOrigin' };
export type HttpsUrl = string & { readonly __brand: 'HttpsUrl' };
export type StagingDomain = string & { readonly __brand: 'StagingDomain' };
export type OAuthClientId = string & { readonly __brand: 'OAuthClientId' };
export type CloudflareUuid = string & { readonly __brand: 'CloudflareUuid' };
export type CloudflareAccountId = string & { readonly __brand: 'CloudflareAccountId' };
export type R2BucketName = string & { readonly __brand: 'R2BucketName' };

export type StagingValidationMode = 'deploy' | 'template';

export const REQUIRED_STAGING_D1_BINDINGS = ['CATALOG_DB'] as const;
export const REQUIRED_STAGING_R2_BINDINGS = ['ARTIFACTS_BUCKET'] as const;
export const REQUIRED_STAGING_SECRET_ENV_KEYS = [
  'AIAPP_SESSION_SECRET',
  'STORE_PUBLISH_IDENTITY',
  'STORE_PUBLISH_TOKEN',
] as const;

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COMPATIBILITY_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BINDING_IDENTIFIER_RE = /^[A-Z][A-Z0-9_]*$/;
const CLOUDFLARE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const ZERO_HEX_32 = '00000000000000000000000000000000';
const CLOUDFLARE_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i;
const R2_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const ROUTE_PATTERN_RE = /^[a-z0-9][a-z0-9.-]*[a-z0-9](?:\/[^\s]*)?$/i;
const PLACEHOLDER_RE = /^(?:REPLACE_WITH_[A-Z0-9_]+|<[^<>]+>|TODO|CHANGEME|TBD)$/i;
const FORBIDDEN_PLAINTEXT_VAR_KEY_RE = /(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)/i;
const SAFE_NON_SECRET_VAR_KEYS = new Set<string>([
  'ENABLE_PASSWORD_SIGNIN_FORM',
  'MIN_PASSWORD_LENGTH',
  'PASSWORD_HASH_ALGO',
  'PASSWORD_COMPLEXITY',
  'PASSWORD_CHECK_PWN',
]);
const MIN_SECRET_LENGTH = 16;

export interface WranglerD1DatabaseBinding {
  readonly binding: BindingIdentifier;
  readonly databaseName: string;
  readonly databaseId: CloudflareUuid | string;
  readonly databaseIdIsPlaceholder: boolean;
  readonly migrationsDir: string;
}

export interface WranglerR2BucketBinding {
  readonly binding: BindingIdentifier;
  readonly bucketName: R2BucketName;
  readonly previewBucketName?: R2BucketName;
}

export interface WranglerRouteBinding {
  readonly pattern: string;
  readonly customDomain: boolean;
}

export interface WranglerObservabilityConfig {
  readonly enabled: true;
  readonly tracesEnabled: true;
}

export interface WranglerStagingVars {
  readonly AIAPP_ENV: 'staging';
  readonly AIAPP_ALLOWED_ORIGINS: NonEmpty<HttpsOrigin>;
  readonly AIAPP_RELEASE_CATALOG_MODE: 'read-only';
  readonly AIAPP_SSO_ISSUER: string;
  readonly extra: Readonly<Record<string, string>>;
}

export interface WranglerStagingConfig {
  readonly name: WorkerName;
  readonly accountId: CloudflareAccountId | string;
  readonly accountIdIsPlaceholder: boolean;
  readonly main: string;
  readonly compatibilityDate: CompatibilityDate;
  readonly compatibilityFlags: readonly string[];
  readonly workersDev: false;
  readonly observability: WranglerObservabilityConfig;
  readonly routes: NonEmpty<WranglerRouteBinding>;
  readonly d1Databases: NonEmpty<WranglerD1DatabaseBinding>;
  readonly r2Buckets: NonEmpty<WranglerR2BucketBinding>;
  readonly vars: WranglerStagingVars;
  readonly requiredSecrets: NonEmpty<string>;
}

export interface StagingRuntimeEnv {
  readonly CLOUDFLARE_API_TOKEN: string;
  readonly CLOUDFLARE_ACCOUNT_ID: CloudflareAccountId;
  readonly AIAPP_SESSION_SECRET: string;
  readonly STORE_PUBLISH_IDENTITY: string;
  readonly STORE_PUBLISH_TOKEN: string;
  readonly extraSecrets: Readonly<Record<string, string>>;
}

export type StagingParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ContractError };

export type StagingPreflightVerdict =
  | {
      readonly kind: 'ready';
      readonly config: WranglerStagingConfig;
      readonly env: StagingRuntimeEnv;
    }
  | {
      readonly kind: 'template-only';
      readonly config: WranglerStagingConfig;
      readonly pendingPlaceholders: NonEmpty<string>;
    }
  | {
      readonly kind: 'blocked';
      readonly errors: NonEmpty<string>;
    };

function isNonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

export function isPlaceholderValue(input: string): boolean {
  const trimmed = input.trim();
  return (
    trimmed.length === 0 ||
    PLACEHOLDER_RE.test(trimmed) ||
    trimmed.toLowerCase() === ZERO_UUID ||
    trimmed === ZERO_HEX_32
  );
}

export function isWorkerName(input: unknown): input is WorkerName {
  return typeof input === 'string' && WORKER_NAME_RE.test(input);
}

export function isCompatibilityDate(input: unknown): input is CompatibilityDate {
  if (typeof input !== 'string') {
    return false;
  }
  const match = COMPATIBILITY_DATE_RE.exec(input);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function isBindingIdentifier(input: unknown): input is BindingIdentifier {
  return typeof input === 'string' && BINDING_IDENTIFIER_RE.test(input);
}

export function isCloudflareUuid(input: unknown): input is CloudflareUuid {
  return (
    typeof input === 'string' &&
    CLOUDFLARE_UUID_RE.test(input) &&
    input.toLowerCase() !== ZERO_UUID
  );
}

export function isCloudflareAccountId(input: unknown): input is CloudflareAccountId {
  return (
    typeof input === 'string' &&
    CLOUDFLARE_ACCOUNT_ID_RE.test(input) &&
    input !== ZERO_HEX_32
  );
}

export function isR2BucketName(input: unknown): input is R2BucketName {
  return typeof input === 'string' && R2_BUCKET_NAME_RE.test(input);
}

function isForbiddenStagingHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.invalid')
  );
}

export function isHttpsOrigin(input: unknown): input is HttpsOrigin {
  if (typeof input !== 'string' || input.length === 0 || /\s/.test(input)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return false;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return false;
  }
  if (isForbiddenStagingHost(parsed.hostname)) {
    return false;
  }
  return parsed.origin === input;
}

export function isHttpsUrl(input: unknown): input is HttpsUrl {
  if (typeof input !== 'string' || input.length === 0 || /\s/.test(input)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return false;
  }
  return !isForbiddenStagingHost(parsed.hostname);
}

export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const out: string[] = [];
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < raw.length) {
    const ch = raw[i] ?? '';
    const next = raw[i + 1] ?? '';

    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (raw[i] === '\n') {
          out.push('\n');
        }
        i += 1;
      }
      if (!closed) {
        throw new ContractError('jsonc: unterminated block comment');
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  const withoutComments = out.join('');
  const cleaned: string[] = [];
  inString = false;
  escaped = false;

  for (let idx = 0; idx < withoutComments.length; idx += 1) {
    const ch = withoutComments[idx] ?? '';
    if (inString) {
      cleaned.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned.push(ch);
      continue;
    }

    if (ch === ',') {
      let lookahead = idx + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead] ?? '')) {
        lookahead += 1;
      }
      const follower = withoutComments[lookahead];
      if (follower === '}' || follower === ']') {
        continue;
      }
    }

    cleaned.push(ch);
  }

  return cleaned.join('');
}

export function parseJsonc(raw: string, where = 'wrangler-staging.jsonc'): unknown {
  const jsonText = stripJsoncCommentsAndTrailingCommas(raw);
  let parsed: unknown;
  try {
    parsed = parseSafeJson(jsonText);
  } catch (err) {
    if (forbiddenJsonKeyOf(err)) {
      throw new ContractError(`${where}${err.path}: forbidden object key "${err.key}" (prototype pollution)`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`${where}: invalid JSONC syntax: ${detail}`);
  }
  return parsed;
}

const WRANGLER_ENV_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

const WRANGLER_NON_INHERITABLE_KEYS = new Set<string>([
  'define',
  'vars',
  'd1_databases',
  'r2_buckets',
  'kv_namespaces',
  'durable_objects',
  'secrets',
  'secrets_store_secrets',
  'services',
  'queues',
  'workflows',
  'vectorize',
  'hyperdrive',
  'analytics_engine_datasets',
  'analytics',
  'ai',
  'ai_search',
  'ai_search_namespaces',
  'browser',
  'dispatch_namespaces',
  'mtls_certificates',
  'send_email',
  'pipelines',
  'tail_consumers',
  'unsafe',
  'version_metadata',
  'ratelimits',
  'images',
  'media',
  'flagship',
  'vpc_services',
  'vpc_networks',
]);

type WranglerKeyInheritance = 'inheritable' | 'non-inheritable' | 'env-container';

type WranglerEnvironmentSource =
  | {
      readonly kind: 'top-level';
      readonly base: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: 'env-override';
      readonly envName: string;
      readonly base: Readonly<Record<string, unknown>>;
      readonly envBlock: Readonly<Record<string, unknown>>;
    };

function classifyWranglerTopLevelKey(key: string): WranglerKeyInheritance {
  if (key === 'env') {
    return 'env-container';
  }
  if (WRANGLER_NON_INHERITABLE_KEYS.has(key)) {
    return 'non-inheritable';
  }
  return 'inheritable';
}

function parseWranglerEnvironmentSource(
  configInput: unknown,
  envName: string,
  where: string,
): WranglerEnvironmentSource {
  if (typeof envName !== 'string' || !WRANGLER_ENV_NAME_RE.test(envName)) {
    throw new ContractError(
      `${where}.envName: expected valid Wrangler environment name matching /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/, got ${fmt(envName)}`,
    );
  }
  const base = expectObject(configInput, where);
  if (!Object.hasOwn(base, 'env') || base['env'] === undefined) {
    return { kind: 'top-level', base };
  }
  const envMap = expectObject(base['env'], `${where}.env`);
  if (!Object.hasOwn(envMap, envName) || envMap[envName] === undefined) {
    return { kind: 'top-level', base };
  }
  const envBlock = expectObject(envMap[envName], `${where}.env.${envName}`);
  if (Object.hasOwn(envBlock, 'env') && envBlock['env'] !== undefined) {
    throw new ContractError(`${where}.env.${envName}.env: nested environments are not allowed`);
  }
  return { kind: 'env-override', envName, base, envBlock };
}

export function resolveWranglerEnvironmentConfig(
  configInput: unknown,
  envName = 'staging',
): Record<string, unknown> {
  const source = parseWranglerEnvironmentSource(configInput, envName, 'wranglerConfig');
  switch (source.kind) {
    case 'top-level': {
      const resolved: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(source.base)) {
        if (key === 'env' || value === undefined) {
          continue;
        }
        resolved[key] = structuredClone(value);
      }
      return resolved;
    }
    case 'env-override': {
      const resolved: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(source.base)) {
        if (value === undefined) {
          continue;
        }
        const policy = classifyWranglerTopLevelKey(key);
        switch (policy) {
          case 'inheritable':
            resolved[key] = structuredClone(value);
            break;
          case 'non-inheritable':
          case 'env-container':
            break;
          default: {
            const _exhaustivePolicy: never = policy;
            return _exhaustivePolicy;
          }
        }
      }
      for (const [key, value] of Object.entries(source.envBlock)) {
        if (value === undefined) {
          continue;
        }
        if (key === 'routes') {
          delete resolved['route'];
        } else if (key === 'route') {
          delete resolved['routes'];
        }
        resolved[key] = structuredClone(value);
      }
      return resolved;
    }
    default: {
      const _exhaustiveSource: never = source;
      return _exhaustiveSource;
    }
  }
}

function parseD1Binding(
  raw: unknown,
  mode: StagingValidationMode,
  where: string,
): WranglerD1DatabaseBinding {
  const obj = expectObject(raw, where);
  const binding = obj['binding'];
  if (!isBindingIdentifier(binding)) {
    throw new ContractError(
      `${where}.binding: expected UPPER_SNAKE_CASE binding identifier, got ${fmt(binding)}`,
    );
  }
  const databaseName = expectNonEmptyString(obj['database_name'], `${where}.database_name`);
  if (!WORKER_NAME_RE.test(databaseName)) {
    throw new ContractError(
      `${where}.database_name: expected lowercase slug matching /^[a-z0-9][a-z0-9-]{0,62}$/, got ${fmt(databaseName)}`,
    );
  }
  const rawDbId = expectNonEmptyString(obj['database_id'], `${where}.database_id`);
  const databaseIdIsPlaceholder = isPlaceholderValue(rawDbId);
  if (databaseIdIsPlaceholder) {
    if (mode === 'deploy') {
      throw new ContractError(
        `${where}.database_id: placeholder value ${fmt(rawDbId)} is forbidden in deploy mode`,
      );
    }
  } else if (!isCloudflareUuid(rawDbId)) {
    throw new ContractError(
      `${where}.database_id: expected non-zero Cloudflare D1 UUID, got ${fmt(rawDbId)}`,
    );
  }
  const migrationsDir = expectCanonicalRelativePath(
    obj['migrations_dir'],
    `${where}.migrations_dir`,
    { forbidDevLocks: true },
  );
  return {
    binding,
    databaseName,
    databaseId: rawDbId,
    databaseIdIsPlaceholder,
    migrationsDir,
  };
}

function parseR2Binding(raw: unknown, where: string): WranglerR2BucketBinding {
  const obj = expectObject(raw, where);
  const binding = obj['binding'];
  if (!isBindingIdentifier(binding)) {
    throw new ContractError(
      `${where}.binding: expected UPPER_SNAKE_CASE binding identifier, got ${fmt(binding)}`,
    );
  }
  const bucketName = obj['bucket_name'];
  if (!isR2BucketName(bucketName)) {
    throw new ContractError(
      `${where}.bucket_name: expected valid R2 bucket name (3-63 lowercase letters, digits, hyphens), got ${fmt(bucketName)}`,
    );
  }
  const rawPreview = obj['preview_bucket_name'];
  if (rawPreview !== undefined) {
    if (!isR2BucketName(rawPreview)) {
      throw new ContractError(
        `${where}.preview_bucket_name: expected valid R2 bucket name, got ${fmt(rawPreview)}`,
      );
    }
    return { binding, bucketName, previewBucketName: rawPreview };
  }
  return { binding, bucketName };
}

function parseRouteBinding(raw: unknown, where: string): WranglerRouteBinding {
  const obj = expectObject(raw, where);
  const pattern = expectNonEmptyString(obj['pattern'], `${where}.pattern`);
  if (!ROUTE_PATTERN_RE.test(pattern)) {
    throw new ContractError(`${where}.pattern: invalid Workers route pattern ${fmt(pattern)}`);
  }
  const customDomain = expectBoolean(obj['custom_domain'], `${where}.custom_domain`);
  return { pattern, customDomain };
}

function parseStagingVars(raw: unknown, where: string): WranglerStagingVars {
  const obj = expectObject(raw, where);
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const strValue = expectNonEmptyString(value, `${where}.${key}`);
    if (FORBIDDEN_PLAINTEXT_VAR_KEY_RE.test(key)) {
      throw new ContractError(
        `${where}.${key}: secret-like key must not be stored in plaintext vars (declare under secrets.required and set via wrangler secret put)`,
      );
    }
    if (
      key !== 'AIAPP_ENV' &&
      key !== 'AIAPP_ALLOWED_ORIGINS' &&
      key !== 'AIAPP_RELEASE_CATALOG_MODE' &&
      key !== 'AIAPP_SSO_ISSUER'
    ) {
      extra[key] = strValue;
    }
  }

  if (obj['AIAPP_ENV'] !== 'staging') {
    throw new ContractError(`${where}.AIAPP_ENV: expected "staging", got ${fmt(obj['AIAPP_ENV'])}`);
  }

  const rawOrigins = expectNonEmptyString(
    obj['AIAPP_ALLOWED_ORIGINS'],
    `${where}.AIAPP_ALLOWED_ORIGINS`,
  );
  const seenOrigins = new Set<string>();
  const origins: HttpsOrigin[] = [];
  for (const [idx, part] of rawOrigins.split(',').entries()) {
    const trimmed = part.trim();
    if (!isHttpsOrigin(trimmed)) {
      throw new ContractError(
        `${where}.AIAPP_ALLOWED_ORIGINS[${idx}]: expected non-loopback https origin without path/query, got ${fmt(trimmed)}`,
      );
    }
    if (seenOrigins.has(trimmed)) {
      throw new ContractError(
        `${where}.AIAPP_ALLOWED_ORIGINS[${idx}]: duplicate origin ${fmt(trimmed)}`,
      );
    }
    seenOrigins.add(trimmed);
    origins.push(trimmed);
  }
  if (!isNonEmpty(origins)) {
    throw new ContractError(`${where}.AIAPP_ALLOWED_ORIGINS: must declare at least one origin`);
  }

  if (obj['AIAPP_RELEASE_CATALOG_MODE'] !== 'read-only') {
    throw new ContractError(
      `${where}.AIAPP_RELEASE_CATALOG_MODE: expected "read-only", got ${fmt(obj['AIAPP_RELEASE_CATALOG_MODE'])}`,
    );
  }

  const ssoIssuer = expectNonEmptyString(obj['AIAPP_SSO_ISSUER'], `${where}.AIAPP_SSO_ISSUER`);
  if (!isHttpsUrl(ssoIssuer)) {
    throw new ContractError(
      `${where}.AIAPP_SSO_ISSUER: expected non-loopback https URL, got ${fmt(ssoIssuer)}`,
    );
  }

  return {
    AIAPP_ENV: 'staging',
    AIAPP_ALLOWED_ORIGINS: origins,
    AIAPP_RELEASE_CATALOG_MODE: 'read-only',
    AIAPP_SSO_ISSUER: ssoIssuer,
    extra,
  };
}

export function parseWranglerStagingConfig(
  input: unknown,
  options?: { readonly mode?: StagingValidationMode; readonly where?: string },
): WranglerStagingConfig {
  const mode: StagingValidationMode = options?.mode ?? 'deploy';
  const where = options?.where ?? 'wranglerStaging';
  const root = expectObject(input, where);

  const name = root['name'];
  if (!isWorkerName(name)) {
    throw new ContractError(
      `${where}.name: expected lowercase Worker name matching /^[a-z0-9][a-z0-9-]{0,62}$/, got ${fmt(name)}`,
    );
  }
  if (!name.includes('staging')) {
    throw new ContractError(
      `${where}.name: staging Worker name must explicitly include "staging" to prevent production collisions, got ${fmt(name)}`,
    );
  }

  const rawAccountId = expectNonEmptyString(root['account_id'], `${where}.account_id`);
  const accountIdIsPlaceholder = isPlaceholderValue(rawAccountId);
  if (accountIdIsPlaceholder) {
    if (mode === 'deploy') {
      throw new ContractError(
        `${where}.account_id: placeholder value ${fmt(rawAccountId)} is forbidden in deploy mode`,
      );
    }
  } else if (!isCloudflareAccountId(rawAccountId)) {
    throw new ContractError(
      `${where}.account_id: expected 32-character hex Cloudflare account ID, got ${fmt(rawAccountId)}`,
    );
  }

  const main = expectCanonicalRelativePath(root['main'], `${where}.main`, {
    forbidDevLocks: true,
  });

  const compatibilityDate = root['compatibility_date'];
  if (!isCompatibilityDate(compatibilityDate)) {
    throw new ContractError(
      `${where}.compatibility_date: expected valid YYYY-MM-DD date, got ${fmt(compatibilityDate)}`,
    );
  }

  const rawFlags = root['compatibility_flags'];
  const compatibilityFlags: string[] = [];
  if (rawFlags !== undefined) {
    const arr = expectArray(rawFlags, `${where}.compatibility_flags`);
    const seen = new Set<string>();
    for (const [idx, item] of arr.entries()) {
      const flag = expectNonEmptyString(item, `${where}.compatibility_flags[${idx}]`);
      if (seen.has(flag)) {
        throw new ContractError(
          `${where}.compatibility_flags[${idx}]: duplicate compatibility flag ${fmt(flag)}`,
        );
      }
      seen.add(flag);
      compatibilityFlags.push(flag);
    }
  }

  if (root['workers_dev'] !== false) {
    throw new ContractError(
      `${where}.workers_dev: staging must set workers_dev: false and bind explicit routes, got ${fmt(root['workers_dev'])}`,
    );
  }

  const obsObj = expectObject(root['observability'], `${where}.observability`);
  if (obsObj['enabled'] !== true) {
    throw new ContractError(
      `${where}.observability.enabled: expected true, got ${fmt(obsObj['enabled'])}`,
    );
  }
  const tracesObj = expectObject(obsObj['traces'], `${where}.observability.traces`);
  if (tracesObj['enabled'] !== true) {
    throw new ContractError(
      `${where}.observability.traces.enabled: expected true, got ${fmt(tracesObj['enabled'])}`,
    );
  }

  const rawRoutes = expectArray(root['routes'], `${where}.routes`);
  const parsedRoutes = rawRoutes.map((item, idx) =>
    parseRouteBinding(item, `${where}.routes[${idx}]`),
  );
  if (!isNonEmpty(parsedRoutes)) {
    throw new ContractError(`${where}.routes: must declare at least one staging route`);
  }

  const rawD1 = expectArray(root['d1_databases'], `${where}.d1_databases`);
  const seenD1Bindings = new Set<string>();
  const parsedD1 = rawD1.map((item, idx) => {
    const parsed = parseD1Binding(item, mode, `${where}.d1_databases[${idx}]`);
    if (seenD1Bindings.has(parsed.binding)) {
      throw new ContractError(
        `${where}.d1_databases[${idx}].binding: duplicate D1 binding ${fmt(parsed.binding)}`,
      );
    }
    seenD1Bindings.add(parsed.binding);
    return parsed;
  });
  if (!isNonEmpty(parsedD1)) {
    throw new ContractError(`${where}.d1_databases: must declare at least one D1 database binding`);
  }
  for (const requiredBinding of REQUIRED_STAGING_D1_BINDINGS) {
    if (!seenD1Bindings.has(requiredBinding)) {
      throw new ContractError(
        `${where}.d1_databases: missing required D1 binding ${fmt(requiredBinding)}`,
      );
    }
  }

  const rawR2 = expectArray(root['r2_buckets'], `${where}.r2_buckets`);
  const seenR2Bindings = new Set<string>();
  const parsedR2 = rawR2.map((item, idx) => {
    const parsed = parseR2Binding(item, `${where}.r2_buckets[${idx}]`);
    if (seenR2Bindings.has(parsed.binding)) {
      throw new ContractError(
        `${where}.r2_buckets[${idx}].binding: duplicate R2 binding ${fmt(parsed.binding)}`,
      );
    }
    if (seenD1Bindings.has(parsed.binding)) {
      throw new ContractError(
        `${where}.r2_buckets[${idx}].binding: binding ${fmt(parsed.binding)} collides with a D1 binding`,
      );
    }
    seenR2Bindings.add(parsed.binding);
    return parsed;
  });
  if (!isNonEmpty(parsedR2)) {
    throw new ContractError(`${where}.r2_buckets: must declare at least one R2 bucket binding`);
  }
  for (const requiredBinding of REQUIRED_STAGING_R2_BINDINGS) {
    if (!seenR2Bindings.has(requiredBinding)) {
      throw new ContractError(
        `${where}.r2_buckets: missing required R2 binding ${fmt(requiredBinding)}`,
      );
    }
  }

  const vars = parseStagingVars(root['vars'], `${where}.vars`);

  const secretsObj = expectObject(root['secrets'], `${where}.secrets`);
  const rawRequiredSecrets = expectArray(secretsObj['required'], `${where}.secrets.required`);
  const seenSecrets = new Set<string>();
  const requiredSecrets: string[] = [];
  for (const [idx, item] of rawRequiredSecrets.entries()) {
    const key = expectNonEmptyString(item, `${where}.secrets.required[${idx}]`);
    if (!isBindingIdentifier(key)) {
      throw new ContractError(
        `${where}.secrets.required[${idx}]: expected UPPER_SNAKE_CASE secret env key, got ${fmt(key)}`,
      );
    }
    if (seenSecrets.has(key)) {
      throw new ContractError(
        `${where}.secrets.required[${idx}]: duplicate required secret ${fmt(key)}`,
      );
    }
    seenSecrets.add(key);
    requiredSecrets.push(key);
  }
  for (const mandatorySecret of REQUIRED_STAGING_SECRET_ENV_KEYS) {
    if (!seenSecrets.has(mandatorySecret)) {
      throw new ContractError(
        `${where}.secrets.required: missing mandatory secret declaration ${fmt(mandatorySecret)}`,
      );
    }
  }
  if (!isNonEmpty(requiredSecrets)) {
    throw new ContractError(`${where}.secrets.required: must list mandatory staging secrets`);
  }

  return {
    name,
    accountId: rawAccountId,
    accountIdIsPlaceholder,
    main,
    compatibilityDate,
    compatibilityFlags,
    workersDev: false,
    observability: { enabled: true, tracesEnabled: true },
    routes: parsedRoutes,
    d1Databases: parsedD1,
    r2Buckets: parsedR2,
    vars,
    requiredSecrets,
  };
}

export function safeParseWranglerStagingConfig(
  input: unknown,
  options?: { readonly mode?: StagingValidationMode; readonly where?: string },
): StagingParseResult<WranglerStagingConfig> {
  try {
    return { ok: true, value: parseWranglerStagingConfig(input, options) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ContractError ? err : new ContractError(String(err)),
    };
  }
}

export function loadWranglerStagingConfigFile(
  filePath: string,
  options?: { readonly mode?: StagingValidationMode },
): WranglerStagingConfig {
  let fileStat;
  try {
    fileStat = lstatSync(filePath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`wranglerStaging: cannot read ${filePath}: ${detail}`);
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new ContractError(`wranglerStaging: ${filePath} must be a regular non-symlink file`);
  }
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`wranglerStaging: cannot read ${filePath}: ${detail}`);
  }
  const parsed = parseJsonc(rawText, filePath);
  return parseWranglerStagingConfig(parsed, { mode: options?.mode, where: filePath });
}

function readSecretEnvVar(
  envObj: Record<string, unknown>,
  key: string,
  where: string,
  minLength: number,
): string {
  const raw = envObj[key];
  if (typeof raw !== 'string') {
    throw new ContractError(`${where}.${key}: required environment variable is missing`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || isPlaceholderValue(trimmed)) {
    throw new ContractError(`${where}.${key}: required environment variable is empty or placeholder`);
  }
  if (trimmed.length < minLength) {
    throw new ContractError(
      `${where}.${key}: value must be at least ${String(minLength)} characters`,
    );
  }
  return trimmed;
}

export function parseStagingRuntimeEnv(
  env: unknown,
  options?: {
    readonly requiredSecrets?: readonly string[];
    readonly expectedAccountId?: string;
    readonly where?: string;
  },
): StagingRuntimeEnv {
  const where = options?.where ?? 'stagingEnv';
  const envObj = expectObject(env, where);

  const apiToken = readSecretEnvVar(envObj, 'CLOUDFLARE_API_TOKEN', where, MIN_SECRET_LENGTH);
  const rawAccountId = envObj['CLOUDFLARE_ACCOUNT_ID'];
  if (!isCloudflareAccountId(rawAccountId)) {
    throw new ContractError(
      `${where}.CLOUDFLARE_ACCOUNT_ID: expected 32-character hex Cloudflare account ID, got ${fmt(rawAccountId)}`,
    );
  }
  if (
    options?.expectedAccountId !== undefined &&
    !isPlaceholderValue(options.expectedAccountId) &&
    rawAccountId.toLowerCase() !== options.expectedAccountId.toLowerCase()
  ) {
    throw new ContractError(
      `${where}.CLOUDFLARE_ACCOUNT_ID: does not match wrangler account_id (${options.expectedAccountId})`,
    );
  }

  const sessionSecret = readSecretEnvVar(envObj, 'AIAPP_SESSION_SECRET', where, MIN_SECRET_LENGTH);
  const publishIdentity = readSecretEnvVar(envObj, 'STORE_PUBLISH_IDENTITY', where, 3);
  const publishToken = readSecretEnvVar(envObj, 'STORE_PUBLISH_TOKEN', where, MIN_SECRET_LENGTH);

  const extraSecrets: Record<string, string> = {};
  for (const key of options?.requiredSecrets ?? []) {
    if (
      key === 'AIAPP_SESSION_SECRET' ||
      key === 'STORE_PUBLISH_IDENTITY' ||
      key === 'STORE_PUBLISH_TOKEN'
    ) {
      continue;
    }
    extraSecrets[key] = readSecretEnvVar(envObj, key, where, MIN_SECRET_LENGTH);
  }

  return {
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: rawAccountId,
    AIAPP_SESSION_SECRET: sessionSecret,
    STORE_PUBLISH_IDENTITY: publishIdentity,
    STORE_PUBLISH_TOKEN: publishToken,
    extraSecrets,
  };
}

export function evaluateStagingDeployPreflight(args: {
  readonly configInput: unknown;
  readonly envInput?: unknown;
  readonly mode?: StagingValidationMode;
}): StagingPreflightVerdict {
  const mode: StagingValidationMode = args.mode ?? 'deploy';
  const parsedConfig = safeParseWranglerStagingConfig(args.configInput, { mode });
  if (!parsedConfig.ok) {
    return { kind: 'blocked', errors: [parsedConfig.error.message] };
  }

  const config = parsedConfig.value;
  switch (mode) {
    case 'template': {
      const pending: string[] = [];
      if (config.accountIdIsPlaceholder) {
        pending.push(`account_id=${config.accountId}`);
      }
      for (const db of config.d1Databases) {
        if (db.databaseIdIsPlaceholder) {
          pending.push(`d1_databases[${db.binding}].database_id=${db.databaseId}`);
        }
      }
      if (isNonEmpty(pending)) {
        return { kind: 'template-only', config, pendingPlaceholders: pending };
      }
      break;
    }
    case 'deploy':
      break;
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }

  try {
    const env = parseStagingRuntimeEnv(args.envInput, {
      requiredSecrets: config.requiredSecrets,
      expectedAccountId: config.accountId,
    });
    return { kind: 'ready', config, env };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: 'blocked', errors: [message] };
  }
}

export const STAGING_TOPOLOGY_SCHEMA_VERSION = 1 as const;
export const STAGING_BASE_DOMAIN = 'aiapp.run' as const;
export const DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH =
  '/tmp/aiapp-6repo-sync/staging-topology.json' as const;
export const STAGING_REPO_IDS = [
  'core',
  'auth',
  'store',
  'dsh',
  'domon',
  'gitcell',
  'comfyui',
] as const;
export const MANAGED_OAUTH_FAMILIES = ['store', 'dsh', 'gitcell', 'comfyui'] as const;

export type StagingRepoId = (typeof STAGING_REPO_IDS)[number];
export type ManagedOAuthFamily = (typeof MANAGED_OAUTH_FAMILIES)[number];

const APEX_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const STAGING_DOMAIN_RE = /^staging(?:-[a-z0-9]+)*\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const OAUTH_SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const OAUTH_CLIENT_ID_RE = /^(?:store|dsh|gitcell|comfyui)_[a-z0-9][a-z0-9-]{0,63}$/;
const CLASS_NAME_RE = /^[A-Z][A-Za-z0-9_]*$/;

export interface StagingWorkerSpec {
  readonly name: WorkerName;
  readonly configPath: string;
  readonly domain: StagingDomain;
  readonly origin: HttpsOrigin;
  readonly role: string;
}

export interface StagingIssuerFamilyRegistration {
  readonly sourcesEnvKey: BindingIdentifier;
  readonly callbacksEnvKey: BindingIdentifier;
  readonly sourceIds: NonEmpty<string>;
  readonly redirectUris: NonEmpty<HttpsUrl>;
}

export type StagingOAuthConfig =
  | {
      readonly kind: 'issuer';
      readonly issuerUrl: HttpsUrl;
      readonly discoveryUrl: HttpsUrl;
      readonly introspectUrl: HttpsUrl;
      readonly sessionUrl: HttpsUrl;
      readonly registeredFamilies: Readonly<Record<ManagedOAuthFamily, StagingIssuerFamilyRegistration>>;
    }
  | {
      readonly kind: 'client';
      readonly family: ManagedOAuthFamily;
      readonly clientId: OAuthClientId;
      readonly sourceId: string;
      readonly issuerUrl: HttpsUrl;
      readonly scope: 'app:identity';
      readonly pkceMethod: 'S256';
      readonly redirectUris: NonEmpty<HttpsUrl>;
      readonly verifyUrl?: HttpsUrl;
    }
  | {
      readonly kind: 'session-consumer';
      readonly issuerUrl: HttpsUrl;
      readonly verifierSeam: 'ZA01';
    };

export type StagingCorsPolicy =
  | {
      readonly kind: 'strict-allowlist';
      readonly allowedOrigins: NonEmpty<HttpsOrigin>;
      readonly allowCredentials: boolean;
    }
  | {
      readonly kind: 'same-site-and-public-read';
      readonly sameSiteApex: string;
      readonly allowedOrigins: NonEmpty<HttpsOrigin>;
      readonly publicReadWildcard: true;
      readonly allowCredentials: true;
    };

export interface StagingD1ChecklistEntry {
  readonly binding: BindingIdentifier;
  readonly databaseName: string;
  readonly migrationsDir?: string;
  readonly workerName?: WorkerName;
  readonly required: true;
}

export interface StagingR2ChecklistEntry {
  readonly binding: BindingIdentifier;
  readonly bucketName: R2BucketName;
  readonly workerName?: WorkerName;
  readonly required: true;
}

export interface StagingKvChecklistEntry {
  readonly binding: BindingIdentifier;
  readonly namespaceName: string;
  readonly workerName?: WorkerName;
  readonly required: true;
}

export interface StagingDurableObjectChecklistEntry {
  readonly binding: BindingIdentifier;
  readonly className: string;
  readonly workerName?: WorkerName;
  readonly required: true;
}

export interface StagingSecretChecklistEntry {
  readonly key: BindingIdentifier;
  readonly minLength: number;
  readonly required: boolean;
  readonly purpose: string;
}

export interface StagingResourceBindings {
  readonly d1: readonly StagingD1ChecklistEntry[];
  readonly r2: readonly StagingR2ChecklistEntry[];
  readonly kv: readonly StagingKvChecklistEntry[];
  readonly durableObjects: readonly StagingDurableObjectChecklistEntry[];
  readonly secrets: readonly StagingSecretChecklistEntry[];
  readonly forbiddenPlaintextVars: readonly string[];
}

export interface StagingRepoTopology {
  readonly repoId: StagingRepoId;
  readonly repoName: string;
  readonly primaryDomain: StagingDomain;
  readonly primaryOrigin: HttpsOrigin;
  readonly domains: NonEmpty<StagingDomain>;
  readonly origins: NonEmpty<HttpsOrigin>;
  readonly workers: NonEmpty<StagingWorkerSpec>;
  readonly oauth: StagingOAuthConfig;
  readonly cors: StagingCorsPolicy;
  readonly bindings: StagingResourceBindings;
  readonly requiredVars: Readonly<Record<string, string>>;
}

export interface StagingTopologyContract {
  readonly schemaVersion: typeof STAGING_TOPOLOGY_SCHEMA_VERSION;
  readonly environment: 'staging';
  readonly baseDomain: string;
  readonly ssoIssuerOrigin: HttpsOrigin;
  readonly ssoIssuerUrl: HttpsUrl;
  readonly repos: Readonly<Record<StagingRepoId, StagingRepoTopology>>;
}

export interface StagingTopologyArtifact extends StagingTopologyContract {
  readonly topologyDigest: Digest;
}

export type StagingTopologyAuditIssue =
  | {
      readonly kind: 'missing-binding';
      readonly repoId: StagingRepoId;
      readonly workerName?: WorkerName;
      readonly resourceType: 'd1' | 'r2' | 'kv' | 'durable-object' | 'secret';
      readonly key: string;
    }
  | {
      readonly kind: 'origin-mismatch';
      readonly repoId: StagingRepoId;
      readonly workerName?: WorkerName;
      readonly detail: string;
    }
  | {
      readonly kind: 'oauth-mismatch';
      readonly repoId: StagingRepoId;
      readonly workerName?: WorkerName;
      readonly detail: string;
    }
  | {
      readonly kind: 'forbidden-plaintext-var';
      readonly repoId: StagingRepoId;
      readonly workerName?: WorkerName;
      readonly key: string;
    }
  | {
      readonly kind: 'invalid-config';
      readonly repoId: StagingRepoId;
      readonly workerName?: WorkerName;
      readonly detail: string;
    };

export type StagingTopologyAuditVerdict =
  | {
      readonly kind: 'aligned';
      readonly repoId: StagingRepoId;
      readonly workerName: WorkerName;
      readonly origin: HttpsOrigin;
    }
  | {
      readonly kind: 'template-only';
      readonly repoId: StagingRepoId;
      readonly workerName: WorkerName;
      readonly origin: HttpsOrigin;
      readonly pendingPlaceholders: NonEmpty<string>;
    }
  | {
      readonly kind: 'drifted';
      readonly repoId: StagingRepoId;
      readonly workerName?: WorkerName;
      readonly issues: NonEmpty<StagingTopologyAuditIssue>;
    };

export interface StagingWorkerAuditResult {
  readonly repoId: StagingRepoId;
  readonly repoName: string;
  readonly workerName: WorkerName;
  readonly role: string;
  readonly configPath: string;
  readonly verdict: StagingTopologyAuditVerdict;
}

export interface StagingTopologyAuditCounts {
  readonly total: number;
  readonly aligned: number;
  readonly templateOnly: number;
  readonly drifted: number;
}

export function isStagingRepoId(input: unknown): input is StagingRepoId {
  return (
    input === 'core' ||
    input === 'auth' ||
    input === 'store' ||
    input === 'dsh' ||
    input === 'domon' ||
    input === 'gitcell' ||
    input === 'comfyui'
  );
}

export function isManagedOAuthFamily(input: unknown): input is ManagedOAuthFamily {
  return input === 'store' || input === 'dsh' || input === 'gitcell' || input === 'comfyui';
}

export function isStagingDomain(input: unknown): input is StagingDomain {
  return (
    typeof input === 'string' &&
    STAGING_DOMAIN_RE.test(input) &&
    !isForbiddenStagingHost(input)
  );
}

export function isOAuthClientId(input: unknown): input is OAuthClientId {
  return typeof input === 'string' && OAUTH_CLIENT_ID_RE.test(input);
}

function isDomainUnderApex(domain: string, baseDomain: string): boolean {
  return domain.endsWith(`.${baseDomain}`);
}

function parseUniqueNonEmptyHttpsOrigins(raw: unknown, where: string): NonEmpty<HttpsOrigin> {
  const arr = expectArray(raw, where);
  const seen = new Set<string>();
  const out: HttpsOrigin[] = [];
  for (const [idx, item] of arr.entries()) {
    if (!isHttpsOrigin(item)) {
      throw new ContractError(
        `${where}[${idx}]: expected non-loopback https origin without path/query, got ${fmt(item)}`,
      );
    }
    if (seen.has(item)) {
      throw new ContractError(`${where}[${idx}]: duplicate origin ${fmt(item)}`);
    }
    seen.add(item);
    out.push(item);
  }
  if (!isNonEmpty(out)) {
    throw new ContractError(`${where}: must declare at least one origin`);
  }
  return out;
}

function parseUniqueNonEmptyHttpsUrls(raw: unknown, where: string): NonEmpty<HttpsUrl> {
  const arr = expectArray(raw, where);
  const seen = new Set<string>();
  const out: HttpsUrl[] = [];
  for (const [idx, item] of arr.entries()) {
    if (!isHttpsUrl(item)) {
      throw new ContractError(`${where}[${idx}]: expected non-loopback https URL, got ${fmt(item)}`);
    }
    if (seen.has(item)) {
      throw new ContractError(`${where}[${idx}]: duplicate URL ${fmt(item)}`);
    }
    seen.add(item);
    out.push(item);
  }
  if (!isNonEmpty(out)) {
    throw new ContractError(`${where}: must declare at least one URL`);
  }
  return out;
}

function parseIssuerFamilyRegistration(
  raw: unknown,
  where: string,
): StagingIssuerFamilyRegistration {
  const obj = expectObject(raw, where);
  const sourcesEnvKey = obj['sourcesEnvKey'];
  if (!isBindingIdentifier(sourcesEnvKey)) {
    throw new ContractError(
      `${where}.sourcesEnvKey: expected UPPER_SNAKE_CASE identifier, got ${fmt(sourcesEnvKey)}`,
    );
  }
  const callbacksEnvKey = obj['callbacksEnvKey'];
  if (!isBindingIdentifier(callbacksEnvKey)) {
    throw new ContractError(
      `${where}.callbacksEnvKey: expected UPPER_SNAKE_CASE identifier, got ${fmt(callbacksEnvKey)}`,
    );
  }
  const rawSources = expectArray(obj['sourceIds'], `${where}.sourceIds`);
  const seenSources = new Set<string>();
  const sourceIds: string[] = [];
  for (const [idx, item] of rawSources.entries()) {
    const id = expectNonEmptyString(item, `${where}.sourceIds[${idx}]`);
    if (!OAUTH_SOURCE_ID_RE.test(id)) {
      throw new ContractError(
        `${where}.sourceIds[${idx}]: invalid OAuth sourceId ${fmt(id)}`,
      );
    }
    if (seenSources.has(id)) {
      throw new ContractError(`${where}.sourceIds[${idx}]: duplicate sourceId ${fmt(id)}`);
    }
    seenSources.add(id);
    sourceIds.push(id);
  }
  if (!isNonEmpty(sourceIds)) {
    throw new ContractError(`${where}.sourceIds: must list at least one sourceId`);
  }
  const redirectUris = parseUniqueNonEmptyHttpsUrls(obj['redirectUris'], `${where}.redirectUris`);
  return {
    sourcesEnvKey,
    callbacksEnvKey,
    sourceIds,
    redirectUris,
  };
}

function parseStagingOAuthConfig(args: {
  readonly raw: unknown;
  readonly repoId: StagingRepoId;
  readonly repoOrigins: NonEmpty<HttpsOrigin>;
  readonly rootIssuerOrigin: HttpsOrigin;
  readonly rootIssuerUrl: HttpsUrl;
  readonly where: string;
}): StagingOAuthConfig {
  const { raw, repoId, repoOrigins, rootIssuerOrigin, rootIssuerUrl, where } = args;
  const obj = expectObject(raw, where);
  const kind = obj['kind'];

  if (kind === 'issuer') {
    if (repoId !== 'auth') {
      throw new ContractError(`${where}.kind: only "auth" may declare kind "issuer"`);
    }
    const issuerUrl = obj['issuerUrl'];
    if (!isHttpsUrl(issuerUrl) || issuerUrl !== rootIssuerUrl) {
      throw new ContractError(
        `${where}.issuerUrl: must equal topology ssoIssuerUrl (${rootIssuerUrl}), got ${fmt(issuerUrl)}`,
      );
    }
    const discoveryUrl = obj['discoveryUrl'];
    if (!isHttpsUrl(discoveryUrl) || new URL(discoveryUrl).origin !== rootIssuerOrigin) {
      throw new ContractError(
        `${where}.discoveryUrl: expected https URL on ${rootIssuerOrigin}, got ${fmt(discoveryUrl)}`,
      );
    }
    const introspectUrl = obj['introspectUrl'];
    if (!isHttpsUrl(introspectUrl) || new URL(introspectUrl).origin !== rootIssuerOrigin) {
      throw new ContractError(
        `${where}.introspectUrl: expected https URL on ${rootIssuerOrigin}, got ${fmt(introspectUrl)}`,
      );
    }
    const sessionUrl = obj['sessionUrl'];
    if (!isHttpsUrl(sessionUrl) || new URL(sessionUrl).origin !== rootIssuerOrigin) {
      throw new ContractError(
        `${where}.sessionUrl: expected https URL on ${rootIssuerOrigin}, got ${fmt(sessionUrl)}`,
      );
    }
    const familiesObj = expectObject(obj['registeredFamilies'], `${where}.registeredFamilies`);
    for (const key of Object.getOwnPropertyNames(familiesObj)) {
      if (!isManagedOAuthFamily(key)) {
        throw new ContractError(
          `${where}.registeredFamilies: unknown managed OAuth family ${fmt(key)}`,
        );
      }
    }
    const registeredFamilies: Record<ManagedOAuthFamily, StagingIssuerFamilyRegistration> = {
      store: parseIssuerFamilyRegistration(
        familiesObj['store'],
        `${where}.registeredFamilies.store`,
      ),
      dsh: parseIssuerFamilyRegistration(
        familiesObj['dsh'],
        `${where}.registeredFamilies.dsh`,
      ),
      gitcell: parseIssuerFamilyRegistration(
        familiesObj['gitcell'],
        `${where}.registeredFamilies.gitcell`,
      ),
      comfyui: parseIssuerFamilyRegistration(
        familiesObj['comfyui'],
        `${where}.registeredFamilies.comfyui`,
      ),
    };
    return {
      kind: 'issuer',
      issuerUrl,
      discoveryUrl,
      introspectUrl,
      sessionUrl,
      registeredFamilies,
    };
  }

  if (kind === 'client') {
    const family = obj['family'];
    if (!isManagedOAuthFamily(family)) {
      throw new ContractError(`${where}.family: expected managed OAuth family, got ${fmt(family)}`);
    }
    if (family !== repoId) {
      throw new ContractError(
        `${where}.family: client family ${fmt(family)} must match repoId ${fmt(repoId)}`,
      );
    }
    const sourceId = expectNonEmptyString(obj['sourceId'], `${where}.sourceId`);
    if (!OAUTH_SOURCE_ID_RE.test(sourceId)) {
      throw new ContractError(`${where}.sourceId: invalid OAuth sourceId ${fmt(sourceId)}`);
    }
    const clientId = obj['clientId'];
    if (!isOAuthClientId(clientId) || clientId !== `${family}_${sourceId}`) {
      throw new ContractError(
        `${where}.clientId: expected "${family}_${sourceId}", got ${fmt(clientId)}`,
      );
    }
    const issuerUrl = obj['issuerUrl'];
    if (!isHttpsUrl(issuerUrl) || issuerUrl !== rootIssuerUrl) {
      throw new ContractError(
        `${where}.issuerUrl: must equal topology ssoIssuerUrl (${rootIssuerUrl}), got ${fmt(issuerUrl)}`,
      );
    }
    if (obj['scope'] !== 'app:identity') {
      throw new ContractError(`${where}.scope: expected "app:identity", got ${fmt(obj['scope'])}`);
    }
    if (obj['pkceMethod'] !== 'S256') {
      throw new ContractError(
        `${where}.pkceMethod: expected "S256", got ${fmt(obj['pkceMethod'])}`,
      );
    }
    const redirectUris = parseUniqueNonEmptyHttpsUrls(obj['redirectUris'], `${where}.redirectUris`);
    for (const [idx, uri] of redirectUris.entries()) {
      const uriOrigin = new URL(uri).origin;
      if (!repoOrigins.some((origin) => origin === uriOrigin)) {
        throw new ContractError(
          `${where}.redirectUris[${idx}]: origin ${fmt(uriOrigin)} is not owned by repo ${fmt(repoId)}`,
        );
      }
    }
    const rawVerifyUrl = obj['verifyUrl'];
    if (rawVerifyUrl !== undefined) {
      if (!isHttpsUrl(rawVerifyUrl) || new URL(rawVerifyUrl).origin !== rootIssuerOrigin) {
        throw new ContractError(
          `${where}.verifyUrl: expected https URL on ${rootIssuerOrigin}, got ${fmt(rawVerifyUrl)}`,
        );
      }
      return {
        kind: 'client',
        family,
        clientId,
        sourceId,
        issuerUrl,
        scope: 'app:identity',
        pkceMethod: 'S256',
        redirectUris,
        verifyUrl: rawVerifyUrl,
      };
    }
    return {
      kind: 'client',
      family,
      clientId,
      sourceId,
      issuerUrl,
      scope: 'app:identity',
      pkceMethod: 'S256',
      redirectUris,
    };
  }

  if (kind === 'session-consumer') {
    const issuerUrl = obj['issuerUrl'];
    if (!isHttpsUrl(issuerUrl) || issuerUrl !== rootIssuerUrl) {
      throw new ContractError(
        `${where}.issuerUrl: must equal topology ssoIssuerUrl (${rootIssuerUrl}), got ${fmt(issuerUrl)}`,
      );
    }
    if (obj['verifierSeam'] !== 'ZA01') {
      throw new ContractError(
        `${where}.verifierSeam: expected "ZA01", got ${fmt(obj['verifierSeam'])}`,
      );
    }
    return {
      kind: 'session-consumer',
      issuerUrl,
      verifierSeam: 'ZA01',
    };
  }

  throw new ContractError(
    `${where}.kind: expected "issuer", "client", or "session-consumer", got ${fmt(kind)}`,
  );
}

function parseStagingCorsPolicy(args: {
  readonly raw: unknown;
  readonly primaryOrigin: HttpsOrigin;
  readonly baseDomain: string;
  readonly where: string;
}): StagingCorsPolicy {
  const { raw, primaryOrigin, baseDomain, where } = args;
  const obj = expectObject(raw, where);
  const kind = obj['kind'];
  const allowedOrigins = parseUniqueNonEmptyHttpsOrigins(
    obj['allowedOrigins'],
    `${where}.allowedOrigins`,
  );
  if (!allowedOrigins.includes(primaryOrigin)) {
    throw new ContractError(
      `${where}.allowedOrigins: must include repo primaryOrigin ${fmt(primaryOrigin)}`,
    );
  }

  if (kind === 'strict-allowlist') {
    const allowCredentials = expectBoolean(obj['allowCredentials'], `${where}.allowCredentials`);
    return {
      kind: 'strict-allowlist',
      allowedOrigins,
      allowCredentials,
    };
  }

  if (kind === 'same-site-and-public-read') {
    const sameSiteApex = expectNonEmptyString(obj['sameSiteApex'], `${where}.sameSiteApex`);
    if (sameSiteApex !== baseDomain) {
      throw new ContractError(
        `${where}.sameSiteApex: expected ${fmt(baseDomain)}, got ${fmt(sameSiteApex)}`,
      );
    }
    if (obj['publicReadWildcard'] !== true) {
      throw new ContractError(
        `${where}.publicReadWildcard: expected true, got ${fmt(obj['publicReadWildcard'])}`,
      );
    }
    if (obj['allowCredentials'] !== true) {
      throw new ContractError(
        `${where}.allowCredentials: expected true, got ${fmt(obj['allowCredentials'])}`,
      );
    }
    for (const [idx, origin] of allowedOrigins.entries()) {
      const host = new URL(origin).hostname;
      if (host !== sameSiteApex && !isDomainUnderApex(host, sameSiteApex)) {
        throw new ContractError(
          `${where}.allowedOrigins[${idx}]: origin ${fmt(origin)} is outside sameSiteApex ${fmt(sameSiteApex)}`,
        );
      }
    }
    return {
      kind: 'same-site-and-public-read',
      sameSiteApex,
      allowedOrigins,
      publicReadWildcard: true,
      allowCredentials: true,
    };
  }

  throw new ContractError(
    `${where}.kind: expected "strict-allowlist" or "same-site-and-public-read", got ${fmt(kind)}`,
  );
}

function parseOptionalOwnerWorker(
  raw: unknown,
  knownWorkerNames: ReadonlySet<string>,
  where: string,
): WorkerName | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isWorkerName(raw) || !knownWorkerNames.has(raw)) {
    throw new ContractError(
      `${where}.workerName: expected one of [${[...knownWorkerNames].join(', ')}], got ${fmt(raw)}`,
    );
  }
  return raw;
}

function parseStagingResourceBindings(
  raw: unknown,
  knownWorkerNames: ReadonlySet<string>,
  where: string,
): StagingResourceBindings {
  const obj = expectObject(raw, where);
  const usedBindings = new Set<string>();

  const d1: StagingD1ChecklistEntry[] = [];
  for (const [idx, item] of expectArray(obj['d1'], `${where}.d1`).entries()) {
    const entryWhere = `${where}.d1[${idx}]`;
    const entry = expectObject(item, entryWhere);
    const binding = entry['binding'];
    if (!isBindingIdentifier(binding)) {
      throw new ContractError(
        `${entryWhere}.binding: expected UPPER_SNAKE_CASE identifier, got ${fmt(binding)}`,
      );
    }
    if (usedBindings.has(binding)) {
      throw new ContractError(`${entryWhere}.binding: duplicate binding ${fmt(binding)}`);
    }
    usedBindings.add(binding);
    const databaseName = expectNonEmptyString(entry['databaseName'], `${entryWhere}.databaseName`);
    if (!WORKER_NAME_RE.test(databaseName) || !databaseName.includes('staging')) {
      throw new ContractError(
        `${entryWhere}.databaseName: expected staging lowercase slug, got ${fmt(databaseName)}`,
      );
    }
    if (entry['required'] !== true) {
      throw new ContractError(`${entryWhere}.required: expected true`);
    }
    const workerName = parseOptionalOwnerWorker(entry['workerName'], knownWorkerNames, entryWhere);
    const rawMigrationsDir = entry['migrationsDir'];
    const migrationsDir =
      rawMigrationsDir !== undefined
        ? expectCanonicalRelativePath(rawMigrationsDir, `${entryWhere}.migrationsDir`, {
            forbidDevLocks: true,
          })
        : undefined;
    d1.push({
      binding,
      databaseName,
      ...(migrationsDir !== undefined ? { migrationsDir } : {}),
      ...(workerName !== undefined ? { workerName } : {}),
      required: true,
    });
  }

  const r2: StagingR2ChecklistEntry[] = [];
  for (const [idx, item] of expectArray(obj['r2'], `${where}.r2`).entries()) {
    const entryWhere = `${where}.r2[${idx}]`;
    const entry = expectObject(item, entryWhere);
    const binding = entry['binding'];
    if (!isBindingIdentifier(binding)) {
      throw new ContractError(
        `${entryWhere}.binding: expected UPPER_SNAKE_CASE identifier, got ${fmt(binding)}`,
      );
    }
    if (usedBindings.has(binding)) {
      throw new ContractError(`${entryWhere}.binding: duplicate binding ${fmt(binding)}`);
    }
    usedBindings.add(binding);
    const bucketName = entry['bucketName'];
    if (!isR2BucketName(bucketName) || !bucketName.includes('staging')) {
      throw new ContractError(
        `${entryWhere}.bucketName: expected staging R2 bucket name, got ${fmt(bucketName)}`,
      );
    }
    if (entry['required'] !== true) {
      throw new ContractError(`${entryWhere}.required: expected true`);
    }
    const workerName = parseOptionalOwnerWorker(entry['workerName'], knownWorkerNames, entryWhere);
    r2.push({
      binding,
      bucketName,
      ...(workerName !== undefined ? { workerName } : {}),
      required: true,
    });
  }

  const kv: StagingKvChecklistEntry[] = [];
  for (const [idx, item] of expectArray(obj['kv'], `${where}.kv`).entries()) {
    const entryWhere = `${where}.kv[${idx}]`;
    const entry = expectObject(item, entryWhere);
    const binding = entry['binding'];
    if (!isBindingIdentifier(binding)) {
      throw new ContractError(
        `${entryWhere}.binding: expected UPPER_SNAKE_CASE identifier, got ${fmt(binding)}`,
      );
    }
    if (usedBindings.has(binding)) {
      throw new ContractError(`${entryWhere}.binding: duplicate binding ${fmt(binding)}`);
    }
    usedBindings.add(binding);
    const namespaceName = expectNonEmptyString(
      entry['namespaceName'],
      `${entryWhere}.namespaceName`,
    );
    if (!WORKER_NAME_RE.test(namespaceName) || !namespaceName.includes('staging')) {
      throw new ContractError(
        `${entryWhere}.namespaceName: expected staging KV namespace slug, got ${fmt(namespaceName)}`,
      );
    }
    if (entry['required'] !== true) {
      throw new ContractError(`${entryWhere}.required: expected true`);
    }
    const workerName = parseOptionalOwnerWorker(entry['workerName'], knownWorkerNames, entryWhere);
    kv.push({
      binding,
      namespaceName,
      ...(workerName !== undefined ? { workerName } : {}),
      required: true,
    });
  }

  const durableObjects: StagingDurableObjectChecklistEntry[] = [];
  for (const [idx, item] of expectArray(
    obj['durableObjects'],
    `${where}.durableObjects`,
  ).entries()) {
    const entryWhere = `${where}.durableObjects[${idx}]`;
    const entry = expectObject(item, entryWhere);
    const binding = entry['binding'];
    if (!isBindingIdentifier(binding)) {
      throw new ContractError(
        `${entryWhere}.binding: expected UPPER_SNAKE_CASE identifier, got ${fmt(binding)}`,
      );
    }
    if (usedBindings.has(binding)) {
      throw new ContractError(`${entryWhere}.binding: duplicate binding ${fmt(binding)}`);
    }
    usedBindings.add(binding);
    const className = expectNonEmptyString(entry['className'], `${entryWhere}.className`);
    if (!CLASS_NAME_RE.test(className)) {
      throw new ContractError(
        `${entryWhere}.className: expected PascalCase Durable Object class name, got ${fmt(className)}`,
      );
    }
    if (entry['required'] !== true) {
      throw new ContractError(`${entryWhere}.required: expected true`);
    }
    const workerName = parseOptionalOwnerWorker(entry['workerName'], knownWorkerNames, entryWhere);
    durableObjects.push({
      binding,
      className,
      ...(workerName !== undefined ? { workerName } : {}),
      required: true,
    });
  }

  const seenSecrets = new Set<string>();
  const secrets: StagingSecretChecklistEntry[] = [];
  for (const [idx, item] of expectArray(obj['secrets'], `${where}.secrets`).entries()) {
    const entryWhere = `${where}.secrets[${idx}]`;
    const entry = expectObject(item, entryWhere);
    const key = entry['key'];
    if (!isBindingIdentifier(key)) {
      throw new ContractError(
        `${entryWhere}.key: expected UPPER_SNAKE_CASE secret key, got ${fmt(key)}`,
      );
    }
    if (seenSecrets.has(key)) {
      throw new ContractError(`${entryWhere}.key: duplicate secret key ${fmt(key)}`);
    }
    seenSecrets.add(key);
    const minLength = expectPositiveSafeInt(entry['minLength'], `${entryWhere}.minLength`);
    if (minLength < 3) {
      throw new ContractError(`${entryWhere}.minLength: must be >= 3, got ${String(minLength)}`);
    }
    const required = expectBoolean(entry['required'], `${entryWhere}.required`);
    const purpose = expectNonEmptyString(entry['purpose'], `${entryWhere}.purpose`);
    secrets.push({ key, minLength, required, purpose });
  }

  const seenForbidden = new Set<string>();
  const forbiddenPlaintextVars: string[] = [];
  for (const [idx, item] of expectArray(
    obj['forbiddenPlaintextVars'],
    `${where}.forbiddenPlaintextVars`,
  ).entries()) {
    const key = expectNonEmptyString(item, `${where}.forbiddenPlaintextVars[${idx}]`);
    if (!isBindingIdentifier(key)) {
      throw new ContractError(
        `${where}.forbiddenPlaintextVars[${idx}]: expected UPPER_SNAKE_CASE env key, got ${fmt(key)}`,
      );
    }
    if (seenForbidden.has(key)) {
      throw new ContractError(
        `${where}.forbiddenPlaintextVars[${idx}]: duplicate key ${fmt(key)}`,
      );
    }
    seenForbidden.add(key);
    forbiddenPlaintextVars.push(key);
  }

  return {
    d1,
    r2,
    kv,
    durableObjects,
    secrets,
    forbiddenPlaintextVars,
  };
}

function parseStagingRepoTopology(args: {
  readonly raw: unknown;
  readonly expectedRepoId: StagingRepoId;
  readonly baseDomain: string;
  readonly rootIssuerOrigin: HttpsOrigin;
  readonly rootIssuerUrl: HttpsUrl;
  readonly where: string;
}): StagingRepoTopology {
  const { raw, expectedRepoId, baseDomain, rootIssuerOrigin, rootIssuerUrl, where } = args;
  const obj = expectObject(raw, where);
  const repoId = obj['repoId'];
  if (!isStagingRepoId(repoId) || repoId !== expectedRepoId) {
    throw new ContractError(
      `${where}.repoId: expected ${fmt(expectedRepoId)}, got ${fmt(repoId)}`,
    );
  }
  const repoName = expectNonEmptyString(obj['repoName'], `${where}.repoName`);

  const rawDomains = expectArray(obj['domains'], `${where}.domains`);
  const seenDomains = new Set<string>();
  const domains: StagingDomain[] = [];
  for (const [idx, item] of rawDomains.entries()) {
    if (!isStagingDomain(item) || !isDomainUnderApex(item, baseDomain)) {
      throw new ContractError(
        `${where}.domains[${idx}]: expected staging domain under .${baseDomain}, got ${fmt(item)}`,
      );
    }
    if (seenDomains.has(item)) {
      throw new ContractError(`${where}.domains[${idx}]: duplicate domain ${fmt(item)}`);
    }
    seenDomains.add(item);
    domains.push(item);
  }
  if (!isNonEmpty(domains)) {
    throw new ContractError(`${where}.domains: must declare at least one staging domain`);
  }

  const origins = parseUniqueNonEmptyHttpsOrigins(obj['origins'], `${where}.origins`);
  if (origins.length !== domains.length) {
    throw new ContractError(
      `${where}.origins: length (${String(origins.length)}) must match domains length (${String(domains.length)})`,
    );
  }
  for (const [idx, domain] of domains.entries()) {
    const expectedOrigin = `https://${domain}`;
    if (origins[idx] !== expectedOrigin) {
      throw new ContractError(
        `${where}.origins[${idx}]: expected ${fmt(expectedOrigin)}, got ${fmt(origins[idx])}`,
      );
    }
  }

  const primaryDomain = obj['primaryDomain'];
  if (!isStagingDomain(primaryDomain) || primaryDomain !== domains[0]) {
    throw new ContractError(
      `${where}.primaryDomain: must match domains[0] (${domains[0]}), got ${fmt(primaryDomain)}`,
    );
  }
  const primaryOrigin = obj['primaryOrigin'];
  if (!isHttpsOrigin(primaryOrigin) || primaryOrigin !== origins[0]) {
    throw new ContractError(
      `${where}.primaryOrigin: must match origins[0] (${origins[0]}), got ${fmt(primaryOrigin)}`,
    );
  }

  const rawWorkers = expectArray(obj['workers'], `${where}.workers`);
  const workers: StagingWorkerSpec[] = [];
  for (const [idx, item] of rawWorkers.entries()) {
    const workerWhere = `${where}.workers[${idx}]`;
    const workerObj = expectObject(item, workerWhere);
    const name = workerObj['name'];
    if (!isWorkerName(name) || !name.includes('staging')) {
      throw new ContractError(
        `${workerWhere}.name: expected staging WorkerName containing "staging", got ${fmt(name)}`,
      );
    }
    const configPath = expectCanonicalRelativePath(
      workerObj['configPath'],
      `${workerWhere}.configPath`,
      { forbidDevLocks: true },
    );
    const domain = workerObj['domain'];
    if (!isStagingDomain(domain) || !seenDomains.has(domain)) {
      throw new ContractError(
        `${workerWhere}.domain: must be one of repo domains, got ${fmt(domain)}`,
      );
    }
    const origin = workerObj['origin'];
    if (!isHttpsOrigin(origin) || origin !== `https://${domain}`) {
      throw new ContractError(
        `${workerWhere}.origin: expected "https://${domain}", got ${fmt(origin)}`,
      );
    }
    const role = expectNonEmptyString(workerObj['role'], `${workerWhere}.role`);
    workers.push({ name, configPath, domain, origin, role });
  }
  if (!isNonEmpty(workers)) {
    throw new ContractError(`${where}.workers: must declare at least one staging worker`);
  }

  const oauth = parseStagingOAuthConfig({
    raw: obj['oauth'],
    repoId,
    repoOrigins: origins,
    rootIssuerOrigin,
    rootIssuerUrl,
    where: `${where}.oauth`,
  });
  const cors = parseStagingCorsPolicy({
    raw: obj['cors'],
    primaryOrigin,
    baseDomain,
    where: `${where}.cors`,
  });
  const knownWorkerNames = new Set(workers.map((worker) => worker.name));
  const bindings = parseStagingResourceBindings(
    obj['bindings'],
    knownWorkerNames,
    `${where}.bindings`,
  );

  const requiredVarsObj = expectObject(obj['requiredVars'], `${where}.requiredVars`);
  const secretKeySet = new Set(bindings.secrets.map((entry) => entry.key));
  const forbiddenVarSet = new Set(bindings.forbiddenPlaintextVars);
  const requiredVars: Record<string, string> = {};
  for (const [key, value] of Object.entries(requiredVarsObj)) {
    if (!isBindingIdentifier(key)) {
      throw new ContractError(
        `${where}.requiredVars.${key}: expected UPPER_SNAKE_CASE env var key`,
      );
    }
    if (
      FORBIDDEN_PLAINTEXT_VAR_KEY_RE.test(key) ||
      secretKeySet.has(key) ||
      forbiddenVarSet.has(key)
    ) {
      throw new ContractError(
        `${where}.requiredVars.${key}: secret or forbidden key cannot be declared in requiredVars`,
      );
    }
    requiredVars[key] = expectString(value, `${where}.requiredVars.${key}`);
  }

  return {
    repoId,
    repoName,
    primaryDomain,
    primaryOrigin,
    domains,
    origins,
    workers,
    oauth,
    cors,
    bindings,
    requiredVars,
  };
}

export function computeStagingTopologyDigest(topology: StagingTopologyContract): Digest {
  return digestOfJson({
    schemaVersion: topology.schemaVersion,
    environment: topology.environment,
    baseDomain: topology.baseDomain,
    ssoIssuerOrigin: topology.ssoIssuerOrigin,
    ssoIssuerUrl: topology.ssoIssuerUrl,
    repos: topology.repos,
  });
}

const ALLOWED_TOPOLOGY_ROOT_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'environment',
  'baseDomain',
  'ssoIssuerOrigin',
  'ssoIssuerUrl',
  'repos',
  'topologyDigest',
]);

/**
 * Verify a topology contract against a consumer-pinned digest. The digest chain
 * proves internal consistency; the pin proves the artifact is THE topology the
 * consumer was built against (drift = a different, self-consistent artifact).
 */
export function verifyStagingTopologyDigest(
  topology: StagingTopologyContract,
  expectedDigest: Digest,
): Digest {
  const computedDigest = computeStagingTopologyDigest(topology);
  if (computedDigest !== expectedDigest) {
    throw new ContractError(
      `stagingTopology.topologyDigest: pinned digest mismatch (expected ${expectedDigest}, computed ${computedDigest})`,
    );
  }
  return computedDigest;
}

export function parseStagingTopology(
  input: unknown,
  where = 'stagingTopology',
): StagingTopologyContract {
  const root = expectObject(input, where);
  for (const key of Object.getOwnPropertyNames(root)) {
    if (!ALLOWED_TOPOLOGY_ROOT_KEYS.has(key)) {
      throw new ContractError(
        `${where}.${key}: unknown topology key (allowed: schemaVersion, environment, baseDomain, ssoIssuerOrigin, ssoIssuerUrl, repos, topologyDigest)`,
      );
    }
  }
  if (root['schemaVersion'] !== STAGING_TOPOLOGY_SCHEMA_VERSION) {
    throw new ContractError(
      `${where}.schemaVersion: expected ${String(STAGING_TOPOLOGY_SCHEMA_VERSION)}, got ${fmt(root['schemaVersion'])}`,
    );
  }
  if (root['environment'] !== 'staging') {
    throw new ContractError(
      `${where}.environment: expected "staging", got ${fmt(root['environment'])}`,
    );
  }
  const baseDomain = expectNonEmptyString(root['baseDomain'], `${where}.baseDomain`);
  if (!APEX_DOMAIN_RE.test(baseDomain) || isForbiddenStagingHost(baseDomain)) {
    throw new ContractError(
      `${where}.baseDomain: expected non-loopback apex domain, got ${fmt(baseDomain)}`,
    );
  }
  const ssoIssuerOrigin = root['ssoIssuerOrigin'];
  if (
    !isHttpsOrigin(ssoIssuerOrigin) ||
    !isDomainUnderApex(new URL(ssoIssuerOrigin).hostname, baseDomain)
  ) {
    throw new ContractError(
      `${where}.ssoIssuerOrigin: expected https origin under .${baseDomain}, got ${fmt(ssoIssuerOrigin)}`,
    );
  }
  const ssoIssuerUrl = root['ssoIssuerUrl'];
  if (!isHttpsUrl(ssoIssuerUrl)) {
    throw new ContractError(
      `${where}.ssoIssuerUrl: expected non-loopback https URL, got ${fmt(ssoIssuerUrl)}`,
    );
  }
  const parsedIssuerUrl = new URL(ssoIssuerUrl);
  if (parsedIssuerUrl.origin !== ssoIssuerOrigin || parsedIssuerUrl.pathname !== '/api/auth') {
    throw new ContractError(
      `${where}.ssoIssuerUrl: expected "${ssoIssuerOrigin}/api/auth", got ${fmt(ssoIssuerUrl)}`,
    );
  }

  const reposObj = expectObject(root['repos'], `${where}.repos`);
  for (const key of Object.getOwnPropertyNames(reposObj)) {
    if (!isStagingRepoId(key)) {
      throw new ContractError(`${where}.repos: unknown repoId ${fmt(key)}`);
    }
  }

  const parseRepo = (repoId: StagingRepoId): StagingRepoTopology =>
    parseStagingRepoTopology({
      raw: reposObj[repoId],
      expectedRepoId: repoId,
      baseDomain,
      rootIssuerOrigin: ssoIssuerOrigin,
      rootIssuerUrl: ssoIssuerUrl,
      where: `${where}.repos.${repoId}`,
    });

  const repos: Record<StagingRepoId, StagingRepoTopology> = {
    core: parseRepo('core'),
    auth: parseRepo('auth'),
    store: parseRepo('store'),
    dsh: parseRepo('dsh'),
    domon: parseRepo('domon'),
    gitcell: parseRepo('gitcell'),
    comfyui: parseRepo('comfyui'),
  };

  const seenDomains = new Map<string, StagingRepoId>();
  const seenWorkers = new Map<string, StagingRepoId>();
  const allKnownOrigins = new Set<string>();

  for (const repoId of STAGING_REPO_IDS) {
    const repo = repos[repoId];
    for (const domain of repo.domains) {
      const existing = seenDomains.get(domain);
      if (existing !== undefined) {
        throw new ContractError(
          `${where}.repos.${repoId}.domains: domain ${fmt(domain)} already owned by ${fmt(existing)}`,
        );
      }
      seenDomains.set(domain, repoId);
    }
    for (const origin of repo.origins) {
      allKnownOrigins.add(origin);
    }
    for (const worker of repo.workers) {
      const existing = seenWorkers.get(worker.name);
      if (existing !== undefined) {
        throw new ContractError(
          `${where}.repos.${repoId}.workers: worker ${fmt(worker.name)} already owned by ${fmt(existing)}`,
        );
      }
      seenWorkers.set(worker.name, repoId);
    }
  }

  const authOAuth = repos.auth.oauth;
  if (authOAuth.kind !== 'issuer') {
    throw new ContractError(`${where}.repos.auth.oauth: auth must be the staging OAuth issuer`);
  }
  if (!repos.auth.origins.includes(ssoIssuerOrigin)) {
    throw new ContractError(
      `${where}.repos.auth.origins: must own ssoIssuerOrigin ${fmt(ssoIssuerOrigin)}`,
    );
  }

  const seenRegisteredRedirectUris = new Map<string, ManagedOAuthFamily>();
  for (const family of MANAGED_OAUTH_FAMILIES) {
    const reg = authOAuth.registeredFamilies[family];
    const familyRepo = repos[family];
    for (const uri of reg.redirectUris) {
      const previousFamily = seenRegisteredRedirectUris.get(uri);
      if (previousFamily !== undefined) {
        throw new ContractError(
          `${where}.repos.auth.oauth.registeredFamilies.${family}: redirectUri ${fmt(uri)} collides with family ${fmt(previousFamily)}`,
        );
      }
      seenRegisteredRedirectUris.set(uri, family);
      const uriOrigin = new URL(uri).origin;
      const ownedByFamily = familyRepo.origins.some((origin) => origin === uriOrigin);
      const ownedByDomonSite =
        family === 'dsh' && repos.domon.origins.some((origin) => origin === uriOrigin);
      if (!ownedByFamily && !ownedByDomonSite) {
        throw new ContractError(
          `${where}.repos.auth.oauth.registeredFamilies.${family}: redirectUri ${fmt(uri)} origin is not owned by ${fmt(family)}`,
        );
      }
    }
  }

  for (const repoId of STAGING_REPO_IDS) {
    const repo = repos[repoId];
    for (const origin of repo.cors.allowedOrigins) {
      if (!allKnownOrigins.has(origin)) {
        throw new ContractError(
          `${where}.repos.${repoId}.cors.allowedOrigins: unknown staging origin ${fmt(origin)}`,
        );
      }
    }

    const oauth = repo.oauth;
    switch (oauth.kind) {
      case 'issuer':
        break;
      case 'session-consumer':
        break;
      case 'client': {
        const reg = authOAuth.registeredFamilies[oauth.family];
        if (!reg.sourceIds.includes(oauth.sourceId)) {
          throw new ContractError(
            `${where}.repos.${repoId}.oauth.sourceId: ${fmt(oauth.sourceId)} is not registered on auth issuer`,
          );
        }
        for (const uri of oauth.redirectUris) {
          if (!reg.redirectUris.includes(uri)) {
            throw new ContractError(
              `${where}.repos.${repoId}.oauth.redirectUris: ${fmt(uri)} is not registered on auth issuer`,
            );
          }
        }
        break;
      }
      default: {
        const _exhaustive: never = oauth;
        return _exhaustive;
      }
    }
  }

  const contract: StagingTopologyContract = {
    schemaVersion: STAGING_TOPOLOGY_SCHEMA_VERSION,
    environment: 'staging',
    baseDomain,
    ssoIssuerOrigin,
    ssoIssuerUrl,
    repos,
  };

  if (root['topologyDigest'] !== undefined) {
    const declaredDigest = expectDigest(root['topologyDigest'], `${where}.topologyDigest`);
    const computedDigest = computeStagingTopologyDigest(contract);
    if (declaredDigest !== computedDigest) {
      throw new ContractError(
        `${where}.topologyDigest: expected ${computedDigest}, got ${declaredDigest}`,
      );
    }
  }

  return contract;
}

export function safeParseStagingTopology(
  input: unknown,
  where = 'stagingTopology',
): StagingParseResult<StagingTopologyContract> {
  try {
    return { ok: true, value: parseStagingTopology(input, where) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ContractError ? err : new ContractError(String(err)),
    };
  }
}

export function buildStagingTopologyArtifact(
  topology: StagingTopologyContract = DEFAULT_STAGING_TOPOLOGY,
): StagingTopologyArtifact {
  return {
    ...structuredClone(topology),
    topologyDigest: computeStagingTopologyDigest(topology),
  };
}

export function parseStagingTopologyArtifact(
  input: unknown,
  where = 'stagingTopologyArtifact',
): StagingTopologyArtifact {
  const root = expectObject(input, where);
  const declaredDigest = expectDigest(root['topologyDigest'], `${where}.topologyDigest`);
  const contract = parseStagingTopology(root, where);
  return {
    ...contract,
    topologyDigest: declaredDigest,
  };
}

export function safeParseStagingTopologyArtifact(
  input: unknown,
  where = 'stagingTopologyArtifact',
): StagingParseResult<StagingTopologyArtifact> {
  try {
    return { ok: true, value: parseStagingTopologyArtifact(input, where) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ContractError ? err : new ContractError(String(err)),
    };
  }
}

export function loadStagingTopologyArtifact(
  filePath: string,
  options?: { readonly expectedDigest?: Digest },
): StagingTopologyArtifact {
  let fileStat;
  try {
    fileStat = lstatSync(filePath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`stagingTopologyArtifact: cannot read ${filePath}: ${detail}`);
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new ContractError(`stagingTopologyArtifact: ${filePath} must be a regular non-symlink file`);
  }
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`stagingTopologyArtifact: cannot read ${filePath}: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = parseSafeJson(rawText);
  } catch (err) {
    if (forbiddenJsonKeyOf(err)) {
      throw new ContractError(`${filePath}${err.path}: forbidden object key "${err.key}" (prototype pollution)`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`${filePath}: invalid JSON syntax: ${detail}`);
  }
  const artifact = parseStagingTopologyArtifact(parsed, filePath);
  if (options?.expectedDigest !== undefined) {
    verifyStagingTopologyDigest(artifact, options.expectedDigest);
  }
  return artifact;
}

export function safeLoadStagingTopologyArtifact(
  filePath: string,
  options?: { readonly expectedDigest?: Digest },
): StagingParseResult<StagingTopologyArtifact> {
  try {
    return { ok: true, value: loadStagingTopologyArtifact(filePath, options) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ContractError ? err : new ContractError(String(err)),
    };
  }
}

export const DEFAULT_STAGING_TOPOLOGY: StagingTopologyContract = parseStagingTopology(
  {
    schemaVersion: 1,
    environment: 'staging',
    baseDomain: STAGING_BASE_DOMAIN,
    ssoIssuerOrigin: 'https://staging-auth.aiapp.run',
    ssoIssuerUrl: 'https://staging-auth.aiapp.run/api/auth',
    repos: {
      core: {
        repoId: 'core',
        repoName: 'aiapp-core',
        primaryDomain: 'staging.aiapp.run',
        primaryOrigin: 'https://staging.aiapp.run',
        domains: ['staging.aiapp.run'],
        origins: ['https://staging.aiapp.run'],
        workers: [
          {
            name: 'aiapp-core-staging',
            configPath: 'config/wrangler-staging.jsonc',
            domain: 'staging.aiapp.run',
            origin: 'https://staging.aiapp.run',
            role: 'catalog-and-host-dispatch',
          },
        ],
        oauth: {
          kind: 'session-consumer',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          verifierSeam: 'ZA01',
        },
        cors: {
          kind: 'strict-allowlist',
          allowedOrigins: ['https://staging.aiapp.run'],
          allowCredentials: true,
        },
        bindings: {
          d1: [
            {
              binding: 'CATALOG_DB',
              databaseName: 'aiapp-core-catalog-staging',
              migrationsDir: 'db/migrations',
              required: true,
            },
          ],
          r2: [
            {
              binding: 'ARTIFACTS_BUCKET',
              bucketName: 'aiapp-core-artifacts-staging',
              required: true,
            },
          ],
          kv: [],
          durableObjects: [],
          secrets: [
            {
              key: 'AIAPP_SESSION_SECRET',
              minLength: 16,
              required: true,
              purpose: 'Signs and verifies fallback core session tokens',
            },
            {
              key: 'STORE_PUBLISH_IDENTITY',
              minLength: 3,
              required: true,
              purpose: 'Publisher identity for store-publish/1 admission',
            },
            {
              key: 'STORE_PUBLISH_TOKEN',
              minLength: 16,
              required: true,
              purpose: 'Shared authentication token for store-publish/1 admission',
            },
          ],
          forbiddenPlaintextVars: [
            'AIAPP_SESSION_SECRET',
            'STORE_PUBLISH_TOKEN',
            'CLOUDFLARE_API_TOKEN',
          ],
        },
        requiredVars: {
          AIAPP_ENV: 'staging',
          AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
          AIAPP_RELEASE_CATALOG_MODE: 'read-only',
          AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
        },
      },
      store: {
        repoId: 'store',
        repoName: 'aiapp-store',
        primaryDomain: 'staging-store.aiapp.run',
        primaryOrigin: 'https://staging-store.aiapp.run',
        domains: ['staging-store.aiapp.run'],
        origins: ['https://staging-store.aiapp.run'],
        workers: [
          {
            name: 'aiapp-store-worker-staging',
            configPath: 'packages/store-worker/wrangler.jsonc',
            domain: 'staging-store.aiapp.run',
            origin: 'https://staging-store.aiapp.run',
            role: 'store-catalog-and-sso-worker',
          },
        ],
        oauth: {
          kind: 'client',
          family: 'store',
          clientId: 'store_domon-store',
          sourceId: 'domon-store',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          scope: 'app:identity',
          pkceMethod: 'S256',
          redirectUris: ['https://staging-store.aiapp.run/auth/callback'],
        },
        cors: {
          kind: 'same-site-and-public-read',
          sameSiteApex: STAGING_BASE_DOMAIN,
          allowedOrigins: [
            'https://staging-store.aiapp.run',
            'https://staging-dsh.aiapp.run',
            'https://staging-domon.aiapp.run',
            'https://staging-git.aiapp.run',
            'https://staging-comfyui.aiapp.run',
          ],
          publicReadWildcard: true,
          allowCredentials: true,
        },
        bindings: {
          d1: [
            {
              binding: 'DATABASE',
              databaseName: 'aiapp-store-db-staging',
              migrationsDir: 'packages/store-worker/src',
              required: true,
            },
          ],
          r2: [
            {
              binding: 'BUNDLE_ARTIFACTS',
              bucketName: 'aiapp-store-bundles-staging',
              required: true,
            },
          ],
          kv: [],
          durableObjects: [],
          secrets: [
            {
              key: 'STORE_SSO_CLIENT_SECRET',
              minLength: 16,
              required: true,
              purpose: 'OAuth2 client_secret_post credential and AES-GCM transaction key',
            },
            {
              key: 'STORE_REPORT_IP_SALT',
              minLength: 16,
              required: true,
              purpose: 'Salts anonymous report source IP hashes',
            },
            {
              key: 'STORE_REVIEWER_SUBJECTS',
              minLength: 3,
              required: false,
              purpose: 'Comma-separated SSO reviewer subjects (empty fails closed)',
            },
            {
              key: 'CORE_PUBLISH_APP_SECRETS_JSON',
              minLength: 16,
              required: false,
              purpose: 'Per-app store-publish/1 credentials map when core publish bridge is active',
            },
            {
              key: 'STORE_BILLING_WEBHOOK_SECRET',
              minLength: 16,
              required: false,
              purpose: 'HMAC-SHA256 secret for signed POST /api/webhooks/billing-sale creator sale events',
            },
          ],
          forbiddenPlaintextVars: [
            'DOMON_SSO_ISSUER',
            'DOMON_SSO_CLIENT_ID',
            'DOMON_SSO_CLIENT_SECRET',
            'STORE_LOCAL_REGISTRATION_ENABLED',
            'STORE_LOCAL_PASSWORD_LOGIN_ENABLED',
            'STORE_PILOT_ALLOW_LOOPBACK_ISSUER',
          ],
        },
        requiredVars: {
          SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          STORE_SSO_CLIENT_ID: 'store_domon-store',
          STORE_SESSION_TTL_SECONDS: '604800',
        },
      },
      dsh: {
        repoId: 'dsh',
        repoName: 'aiapp-dsh',
        primaryDomain: 'staging-dsh.aiapp.run',
        primaryOrigin: 'https://staging-dsh.aiapp.run',
        domains: ['staging-dsh.aiapp.run'],
        origins: ['https://staging-dsh.aiapp.run'],
        workers: [
          {
            name: 'aiapp-dsh-staging',
            configPath: 'apps/dsh-site/wrangler.jsonc',
            domain: 'staging-dsh.aiapp.run',
            origin: 'https://staging-dsh.aiapp.run',
            role: 'neutral-dsh-host-worker',
          },
        ],
        oauth: {
          kind: 'client',
          family: 'dsh',
          clientId: 'dsh_domon-dsh',
          sourceId: 'domon-dsh',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          scope: 'app:identity',
          pkceMethod: 'S256',
          redirectUris: ['https://staging-dsh.aiapp.run/auth/callback'],
          verifyUrl: 'https://staging-auth.aiapp.run/api/auth/get-session',
        },
        cors: {
          kind: 'strict-allowlist',
          allowedOrigins: ['https://staging-dsh.aiapp.run'],
          allowCredentials: true,
        },
        bindings: {
          d1: [],
          r2: [],
          kv: [
            {
              binding: 'DSH_DRAFTS_KV',
              namespaceName: 'aiapp-dsh-drafts-staging',
              required: true,
            },
          ],
          durableObjects: [],
          secrets: [
            {
              key: 'DSH_SSO_CLIENT_SECRET',
              minLength: 16,
              required: false,
              purpose: 'Managed OAuth2 client secret when OAuth callback exchange runs on DSH',
            },
          ],
          forbiddenPlaintextVars: ['DSH_SSO_CLIENT_SECRET'],
        },
        requiredVars: {
          DSH_ENVIRONMENT: 'staging',
          DSH_APP_ID: 'aiapp-dsh',
          DSH_SSO_VERIFY_URL: 'https://staging-auth.aiapp.run/api/auth/get-session',
          DSH_SSO_COOKIE_NAME: 'dsh_session',
          DSH_SSO_HEADER_NAME: 'authorization',
          DSH_SSO_TIMEOUT_MS: '3000',
          DSH_ALLOWED_ORIGINS: 'https://staging-dsh.aiapp.run',
        },
      },
      auth: {
        repoId: 'auth',
        repoName: 'aiapp-auth',
        primaryDomain: 'staging-auth.aiapp.run',
        primaryOrigin: 'https://staging-auth.aiapp.run',
        domains: ['staging-auth.aiapp.run'],
        origins: ['https://staging-auth.aiapp.run'],
        workers: [
          {
            name: 'aiapp-auth-staging',
            configPath: 'packages/auth-worker/wrangler.jsonc',
            domain: 'staging-auth.aiapp.run',
            origin: 'https://staging-auth.aiapp.run',
            role: 'oauth2-pkce-sso-issuer',
          },
        ],
        oauth: {
          kind: 'issuer',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          discoveryUrl: 'https://staging-auth.aiapp.run/.well-known/oauth-authorization-server/api/auth',
          introspectUrl: 'https://staging-auth.aiapp.run/api/auth/oauth2/introspect',
          sessionUrl: 'https://staging-auth.aiapp.run/api/auth/get-session',
          registeredFamilies: {
            store: {
              sourcesEnvKey: 'STORE_OAUTH_CLIENT_SOURCES',
              callbacksEnvKey: 'STORE_OAUTH_CALLBACKS',
              sourceIds: ['domon-store'],
              redirectUris: ['https://staging-store.aiapp.run/auth/callback'],
            },
            dsh: {
              sourcesEnvKey: 'DSH_OAUTH_CLIENT_SOURCES',
              callbacksEnvKey: 'DSH_OAUTH_CALLBACKS',
              sourceIds: ['domon-dsh', 'aiapp-dsh'],
              redirectUris: [
                'https://staging-dsh.aiapp.run/auth/callback',
                'https://staging-domon.aiapp.run/auth/callback',
              ],
            },
            gitcell: {
              sourcesEnvKey: 'GITCELL_OAUTH_CLIENT_SOURCES',
              callbacksEnvKey: 'GITCELL_OAUTH_CALLBACKS',
              sourceIds: ['domon-git'],
              redirectUris: ['https://staging-git.aiapp.run/user/oauth2/domon-git/callback'],
            },
            comfyui: {
              sourcesEnvKey: 'COMFYUI_OAUTH_CLIENT_SOURCES',
              callbacksEnvKey: 'COMFYUI_OAUTH_CALLBACKS',
              sourceIds: ['domon-comfyui'],
              redirectUris: ['https://staging-comfyui.aiapp.run/auth/callback'],
            },
          },
        },
        cors: {
          kind: 'strict-allowlist',
          allowedOrigins: ['https://staging-auth.aiapp.run', 'https://staging-domon.aiapp.run'],
          allowCredentials: true,
        },
        bindings: {
          d1: [
            {
              binding: 'DATABASE',
              databaseName: 'aiapp-auth-db-staging',
              migrationsDir: 'drizzle',
              workerName: 'aiapp-auth-staging',
              required: true,
            },
          ],
          r2: [],
          kv: [
            {
              binding: 'KV',
              namespaceName: 'aiapp-auth-kv-staging',
              workerName: 'aiapp-auth-staging',
              required: true,
            },
          ],
          durableObjects: [],
          secrets: [
            {
              key: 'BETTER_AUTH_SECRET',
              minLength: 32,
              required: true,
              purpose: 'Signs session JWTs, CSRF tokens, and encrypts managed OAuth client secrets',
            },
          ],
          forbiddenPlaintextVars: ['BETTER_AUTH_SECRET'],
        },
        requiredVars: {
          PUBLIC_BASE_URL: 'https://staging-auth.aiapp.run',
          APP_SSO_ENABLED: '1',
          STORE_OAUTH_CLIENT_SOURCES: 'domon-store',
          STORE_OAUTH_CALLBACKS: 'https://staging-store.aiapp.run/auth/callback',
          DSH_OAUTH_CLIENT_SOURCES: 'domon-dsh,aiapp-dsh',
          DSH_OAUTH_CALLBACKS:
            'https://staging-dsh.aiapp.run/auth/callback,https://staging-domon.aiapp.run/auth/callback',
          GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
          GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
          COMFYUI_OAUTH_CLIENT_SOURCES: 'domon-comfyui',
          COMFYUI_OAUTH_CALLBACKS: 'https://staging-comfyui.aiapp.run/auth/callback',
        },
      },
      domon: {
        repoId: 'domon',
        repoName: 'aiapp-domon',
        primaryDomain: 'staging-domon.aiapp.run',
        primaryOrigin: 'https://staging-domon.aiapp.run',
        domains: ['staging-domon.aiapp.run'],
        origins: ['https://staging-domon.aiapp.run'],
        workers: [
          {
            name: 'domon-site-staging',
            configPath: 'apps/domon-site/wrangler.jsonc',
            domain: 'staging-domon.aiapp.run',
            origin: 'https://staging-domon.aiapp.run',
            role: 'domon-brand-workspace-site',
          },
        ],
        oauth: {
          kind: 'session-consumer',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          verifierSeam: 'ZA01',
        },
        cors: {
          kind: 'strict-allowlist',
          allowedOrigins: ['https://staging-domon.aiapp.run', 'https://staging-auth.aiapp.run'],
          allowCredentials: true,
        },
        bindings: {
          d1: [
            {
              binding: 'SESSION_DB',
              databaseName: 'domon-site-db-staging',
              workerName: 'domon-site-staging',
              required: true,
            },
          ],
          r2: [],
          kv: [],
          durableObjects: [],
          secrets: [
            {
              key: 'DOMON_STORE_BILLING_WEBHOOK_SECRET',
              minLength: 16,
              required: false,
              purpose: 'HMAC-SHA256 secret used by POST /api/billing/store-purchases to sign Store billing-sale webhooks',
            },
          ],
          forbiddenPlaintextVars: [],
        },
        requiredVars: {
          APP_ID: 'domon-site',
          ENVIRONMENT: 'staging',
          PUBLIC_BASE_URL: 'https://staging-domon.aiapp.run',
          AIAPP_AUTH_ISSUER: 'https://staging-auth.aiapp.run',
        },
      },
      gitcell: {
        repoId: 'gitcell',
        repoName: 'aiapp-gitcell',
        primaryDomain: 'staging-git.aiapp.run',
        primaryOrigin: 'https://staging-git.aiapp.run',
        domains: ['staging-git.aiapp.run'],
        origins: ['https://staging-git.aiapp.run'],
        workers: [
          {
            name: 'gitcell-staging',
            configPath: 'apps/worker/wrangler.jsonc',
            domain: 'staging-git.aiapp.run',
            origin: 'https://staging-git.aiapp.run',
            role: 'repocell-git-host-worker',
          },
        ],
        oauth: {
          kind: 'client',
          family: 'gitcell',
          clientId: 'gitcell_domon-git',
          sourceId: 'domon-git',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          scope: 'app:identity',
          pkceMethod: 'S256',
          redirectUris: ['https://staging-git.aiapp.run/user/oauth2/domon-git/callback'],
          verifyUrl: 'https://staging-auth.aiapp.run/api/auth/oauth2/introspect',
        },
        cors: {
          kind: 'strict-allowlist',
          allowedOrigins: ['https://staging-git.aiapp.run', 'https://staging-dsh.aiapp.run'],
          allowCredentials: true,
        },
        bindings: {
          d1: [
            {
              binding: 'DB',
              databaseName: 'gitcell-db-staging',
              required: true,
            },
          ],
          r2: [
            {
              binding: 'REPO_PACKS',
              bucketName: 'gitcell-packs-staging',
              required: true,
            },
          ],
          kv: [],
          durableObjects: [
            {
              binding: 'REPO',
              className: 'RepoCell',
              required: true,
            },
            {
              binding: 'REGISTRY',
              className: 'Registry',
              required: true,
            },
          ],
          secrets: [
            {
              key: 'GITCELL_OAUTH_CLIENT_SECRET',
              minLength: 16,
              required: true,
              purpose: 'Managed OAuth2 client secret for gitcell_domon-git',
            },
            {
              key: 'GITCELL_SESSION_SECRET',
              minLength: 16,
              required: true,
              purpose: 'Signs ZA01 session cookies for GitCell worker routes',
            },
          ],
          forbiddenPlaintextVars: ['GITCELL_OAUTH_CLIENT_SECRET', 'GITCELL_SESSION_SECRET'],
        },
        requiredVars: {
          APP_URL: 'https://staging-git.aiapp.run',
          AIAPP_AUTH_ISSUER: 'https://staging-auth.aiapp.run',
          GITCELL_OAUTH_CLIENT_ID: 'gitcell_domon-git',
          GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
          OAUTH2_ENABLED: 'true',
        },
      },
      comfyui: {
        repoId: 'comfyui',
        repoName: 'aiapp-comfyui',
        primaryDomain: 'staging-comfyui.aiapp.run',
        primaryOrigin: 'https://staging-comfyui.aiapp.run',
        domains: ['staging-comfyui.aiapp.run'],
        origins: ['https://staging-comfyui.aiapp.run'],
        workers: [
          {
            name: 'aiapp-comfyui-worker-staging',
            configPath: 'wrangler.jsonc',
            domain: 'staging-comfyui.aiapp.run',
            origin: 'https://staging-comfyui.aiapp.run',
            role: 'comfyui-workflow-worker',
          },
        ],
        oauth: {
          kind: 'client',
          family: 'comfyui',
          clientId: 'comfyui_domon-comfyui',
          sourceId: 'domon-comfyui',
          issuerUrl: 'https://staging-auth.aiapp.run/api/auth',
          scope: 'app:identity',
          pkceMethod: 'S256',
          redirectUris: ['https://staging-comfyui.aiapp.run/auth/callback'],
          verifyUrl: 'https://staging-auth.aiapp.run/api/auth/oauth2/introspect',
        },
        cors: {
          kind: 'strict-allowlist',
          allowedOrigins: ['https://staging-comfyui.aiapp.run', 'https://staging-dsh.aiapp.run'],
          allowCredentials: true,
        },
        bindings: {
          d1: [
            {
              binding: 'DATABASE',
              databaseName: 'aiapp-comfyui-db-staging',
              required: true,
            },
          ],
          r2: [
            {
              binding: 'STORAGE',
              bucketName: 'aiapp-comfyui-storage-staging',
              required: true,
            },
          ],
          kv: [],
          durableObjects: [],
          secrets: [
            {
              key: 'COMFYUI_SSO_CLIENT_SECRET',
              minLength: 16,
              required: true,
              purpose: 'Managed OAuth2 client secret for comfyui_domon-comfyui',
            },
            {
              key: 'COMFY_QUEUE_AUTH_TOKEN',
              minLength: 16,
              required: false,
              purpose: 'Bearer token for remote ComfyUI GPU queue bridge when attached',
            },
          ],
          forbiddenPlaintextVars: [
            'COMFYUI_SSO_CLIENT_SECRET',
            'COMFY_QUEUE_AUTH_TOKEN',
            'SYNTHETIC_AUTH_SECRET',
          ],
        },
        requiredVars: {
          AIAPP_AUTH_ISSUER: 'https://staging-auth.aiapp.run',
          COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
          COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
          COMFYUI_SSO_TIMEOUT_MS: '5000',
          COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
        },
      },
    },
  },
  'DEFAULT_STAGING_TOPOLOGY',
);

function collectBindingNames(
  rawList: unknown,
  fieldKey: 'binding' | 'name',
): ReadonlyMap<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(rawList)) {
    return result;
  }
  for (const item of rawList) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const obj = expectObject(item, 'binding');
    const name = obj[fieldKey];
    if (typeof name === 'string' && name.length > 0) {
      result.set(name, obj);
    }
  }
  return result;
}

const POSITIVE_INT_STRING_RE = /^[1-9]\d*$/;

function parseCsvItems(raw: unknown): readonly string[] | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function resolveExpectedWorker(args: {
  readonly repo: StagingRepoTopology;
  readonly rawName: unknown;
  readonly explicitWorkerName?: WorkerName;
  readonly configPath?: string;
}): StagingWorkerSpec | undefined {
  const { repo, rawName, explicitWorkerName, configPath } = args;
  if (explicitWorkerName !== undefined) {
    return repo.workers.find((worker) => worker.name === explicitWorkerName);
  }
  if (configPath !== undefined) {
    return repo.workers.find((worker) => worker.configPath === configPath);
  }
  if (isWorkerName(rawName)) {
    const exact = repo.workers.find((worker) => worker.name === rawName);
    if (exact !== undefined) {
      return exact;
    }
    const stagingSuffixed = repo.workers.find((worker) => worker.name === `${rawName}-staging`);
    if (stagingSuffixed !== undefined) {
      return stagingSuffixed;
    }
  }
  if (repo.workers.length === 1) {
    return repo.workers[0];
  }
  return undefined;
}

export function formatStagingTopologyAuditIssue(issue: StagingTopologyAuditIssue): string {
  const scope = issue.workerName !== undefined ? `${issue.repoId}/${issue.workerName}` : issue.repoId;
  switch (issue.kind) {
    case 'missing-binding':
      return `[${scope}] missing-binding (${issue.resourceType}): ${issue.key}`;
    case 'origin-mismatch':
      return `[${scope}] origin-mismatch: ${issue.detail}`;
    case 'oauth-mismatch':
      return `[${scope}] oauth-mismatch: ${issue.detail}`;
    case 'forbidden-plaintext-var':
      return `[${scope}] forbidden-plaintext-var: ${issue.key}`;
    case 'invalid-config':
      return `[${scope}] invalid-config: ${issue.detail}`;
    default: {
      const _exhaustive: never = issue;
      return _exhaustive;
    }
  }
}

export function aggregateRepoAuditVerdict(args: {
  readonly repo: StagingRepoTopology;
  readonly workerResults: NonEmpty<StagingWorkerAuditResult>;
}): StagingTopologyAuditVerdict {
  const { repo, workerResults } = args;
  if (workerResults.length === 1) {
    return workerResults[0].verdict;
  }

  const allIssues: StagingTopologyAuditIssue[] = [];
  const allPlaceholders: string[] = [];

  for (const entry of workerResults) {
    const verdict = entry.verdict;
    switch (verdict.kind) {
      case 'aligned':
        break;
      case 'template-only':
        for (const item of verdict.pendingPlaceholders) {
          allPlaceholders.push(`${entry.workerName}:${item}`);
        }
        break;
      case 'drifted':
        allIssues.push(...verdict.issues);
        break;
      default: {
        const _exhaustive: never = verdict;
        return _exhaustive;
      }
    }
  }

  if (isNonEmpty(allIssues)) {
    return {
      kind: 'drifted',
      repoId: repo.repoId,
      issues: allIssues,
    };
  }
  if (isNonEmpty(allPlaceholders)) {
    return {
      kind: 'template-only',
      repoId: repo.repoId,
      workerName: repo.workers[0].name,
      origin: repo.primaryOrigin,
      pendingPlaceholders: allPlaceholders,
    };
  }
  return {
    kind: 'aligned',
    repoId: repo.repoId,
    workerName: repo.workers[0].name,
    origin: repo.primaryOrigin,
  };
}

export function summarizeStagingAuditVerdicts(
  verdicts: readonly StagingTopologyAuditVerdict[],
): StagingTopologyAuditCounts {
  let aligned = 0;
  let templateOnly = 0;
  let drifted = 0;

  for (const verdict of verdicts) {
    switch (verdict.kind) {
      case 'aligned':
        aligned += 1;
        break;
      case 'template-only':
        templateOnly += 1;
        break;
      case 'drifted':
        drifted += 1;
        break;
      default: {
        const _exhaustive: never = verdict;
        return _exhaustive;
      }
    }
  }

  return {
    total: verdicts.length,
    aligned,
    templateOnly,
    drifted,
  };
}

export function auditRepoConfigAgainstTopology(args: {
  readonly repoId: StagingRepoId;
  readonly configInput: unknown;
  readonly topology?: StagingTopologyContract;
  readonly mode?: StagingValidationMode;
  readonly workerName?: WorkerName;
  readonly configPath?: string;
  readonly envInput?: unknown;
  readonly wranglerEnv?: string | null;
}): StagingTopologyAuditVerdict {
  const topology = args.topology ?? DEFAULT_STAGING_TOPOLOGY;
  const mode: StagingValidationMode = args.mode ?? 'deploy';
  const repo = topology.repos[args.repoId];
  const issues: StagingTopologyAuditIssue[] = [];
  const pendingPlaceholders: string[] = [];

  let root: Record<string, unknown>;
  try {
    root =
      args.wranglerEnv === null
        ? expectObject(args.configInput, `${args.repoId}.wrangler`)
        : resolveWranglerEnvironmentConfig(args.configInput, args.wranglerEnv ?? 'staging');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      kind: 'drifted',
      repoId: args.repoId,
      ...(args.workerName !== undefined ? { workerName: args.workerName } : {}),
      issues: [
        {
          kind: 'invalid-config',
          repoId: args.repoId,
          ...(args.workerName !== undefined ? { workerName: args.workerName } : {}),
          detail,
        },
      ],
    };
  }
  const rawName = root['name'];
  const expectedWorker = resolveExpectedWorker({
    repo,
    rawName,
    explicitWorkerName: args.workerName,
    configPath: args.configPath,
  });

  const attachWorker = <T extends StagingTopologyAuditIssue>(issue: T): T =>
    expectedWorker !== undefined ? { ...issue, workerName: expectedWorker.name } : issue;

  const pushIssue = (issue: StagingTopologyAuditIssue): void => {
    issues.push(attachWorker(issue));
  };

  const handlePlaceholder = (placeholderLabel: string, deployDetail: string): void => {
    switch (mode) {
      case 'template':
        pendingPlaceholders.push(placeholderLabel);
        break;
      case 'deploy':
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: deployDetail,
        });
        break;
      default: {
        const _exhaustive: never = mode;
        return _exhaustive;
      }
    }
  };

  if (expectedWorker === undefined) {
    const targetDetail =
      args.workerName !== undefined
        ? `requested workerName ${fmt(args.workerName)} is not in [${repo.workers.map((w) => w.name).join(', ')}]`
        : `worker name ${fmt(rawName)} is not in [${repo.workers.map((w) => w.name).join(', ')}]`;
    pushIssue({
      kind: 'invalid-config',
      repoId: args.repoId,
      detail: targetDetail,
    });
  } else if (rawName !== expectedWorker.name) {
    pushIssue({
      kind: 'invalid-config',
      repoId: args.repoId,
      detail: `worker name must equal ${fmt(expectedWorker.name)}, got ${fmt(rawName)}`,
    });
  }

  const rawAccountId = root['account_id'];
  if (rawAccountId !== undefined) {
    if (typeof rawAccountId !== 'string') {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `account_id must be a string, got ${fmt(rawAccountId)}`,
      });
    } else if (isPlaceholderValue(rawAccountId)) {
      handlePlaceholder(
        `account_id=${rawAccountId.trim()}`,
        'account_id requires a non-placeholder 32-char hex Cloudflare account ID in deploy mode',
      );
    } else if (!isCloudflareAccountId(rawAccountId)) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `account_id must be a 32-char hex Cloudflare account ID, got ${fmt(rawAccountId)}`,
      });
    }
  }

  if (root['workers_dev'] === true) {
    pushIssue({
      kind: 'invalid-config',
      repoId: args.repoId,
      detail: 'workers_dev must not be true in staging',
    });
  }

  const rawRoutes = root['routes'];
  if (rawRoutes !== undefined) {
    if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: 'routes must be a non-empty array when declared',
      });
    } else if (expectedWorker !== undefined) {
      for (const [idx, item] of rawRoutes.entries()) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          pushIssue({
            kind: 'invalid-config',
            repoId: args.repoId,
            detail: `routes[${String(idx)}] must be an object`,
          });
          continue;
        }
        const routeObj = expectObject(item, `routes[${String(idx)}]`);
        const pattern = routeObj['pattern'];
        if (typeof pattern !== 'string' || pattern.trim().length === 0) {
          pushIssue({
            kind: 'invalid-config',
            repoId: args.repoId,
            detail: `routes[${String(idx)}].pattern must be a non-empty string`,
          });
          continue;
        }
        const normalizedPattern = pattern.trim();
        const matchesWorkerDomain =
          normalizedPattern === expectedWorker.domain ||
          normalizedPattern.startsWith(`${expectedWorker.domain}/`);
        if (!matchesWorkerDomain) {
          pushIssue({
            kind: 'origin-mismatch',
            repoId: args.repoId,
            detail: `routes[${String(idx)}].pattern ${fmt(normalizedPattern)} does not match expected staging domain ${fmt(expectedWorker.domain)}`,
          });
        }
      }
    }
  }

  const appliesToWorker = (ownerWorker: WorkerName | undefined): boolean =>
    ownerWorker === undefined || expectedWorker === undefined || ownerWorker === expectedWorker.name;

  const d1Map = collectBindingNames(root['d1_databases'], 'binding');
  for (const requiredD1 of repo.bindings.d1) {
    if (!appliesToWorker(requiredD1.workerName)) {
      continue;
    }
    const found = d1Map.get(requiredD1.binding);
    if (found === undefined) {
      pushIssue({
        kind: 'missing-binding',
        repoId: args.repoId,
        resourceType: 'd1',
        key: requiredD1.binding,
      });
      continue;
    }
    if (found['database_name'] !== requiredD1.databaseName) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `D1 binding ${requiredD1.binding} database_name must equal ${requiredD1.databaseName}, got ${fmt(found['database_name'])}`,
      });
    }
    const dbId = found['database_id'];
    if (typeof dbId !== 'string') {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `D1 binding ${requiredD1.binding} database_id must be a string`,
      });
    } else if (isPlaceholderValue(dbId)) {
      handlePlaceholder(
        `d1_databases[${requiredD1.binding}].database_id=${dbId.trim()}`,
        `D1 binding ${requiredD1.binding} requires a non-placeholder Cloudflare UUID in deploy mode`,
      );
    } else if (!isCloudflareUuid(dbId)) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `D1 binding ${requiredD1.binding} database_id must be a non-zero Cloudflare UUID, got ${fmt(dbId)}`,
      });
    }
  }

  const r2Map = collectBindingNames(root['r2_buckets'], 'binding');
  for (const requiredR2 of repo.bindings.r2) {
    if (!appliesToWorker(requiredR2.workerName)) {
      continue;
    }
    const found = r2Map.get(requiredR2.binding);
    if (found === undefined) {
      pushIssue({
        kind: 'missing-binding',
        repoId: args.repoId,
        resourceType: 'r2',
        key: requiredR2.binding,
      });
      continue;
    }
    if (found['bucket_name'] !== requiredR2.bucketName) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `R2 binding ${requiredR2.binding} bucket_name must equal ${requiredR2.bucketName}, got ${fmt(found['bucket_name'])}`,
      });
    }
  }

  const kvMap = collectBindingNames(root['kv_namespaces'], 'binding');
  for (const requiredKv of repo.bindings.kv) {
    if (!appliesToWorker(requiredKv.workerName)) {
      continue;
    }
    const found = kvMap.get(requiredKv.binding);
    if (found === undefined) {
      pushIssue({
        kind: 'missing-binding',
        repoId: args.repoId,
        resourceType: 'kv',
        key: requiredKv.binding,
      });
      continue;
    }
    const kvId = found['id'];
    if (typeof kvId !== 'string') {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `KV binding ${requiredKv.binding} id must be a string`,
      });
    } else if (isPlaceholderValue(kvId)) {
      handlePlaceholder(
        `kv_namespaces[${requiredKv.binding}].id=${kvId.trim()}`,
        `KV binding ${requiredKv.binding} requires a non-placeholder 32-char hex id in deploy mode`,
      );
    } else if (!isCloudflareAccountId(kvId)) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: `KV binding ${requiredKv.binding} id must be a 32-char hex id, got ${fmt(kvId)}`,
      });
    }
  }

  const rawDo = root['durable_objects'];
  const doBindings =
    typeof rawDo === 'object' && rawDo !== null && !Array.isArray(rawDo)
      ? collectBindingNames(expectObject(rawDo, 'durable_objects')['bindings'], 'name')
      : new Map<string, Record<string, unknown>>();
  for (const requiredDo of repo.bindings.durableObjects) {
    if (!appliesToWorker(requiredDo.workerName)) {
      continue;
    }
    const found = doBindings.get(requiredDo.binding);
    if (found === undefined || found['class_name'] !== requiredDo.className) {
      pushIssue({
        kind: 'missing-binding',
        repoId: args.repoId,
        resourceType: 'durable-object',
        key: `${requiredDo.binding}:${requiredDo.className}`,
      });
    }
  }

  const varsObj =
    typeof root['vars'] === 'object' && root['vars'] !== null && !Array.isArray(root['vars'])
      ? expectObject(root['vars'], `${args.repoId}.vars`)
      : {};
  const forbiddenSet = new Set<string>([
    ...repo.bindings.forbiddenPlaintextVars,
    ...repo.bindings.secrets.map((entry) => entry.key),
  ]);
  for (const key of Object.getOwnPropertyNames(varsObj)) {
    if (
      forbiddenSet.has(key) ||
      (!SAFE_NON_SECRET_VAR_KEYS.has(key) && FORBIDDEN_PLAINTEXT_VAR_KEY_RE.test(key))
    ) {
      pushIssue({
        kind: 'forbidden-plaintext-var',
        repoId: args.repoId,
        key,
      });
    }
  }

  const checkAllowedOriginsVar = (
    varKey: string,
    opts?: { readonly optional?: boolean; readonly requiredOrigin?: HttpsOrigin },
  ): void => {
    const rawVal = varsObj[varKey];
    if (rawVal === undefined && opts?.optional === true) {
      return;
    }
    if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
      pushIssue({
        kind: 'origin-mismatch',
        repoId: args.repoId,
        detail: `${varKey} is missing`,
      });
      return;
    }
    const items = rawVal
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (items.length === 0) {
      pushIssue({
        kind: 'origin-mismatch',
        repoId: args.repoId,
        detail: `${varKey} must declare at least one staging origin`,
      });
      return;
    }
    for (const item of items) {
      if (!isHttpsOrigin(item) || !repo.cors.allowedOrigins.includes(item)) {
        pushIssue({
          kind: 'origin-mismatch',
          repoId: args.repoId,
          detail: `${varKey} contains unlisted or invalid staging origin ${fmt(item)}`,
        });
      }
    }
    if (opts?.requiredOrigin !== undefined && !items.includes(opts.requiredOrigin)) {
      pushIssue({
        kind: 'origin-mismatch',
        repoId: args.repoId,
        detail: `${varKey} must include ${opts.requiredOrigin}`,
      });
    }
  };

  switch (args.repoId) {
    case 'core': {
      if (root['workers_dev'] !== false) {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `workers_dev must be false for core staging, got ${fmt(root['workers_dev'])}`,
        });
      }
      if (varsObj['AIAPP_ENV'] !== 'staging') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `AIAPP_ENV must be "staging", got ${fmt(varsObj['AIAPP_ENV'])}`,
        });
      }
      if (varsObj['AIAPP_RELEASE_CATALOG_MODE'] !== 'read-only') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `AIAPP_RELEASE_CATALOG_MODE must be "read-only", got ${fmt(varsObj['AIAPP_RELEASE_CATALOG_MODE'])}`,
        });
      }
      checkAllowedOriginsVar('AIAPP_ALLOWED_ORIGINS', { requiredOrigin: repo.primaryOrigin });
      if (varsObj['AIAPP_SSO_ISSUER'] !== topology.ssoIssuerUrl) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `AIAPP_SSO_ISSUER must equal ${topology.ssoIssuerUrl}, got ${fmt(varsObj['AIAPP_SSO_ISSUER'])}`,
        });
      }
      const secretsField = root['secrets'];
      const declaredSecrets =
        typeof secretsField === 'object' &&
        secretsField !== null &&
        !Array.isArray(secretsField) &&
        Array.isArray(expectObject(secretsField, 'secrets')['required'])
          ? new Set(
              expectArray(expectObject(secretsField, 'secrets')['required'], 'secrets.required')
                .filter((v): v is string => typeof v === 'string'),
            )
          : new Set<string>();
      for (const secret of repo.bindings.secrets) {
        if (secret.required && !declaredSecrets.has(secret.key)) {
          pushIssue({
            kind: 'missing-binding',
            repoId: args.repoId,
            resourceType: 'secret',
            key: secret.key,
          });
        }
      }
      break;
    }
    case 'store': {
      if (varsObj['SSO_ISSUER'] !== topology.ssoIssuerUrl) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `SSO_ISSUER must equal ${topology.ssoIssuerUrl}, got ${fmt(varsObj['SSO_ISSUER'])}`,
        });
      }
      if (repo.oauth.kind === 'client' && varsObj['STORE_SSO_CLIENT_ID'] !== repo.oauth.clientId) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `STORE_SSO_CLIENT_ID must equal ${repo.oauth.clientId}, got ${fmt(varsObj['STORE_SSO_CLIENT_ID'])}`,
        });
      }
      const rawTtl = varsObj['STORE_SESSION_TTL_SECONDS'];
      if (
        rawTtl !== undefined &&
        (typeof rawTtl !== 'string' || !POSITIVE_INT_STRING_RE.test(rawTtl.trim()))
      ) {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `STORE_SESSION_TTL_SECONDS must be a positive integer string, got ${fmt(rawTtl)}`,
        });
      }
      break;
    }
    case 'dsh': {
      if (varsObj['DSH_ENVIRONMENT'] !== 'staging') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `DSH_ENVIRONMENT must be "staging", got ${fmt(varsObj['DSH_ENVIRONMENT'])}`,
        });
      }
      if (varsObj['DSH_APP_ID'] !== 'aiapp-dsh') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `DSH_APP_ID must be "aiapp-dsh", got ${fmt(varsObj['DSH_APP_ID'])}`,
        });
      }
      checkAllowedOriginsVar('DSH_ALLOWED_ORIGINS', { requiredOrigin: repo.primaryOrigin });
      if (repo.oauth.kind === 'client' && varsObj['DSH_SSO_VERIFY_URL'] !== repo.oauth.verifyUrl) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `DSH_SSO_VERIFY_URL must equal ${String(repo.oauth.verifyUrl)}, got ${fmt(varsObj['DSH_SSO_VERIFY_URL'])}`,
        });
      }
      break;
    }
    case 'auth': {
      const expectedBase = expectedWorker?.origin ?? repo.primaryOrigin;
      if (varsObj['PUBLIC_BASE_URL'] !== expectedBase) {
        pushIssue({
          kind: 'origin-mismatch',
          repoId: args.repoId,
          detail: `PUBLIC_BASE_URL must equal ${expectedBase}, got ${fmt(varsObj['PUBLIC_BASE_URL'])}`,
        });
      }
      checkAllowedOriginsVar('ALLOWED_ORIGINS', { optional: true });
      checkAllowedOriginsVar('CORS_ALLOWED_ORIGINS', { optional: true });
      if (repo.oauth.kind === 'issuer') {
        if (varsObj['APP_SSO_ENABLED'] !== '1') {
          pushIssue({
            kind: 'oauth-mismatch',
            repoId: args.repoId,
            detail: `APP_SSO_ENABLED must be "1", got ${fmt(varsObj['APP_SSO_ENABLED'])}`,
          });
        }
        for (const family of MANAGED_OAUTH_FAMILIES) {
          const reg = repo.oauth.registeredFamilies[family];
          const actualSources = parseCsvItems(varsObj[reg.sourcesEnvKey]);
          const expectedSources = reg.sourceIds.join(',');
          if (actualSources === undefined || actualSources.join(',') !== expectedSources) {
            pushIssue({
              kind: 'oauth-mismatch',
              repoId: args.repoId,
              detail: `${reg.sourcesEnvKey} must equal ${expectedSources}, got ${fmt(varsObj[reg.sourcesEnvKey])}`,
            });
          }
          const actualCallbacks = parseCsvItems(varsObj[reg.callbacksEnvKey]);
          const expectedCallbacks = reg.redirectUris.join(',');
          if (actualCallbacks === undefined || actualCallbacks.join(',') !== expectedCallbacks) {
            pushIssue({
              kind: 'oauth-mismatch',
              repoId: args.repoId,
              detail: `${reg.callbacksEnvKey} must equal ${expectedCallbacks}, got ${fmt(varsObj[reg.callbacksEnvKey])}`,
            });
          }
        }
      }
      break;
    }
    case 'domon': {
      const expectedBase = expectedWorker?.origin ?? repo.primaryOrigin;
      if (varsObj['PUBLIC_BASE_URL'] !== expectedBase) {
        pushIssue({
          kind: 'origin-mismatch',
          repoId: args.repoId,
          detail: `PUBLIC_BASE_URL must equal ${expectedBase}, got ${fmt(varsObj['PUBLIC_BASE_URL'])}`,
        });
      }
      checkAllowedOriginsVar('ALLOWED_ORIGINS', { optional: true });
      checkAllowedOriginsVar('CORS_ALLOWED_ORIGINS', { optional: true });
      if (varsObj['APP_ID'] !== 'domon-site') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `APP_ID must be "domon-site", got ${fmt(varsObj['APP_ID'])}`,
        });
      }
      if (varsObj['ENVIRONMENT'] !== 'staging') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `ENVIRONMENT must be "staging", got ${fmt(varsObj['ENVIRONMENT'])}`,
        });
      }
      if (varsObj['AIAPP_AUTH_ISSUER'] !== topology.ssoIssuerOrigin) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `AIAPP_AUTH_ISSUER must equal ${topology.ssoIssuerOrigin}, got ${fmt(varsObj['AIAPP_AUTH_ISSUER'])}`,
        });
      }
      break;
    }
    case 'gitcell': {
      if (varsObj['APP_URL'] !== repo.primaryOrigin) {
        pushIssue({
          kind: 'origin-mismatch',
          repoId: args.repoId,
          detail: `APP_URL must equal ${repo.primaryOrigin}, got ${fmt(varsObj['APP_URL'])}`,
        });
      }
      if (varsObj['AIAPP_AUTH_ISSUER'] !== topology.ssoIssuerOrigin) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `AIAPP_AUTH_ISSUER must equal ${topology.ssoIssuerOrigin}, got ${fmt(varsObj['AIAPP_AUTH_ISSUER'])}`,
        });
      }
      if (repo.oauth.kind === 'client') {
        if (varsObj['GITCELL_OAUTH_CLIENT_ID'] !== repo.oauth.clientId) {
          pushIssue({
            kind: 'oauth-mismatch',
            repoId: args.repoId,
            detail: `GITCELL_OAUTH_CLIENT_ID must equal ${repo.oauth.clientId}, got ${fmt(varsObj['GITCELL_OAUTH_CLIENT_ID'])}`,
          });
        }
        const actualSources = parseCsvItems(varsObj['GITCELL_OAUTH_CLIENT_SOURCES']);
        if (actualSources === undefined || !actualSources.includes(repo.oauth.sourceId)) {
          pushIssue({
            kind: 'oauth-mismatch',
            repoId: args.repoId,
            detail: `GITCELL_OAUTH_CLIENT_SOURCES must include ${repo.oauth.sourceId}, got ${fmt(varsObj['GITCELL_OAUTH_CLIENT_SOURCES'])}`,
          });
        }
      }
      if (varsObj['OAUTH2_ENABLED'] !== 'true') {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `OAUTH2_ENABLED must be "true" in staging, got ${fmt(varsObj['OAUTH2_ENABLED'])}`,
        });
      }
      break;
    }
    case 'comfyui': {
      if (varsObj['AIAPP_AUTH_ISSUER'] !== topology.ssoIssuerOrigin) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `AIAPP_AUTH_ISSUER must equal ${topology.ssoIssuerOrigin}, got ${fmt(varsObj['AIAPP_AUTH_ISSUER'])}`,
        });
      }
      if (repo.oauth.kind === 'client' && varsObj['COMFYUI_SSO_CLIENT_ID'] !== repo.oauth.clientId) {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `COMFYUI_SSO_CLIENT_ID must equal ${repo.oauth.clientId}, got ${fmt(varsObj['COMFYUI_SSO_CLIENT_ID'])}`,
        });
      }
      if (varsObj['COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER'] !== '0') {
        pushIssue({
          kind: 'oauth-mismatch',
          repoId: args.repoId,
          detail: `COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER must be "0" in staging`,
        });
      }
      if (varsObj['COMFY_QUEUE_ALLOW_INSECURE_HTTP'] !== '0') {
        pushIssue({
          kind: 'invalid-config',
          repoId: args.repoId,
          detail: `COMFY_QUEUE_ALLOW_INSECURE_HTTP must be "0" in staging, got ${fmt(varsObj['COMFY_QUEUE_ALLOW_INSECURE_HTTP'])}`,
        });
      }
      break;
    }
    default: {
      const _exhaustive: never = args.repoId;
      return _exhaustive;
    }
  }

  if (args.envInput !== undefined) {
    if (typeof args.envInput !== 'object' || args.envInput === null || Array.isArray(args.envInput)) {
      pushIssue({
        kind: 'invalid-config',
        repoId: args.repoId,
        detail: 'envInput must be an object',
      });
    } else {
      const envObj = expectObject(args.envInput, `${args.repoId}.env`);
      const requiresWorkerSecrets =
        args.repoId !== 'domon' || expectedWorker?.role !== 'domon-brand-workspace-site';
      if (requiresWorkerSecrets) {
        for (const secret of repo.bindings.secrets) {
          if (!secret.required) {
            continue;
          }
          const rawSecret = envObj[secret.key];
          if (typeof rawSecret !== 'string' || isPlaceholderValue(rawSecret)) {
            switch (mode) {
              case 'template':
                pendingPlaceholders.push(`secret:${secret.key}`);
                break;
              case 'deploy':
                pushIssue({
                  kind: 'missing-binding',
                  repoId: args.repoId,
                  resourceType: 'secret',
                  key: secret.key,
                });
                break;
              default: {
                const _exhaustive: never = mode;
                return _exhaustive;
              }
            }
          } else if (rawSecret.trim().length < secret.minLength) {
            pushIssue({
              kind: 'invalid-config',
              repoId: args.repoId,
              detail: `secret ${secret.key} must be at least ${String(secret.minLength)} characters`,
            });
          }
        }
      }
    }
  }

  if (isNonEmpty(issues)) {
    return {
      kind: 'drifted',
      repoId: args.repoId,
      ...(expectedWorker !== undefined ? { workerName: expectedWorker.name } : {}),
      issues,
    };
  }
  if (expectedWorker === undefined) {
    return {
      kind: 'drifted',
      repoId: args.repoId,
      issues: [{ kind: 'invalid-config', repoId: args.repoId, detail: 'missing matched worker' }],
    };
  }
  if (isNonEmpty(pendingPlaceholders)) {
    return {
      kind: 'template-only',
      repoId: args.repoId,
      workerName: expectedWorker.name,
      origin: expectedWorker.origin,
      pendingPlaceholders,
    };
  }
  return {
    kind: 'aligned',
    repoId: args.repoId,
    workerName: expectedWorker.name,
    origin: expectedWorker.origin,
  };
}
