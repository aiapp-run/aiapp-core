import { parseSafeJson } from '../contracts/safe-json.js';
import type { D1DatabaseLike } from './d1-catalog.js';
import { BASELINE_SECURITY_HEADERS } from './security-headers.js';

const APP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_KEY_LENGTH = 256;
const MAX_VALUE_JSON_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DECLARED_CONTENT_LENGTH_RE = /^\d+$/;

class CapabilityBridgeBodyTooLargeError extends Error {}

async function readBoundedBridgeBody(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!DECLARED_CONTENT_LENGTH_RE.test(trimmed)) {
      await request.body?.cancel().catch(() => {});
      throw new Error('invalid content-length header');
    }
    const declaredBytes = Number(trimmed);
    if (!Number.isSafeInteger(declaredBytes)) {
      await request.body?.cancel().catch(() => {});
      throw new Error('invalid content-length header');
    }
    if (declaredBytes > maxBytes) {
      await request.body?.cancel().catch(() => {});
      throw new CapabilityBridgeBodyTooLargeError();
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
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CapabilityBridgeBodyTooLargeError();
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

function assertValidAppId(appId: string): string {
  if (!APP_ID_RE.test(appId)) {
    throw new Error(`aiapp-core: invalid appId for capability bridge: ${JSON.stringify(appId)}`);
  }
  return appId;
}

function assertValidKey(key: string): string {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH ||
    CONTROL_CHAR_RE.test(key) ||
    key.startsWith('/') ||
    key.includes('..') ||
    key.includes('\\')
  ) {
    throw new Error('aiapp-core: invalid capability bridge storage key');
  }
  return key;
}

export interface AppScopedKvStore {
  get(appId: string, key: string): Promise<unknown | undefined>;
  put(appId: string, key: string, valueJson: string): Promise<void>;
  delete(appId: string, key: string): Promise<boolean>;
  list(appId: string, prefix?: string): Promise<readonly string[]>;
}

export class InMemoryAppScopedKvStore implements AppScopedKvStore {
  private readonly rows = new Map<string, Map<string, string>>();

  async get(appId: string, key: string): Promise<unknown | undefined> {
    const raw = this.rows.get(appId)?.get(key);
    return raw === undefined ? undefined : parseSafeJson(raw);
  }

  async put(appId: string, key: string, valueJson: string): Promise<void> {
    let appMap = this.rows.get(appId);
    if (appMap === undefined) {
      appMap = new Map<string, string>();
      this.rows.set(appId, appMap);
    }
    appMap.set(key, valueJson);
  }

  async delete(appId: string, key: string): Promise<boolean> {
    return this.rows.get(appId)?.delete(key) ?? false;
  }

  async list(appId: string, prefix = ''): Promise<readonly string[]> {
    const appMap = this.rows.get(appId);
    if (appMap === undefined) return [];
    const keys: string[] = [];
    for (const key of appMap.keys()) {
      if (prefix.length === 0 || key.startsWith(prefix)) keys.push(key);
    }
    keys.sort();
    return keys;
  }
}

export class D1AppScopedKvStore implements AppScopedKvStore {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async get(appId: string, key: string): Promise<unknown | undefined> {
    const row = await this.db
      .prepare('SELECT value_json AS valueJson FROM app_scoped_kv WHERE app_id = ? AND key = ?')
      .bind(appId, key)
      .first();
    if (row === null || typeof row['valueJson'] !== 'string') return undefined;
    return parseSafeJson(row['valueJson']);
  }

  async put(appId: string, key: string, valueJson: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO app_scoped_kv(app_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(app_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .bind(appId, key, valueJson, new Date().toISOString())
      .run();
  }

  async delete(appId: string, key: string): Promise<boolean> {
    const res = await this.db
      .prepare('DELETE FROM app_scoped_kv WHERE app_id = ? AND key = ?')
      .bind(appId, key)
      .run();
    return res.meta.changes > 0;
  }

  async list(appId: string, prefix = ''): Promise<readonly string[]> {
    const rows = (
      await this.db
        .prepare('SELECT key AS key FROM app_scoped_kv WHERE app_id = ? ORDER BY key ASC')
        .bind(appId)
        .all()
    ).results;
    const keys: string[] = [];
    for (const row of rows) {
      const k = row['key'];
      if (typeof k === 'string' && (prefix.length === 0 || k.startsWith(prefix))) {
        keys.push(k);
      }
    }
    return keys;
  }
}

export interface AppScopedCapabilityBridge {
  readonly appId: string;
  get(key: string): Promise<unknown | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<readonly string[]>;
  fetch(request: Request): Promise<Response>;
}

function jsonResponse(
  status: number,
  payload: unknown,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...BASELINE_SECURITY_HEADERS,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      ...extra,
    },
  });
}

