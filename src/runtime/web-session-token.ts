import { parseSafeJson } from '../contracts/safe-json.js';

export interface WebSessionUser {
  readonly id: string;
  readonly scopes: readonly string[];
  readonly exp?: number;
}

const MAX_SESSION_TOKEN_BYTES = 16 * 1024;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bin += String.fromCharCode(bytes[i] ?? 0);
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
  if (typeof user.id !== 'string' || user.id.length === 0) {
    throw new Error('aiapp-core: WebSessionUser.id must be a non-empty string');
  }
  if (!Array.isArray(user.scopes) || !user.scopes.every((s) => typeof s === 'string')) {
    throw new Error('aiapp-core: WebSessionUser.scopes must be an array of strings');
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('aiapp-core: session secret must be a non-empty string');
  }
  const payload: { id: string; scopes: string[]; exp?: number } = {
    id: user.id,
    scopes: [...user.scopes],
  };
  if (user.exp !== undefined) {
    if (typeof user.exp !== 'number' || !Number.isSafeInteger(user.exp) || user.exp <= 0) {
      throw new Error('aiapp-core: WebSessionUser.exp must be a positive safe integer');
    }
    payload.exp = user.exp;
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
  const scopes = parsed['scopes'];
  const exp = parsed['exp'];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (!Array.isArray(scopes) || !scopes.every((s): s is string => typeof s === 'string')) return null;
  if (exp !== undefined) {
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp * 1000 <= nowMs) {
      return null;
    }
  }

  return {
    id,
    scopes: [...scopes],
    ...(exp !== undefined ? { exp } : {}),
  };
}
