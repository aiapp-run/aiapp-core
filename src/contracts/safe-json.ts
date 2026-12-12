import { DuplicateJsonObjectKeyError, parseJsonRejectingDuplicateKeys } from './duplicate-json.mjs';

/**
 * Shared JSON boundary for the src tree: every untrusted or on-disk JSON
 * document is parsed here with duplicate-aware JSON parsing, so
 * prototype-pollution keys and unbounded nesting are refused before any field
 * is read. Dependency-free by design so the Worker bundle graph stays free of
 * `node:` imports (the `parseJsonText` choke point in src/build pulls
 * `node:fs` through artifact-hygiene and cannot serve the runtime face).
 */
export const SAFE_JSON_MAX_DEPTH = 64;

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export class UnsafeJsonError extends Error {
  readonly reason: 'duplicate-key' | 'forbidden-key' | 'too-deep' | 'not-an-object';
  /** The offending object key for `forbidden-key`, null for every other reason. */
  readonly key: string | null;
  /**
   * Document path from the root to the refused position for `forbidden-key`
   * (the containing object) and `too-deep` (the over-deep node), `''` at the
   * root; null for every other reason. The error message stays reason-only, so
   * pinned refusal contracts keep matching verbatim.
   */
  readonly path: string | null;

  constructor(
    reason: 'duplicate-key' | 'forbidden-key' | 'too-deep' | 'not-an-object',
    key: string | null = null,
    path: string | null = null,
  ) {
    super(reason === 'duplicate-key' ? 'unsafe JSON payload: duplicate JSON object key' : `unsafe JSON payload: ${reason}`);
    this.name = 'UnsafeJsonError';
    this.reason = reason;
    this.key = key;
    this.path = path;
  }
}

/** A `parseSafeJson` refusal for a prototype-pollution key: `key` and `path` are always set. */
export interface ForbiddenJsonKeyError extends UnsafeJsonError {
  readonly reason: 'forbidden-key';
  readonly key: string;
  readonly path: string;
}

export function forbiddenJsonKeyOf(err: unknown): err is ForbiddenJsonKeyError {
  return err instanceof UnsafeJsonError && err.reason === 'forbidden-key' && err.key !== null;
}

/** Deepest object/array nesting level of a JSON-compatible value (root = 1), matching parseSafeJson's depth accounting. */
export function maxJsonDepth(value: unknown): number {
  let max = 0;
  const pending: Array<{ readonly value: unknown; readonly depth: number }> = [{ value, depth: 1 }];
  for (;;) {
    const item = pending.pop();
    if (item === undefined) return max;
    if (item.value === null || typeof item.value !== 'object') continue;
    if (max < item.depth) max = item.depth;
    if (Array.isArray(item.value)) {
      for (const element of item.value) {
        pending.push({ value: element, depth: item.depth + 1 });
      }
      continue;
    }
    for (const key of Object.getOwnPropertyNames(item.value)) {
      pending.push({ value: Reflect.get(item.value, key), depth: item.depth + 1 });
    }
  }
}

interface JsonCursor {
  readonly value: unknown;
  readonly depth: number;
  readonly parent: JsonCursor | null;
  readonly step: string;
}

function documentPath(cursor: JsonCursor): string {
  let path = '';
  for (let at = cursor; at.parent !== null; at = at.parent) {
    path = at.step + path;
  }
  return path;
}

export function parseSafeJson(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = parseJsonRejectingDuplicateKeys(text);
  } catch (error) {
    if (error instanceof DuplicateJsonObjectKeyError) throw new UnsafeJsonError('duplicate-key');
    throw error;
  }
  const root: JsonCursor = { value: parsed, depth: 1, parent: null, step: '' };
  const pending: JsonCursor[] = [root];
  for (;;) {
    const cursor = pending.pop();
    if (cursor === undefined) return parsed;
    if (cursor.value === null || typeof cursor.value !== 'object') continue;
    if (cursor.depth > SAFE_JSON_MAX_DEPTH) throw new UnsafeJsonError('too-deep', null, documentPath(cursor));
    if (Array.isArray(cursor.value)) {
      for (const [index, element] of cursor.value.entries()) {
        pending.push({ value: element, depth: cursor.depth + 1, parent: cursor, step: `[${String(index)}]` });
      }
      continue;
    }
    for (const key of Object.getOwnPropertyNames(cursor.value)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) throw new UnsafeJsonError('forbidden-key', key, documentPath(cursor));
      pending.push({ value: Reflect.get(cursor.value, key), depth: cursor.depth + 1, parent: cursor, step: `.${key}` });
    }
  }
}