export function createAppScopedCapabilityBridge(options: {
  readonly appId: string;
  readonly store: AppScopedKvStore;
}): AppScopedCapabilityBridge {
  const scopedAppId = assertValidAppId(options.appId);
  const store = options.store;

  const get = async (key: string): Promise<unknown | undefined> => {
    return store.get(scopedAppId, assertValidKey(key));
  };

  const put = async (key: string, value: unknown): Promise<void> => {
    const validKey = assertValidKey(key);
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error('aiapp-core: capability bridge value must be JSON-serializable');
    }
    if (new TextEncoder().encode(serialized).byteLength > MAX_VALUE_JSON_BYTES) {
      throw new Error(`aiapp-core: capability bridge value exceeds ${String(MAX_VALUE_JSON_BYTES)} bytes`);
    }
    // Validate JSON round-trip against prototype-pollution keys
    parseSafeJson(serialized);
    await store.put(scopedAppId, validKey, serialized);
  };

  const del = async (key: string): Promise<boolean> => {
    return store.delete(scopedAppId, assertValidKey(key));
  };

  const list = async (prefix?: string): Promise<readonly string[]> => {
    if (prefix !== undefined && CONTROL_CHAR_RE.test(prefix)) {
      throw new Error('aiapp-core: invalid capability bridge prefix');
    }
    return store.list(scopedAppId, prefix);
  };

  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    if (url.pathname === '/kv') {
      if (method !== 'GET') {
        return jsonResponse(405, { error: 'method_not_allowed' }, { allow: 'GET' });
      }
      const prefix = url.searchParams.get('prefix') ?? undefined;
      try {
        return jsonResponse(200, { appId: scopedAppId, keys: await list(prefix) });
      } catch (err) {
        return jsonResponse(400, { error: 'invalid_key', detail: err instanceof Error ? err.message : 'invalid' });
      }
    }
    if (url.pathname.startsWith('/kv/')) {
      let decodedKey: string;
      try {
        decodedKey = decodeURIComponent(url.pathname.slice('/kv/'.length));
        assertValidKey(decodedKey);
      } catch {
        return jsonResponse(400, { error: 'invalid_key' });
      }
      if (method === 'GET') {
        const value = await get(decodedKey);
        return value === undefined
          ? jsonResponse(404, { error: 'not_found' })
          : jsonResponse(200, { appId: scopedAppId, key: decodedKey, value });
      }
      if (method === 'PUT') {
        try {
          const bodyText = await readBoundedBridgeBody(request, MAX_VALUE_JSON_BYTES);
          const parsed = parseSafeJson(bodyText);
          await put(decodedKey, parsed);
          return jsonResponse(200, { ok: true, appId: scopedAppId, key: decodedKey });
        } catch (err) {
          if (err instanceof CapabilityBridgeBodyTooLargeError) {
            return jsonResponse(413, {
              error: 'value_too_large',
              detail: `aiapp-core: capability bridge value exceeds ${String(MAX_VALUE_JSON_BYTES)} bytes`,
            });
          }
          return jsonResponse(400, { error: 'invalid_value', detail: err instanceof Error ? err.message : 'invalid' });
        }
      }
      if (method === 'DELETE') {
        const deleted = await del(decodedKey);
        return jsonResponse(200, { ok: true, deleted });
      }
      return jsonResponse(405, { error: 'method_not_allowed' }, { allow: 'GET, PUT, DELETE' });
    }
    return jsonResponse(404, { error: 'not_found' });
  };

  return { appId: scopedAppId, get, put, delete: del, list, fetch };
}
