import { parseSafeJson } from '../contracts/safe-json.js';
import { SERVICE_SIDE_EFFECTS, type ServiceSideEffect } from '../contracts/types.js';

export type WebSessionCallerKind = 'user' | 'agent';

export interface WebSessionUser {
  readonly id: string;
  readonly tenantId?: string;
  readonly scopes: readonly string[];
  readonly origin?: string;
  readonly exp?: number;
  readonly callerKind?: WebSessionCallerKind;
  readonly agentConfirmed?: boolean;
  readonly agentAutoGrantSideEffects?: readonly ServiceSideEffect[];
  readonly rootCallId?: string;
  readonly maxBudgetMilliCredits?: number;
}

function isServiceSideEffect(value: unknown): value is ServiceSideEffect {
  return typeof value === 'string' && (SERVICE_SIDE_EFFECTS as readonly string[]).includes(value);
}

const MAX_ORIGIN_LENGTH = 256;
const MAX_TENANT_ID_LENGTH = 128;
const MAX_USER_ID_LENGTH = 256;
const MAX_SCOPE_LENGTH = 128;
const MAX_SCOPES_COUNT = 64;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const ROOT_CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isValidUserId(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= MAX_USER_ID_LENGTH &&
    !CONTROL_CHAR_RE.test(raw)
  );
}

function isValidScopes(raw: unknown): raw is readonly string[] {
  return (
    Array.isArray(raw) &&
    raw.length <= MAX_SCOPES_COUNT &&
    raw.every((s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_SCOPE_LENGTH && !CONTROL_CHAR_RE.test(s))
  );
}

function canonicalTenantId(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TENANT_ID_LENGTH) return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  return raw;
}

export function canonicalHttpOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ORIGIN_LENGTH) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.origin !== raw) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const MAX_SESSION_TOKEN_BYTES = 16 * 1024;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 0x4000) {
    bin += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.byteLength, offset + 0x4000)));
  }
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function fromBase64Url(b64url: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(b64url)) return null;
  const padded = b64url.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    UTF8_ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function signPayload(payloadB64: string, secret: string): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, UTF8_ENCODER.encode(payloadB64));
  return toBase64Url(new Uint8Array(sig));
}

function timingSafeEqualText(a: string, b: string): boolean {
  const ab = UTF8_ENCODER.encode(a);
  const bb = UTF8_ENCODER.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function mintWebSessionToken(user: WebSessionUser, secret: string): Promise<string> {
  if (!isValidUserId(user.id)) {
    throw new Error('aiapp-core: WebSessionUser.id must be a non-empty string without control chars');
  }
  if (!isValidScopes(user.scopes)) {
    throw new Error('aiapp-core: WebSessionUser.scopes must be a bounded array of valid scope strings');
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('aiapp-core: session secret must be a non-empty string');
  }
  const payload: {
    id: string;
    tenantId?: string;
    scopes: string[];
    origin?: string;
    exp?: number;
    callerKind?: WebSessionCallerKind;
    agentConfirmed?: boolean;
    agentAutoGrantSideEffects?: ServiceSideEffect[];
    rootCallId?: string;
    maxBudgetMilliCredits?: number;
  } = {
    id: user.id,
    scopes: [...user.scopes],
  };
  if (user.tenantId !== undefined) {
    const normalizedTenantId = canonicalTenantId(user.tenantId);
    if (normalizedTenantId === null) {
      throw new Error('aiapp-core: WebSessionUser.tenantId must be a non-empty string without control chars');
    }
    payload.tenantId = normalizedTenantId;
  }
  if (user.origin !== undefined) {
    const normalizedOrigin = canonicalHttpOrigin(user.origin);
    if (normalizedOrigin === null) {
      throw new Error('aiapp-core: WebSessionUser.origin must be a valid http(s) origin');
    }
    payload.origin = normalizedOrigin;
  }
  if (user.exp !== undefined) {
    if (typeof user.exp !== 'number' || !Number.isSafeInteger(user.exp) || user.exp <= 0) {
      throw new Error('aiapp-core: WebSessionUser.exp must be a positive safe integer');
    }
    payload.exp = user.exp;
  }
  if (user.callerKind !== undefined) {
    if (user.callerKind !== 'user' && user.callerKind !== 'agent') {
      throw new Error('aiapp-core: WebSessionUser.callerKind must be "user" or "agent"');
    }
    payload.callerKind = user.callerKind;
  }
  if (user.agentConfirmed !== undefined) {
    if (typeof user.agentConfirmed !== 'boolean') {
      throw new Error('aiapp-core: WebSessionUser.agentConfirmed must be a boolean');
    }
    payload.agentConfirmed = user.agentConfirmed;
  }
  if (user.agentAutoGrantSideEffects !== undefined) {
    if (!Array.isArray(user.agentAutoGrantSideEffects) || !user.agentAutoGrantSideEffects.every(isServiceSideEffect)) {
      throw new Error('aiapp-core: WebSessionUser.agentAutoGrantSideEffects must contain valid ServiceSideEffect values');
    }
    payload.agentAutoGrantSideEffects = [...new Set(user.agentAutoGrantSideEffects)].sort();
  }
  if (user.rootCallId !== undefined) {
    if (typeof user.rootCallId !== 'string' || !ROOT_CALL_ID_RE.test(user.rootCallId)) {
      throw new Error('aiapp-core: WebSessionUser.rootCallId must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/');
    }
    payload.rootCallId = user.rootCallId;
  }
  if (user.maxBudgetMilliCredits !== undefined) {
    if (
      typeof user.maxBudgetMilliCredits !== 'number' ||
      !Number.isSafeInteger(user.maxBudgetMilliCredits) ||
      user.maxBudgetMilliCredits < 0
    ) {
      throw new Error('aiapp-core: WebSessionUser.maxBudgetMilliCredits must be a non-negative safe integer');
    }
    payload.maxBudgetMilliCredits = user.maxBudgetMilliCredits;
  }
  const payloadB64 = toBase64Url(UTF8_ENCODER.encode(JSON.stringify(payload)));
  const sigB64 = await signPayload(payloadB64, secret);
  return `${payloadB64}.${sigB64}`;
}

export async function verifyWebSessionToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): Promise<WebSessionUser | null> {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (UTF8_ENCODER.encode(token).byteLength > MAX_SESSION_TOKEN_BYTES) return null;
  if (typeof secret !== 'string' || secret.length === 0) return null;

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (payloadB64.length === 0 || sigB64.length === 0) return null;

  const expectedSigB64 = await signPayload(payloadB64, secret);
  if (!timingSafeEqualText(sigB64, expectedSigB64)) {
    return null;
  }

  const rawBytes = fromBase64Url(payloadB64);
  if (rawBytes === null) return null;

  let parsed: unknown;
  try {
    parsed = parseSafeJson(UTF8_DECODER.decode(rawBytes));
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;

  const id = parsed['id'];
  const rawTenantId = parsed['tenantId'];
  const scopes = parsed['scopes'];
  const rawOrigin = parsed['origin'];
  const exp = parsed['exp'];
  if (!isValidUserId(id)) return null;
  let tenantId: string | undefined;
  if (rawTenantId !== undefined) {
    const normalizedTenantId = canonicalTenantId(rawTenantId);
    if (normalizedTenantId === null) return null;
    tenantId = normalizedTenantId;
  }
  if (!isValidScopes(scopes)) return null;
  let origin: string | undefined;
  if (rawOrigin !== undefined) {
    const normalizedOrigin = canonicalHttpOrigin(rawOrigin);
    if (normalizedOrigin === null) return null;
    origin = normalizedOrigin;
  }
  if (exp !== undefined) {
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= 0 || !Number.isFinite(exp * 1000) || exp * 1000 <= nowMs) {
      return null;
    }
  }
  const rawCallerKind = parsed['callerKind'];
  let callerKind: WebSessionCallerKind | undefined;
  if (rawCallerKind !== undefined) {
    if (rawCallerKind !== 'user' && rawCallerKind !== 'agent') return null;
    callerKind = rawCallerKind;
  }
  const rawAgentConfirmed = parsed['agentConfirmed'];
  let agentConfirmed: boolean | undefined;
  if (rawAgentConfirmed !== undefined) {
    if (typeof rawAgentConfirmed !== 'boolean') return null;
    agentConfirmed = rawAgentConfirmed;
  }
  const rawAutoGrants = parsed['agentAutoGrantSideEffects'];
  let agentAutoGrantSideEffects: ServiceSideEffect[] | undefined;
  if (rawAutoGrants !== undefined) {
    if (!Array.isArray(rawAutoGrants) || !rawAutoGrants.every(isServiceSideEffect)) return null;
    agentAutoGrantSideEffects = [...new Set(rawAutoGrants)].sort();
  }
  const rawRootCallId = parsed['rootCallId'];
  let rootCallId: string | undefined;
  if (rawRootCallId !== undefined) {
    if (typeof rawRootCallId !== 'string' || !ROOT_CALL_ID_RE.test(rawRootCallId)) return null;
    rootCallId = rawRootCallId;
  }
  const rawMaxBudgetMilliCredits = parsed['maxBudgetMilliCredits'];
  let maxBudgetMilliCredits: number | undefined;
  if (rawMaxBudgetMilliCredits !== undefined) {
    if (
      typeof rawMaxBudgetMilliCredits !== 'number' ||
      !Number.isSafeInteger(rawMaxBudgetMilliCredits) ||
      rawMaxBudgetMilliCredits < 0
    ) {
      return null;
    }
    maxBudgetMilliCredits = rawMaxBudgetMilliCredits;
  }

  return {
    id,
    ...(tenantId !== undefined ? { tenantId } : {}),
    scopes: [...scopes],
    ...(origin !== undefined ? { origin } : {}),
    ...(exp !== undefined ? { exp } : {}),
    ...(callerKind !== undefined ? { callerKind } : {}),
    ...(agentConfirmed !== undefined ? { agentConfirmed } : {}),
    ...(agentAutoGrantSideEffects !== undefined ? { agentAutoGrantSideEffects } : {}),
    ...(rootCallId !== undefined ? { rootCallId } : {}),
    ...(maxBudgetMilliCredits !== undefined ? { maxBudgetMilliCredits } : {}),
  };
}
