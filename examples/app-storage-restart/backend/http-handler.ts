import {
  InvalidStorageInputError,
  StorageUnavailableError,
  type AppStorageScope,
  type SqliteAppKvStore,
} from './sqlite-store.js';

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidStorageInputError('request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

async function parseJsonObject(req: Request): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new InvalidStorageInputError('request body must be valid JSON');
  }
  return asRecord(raw);
}

/**
 * Create a closure-scoped HTTP handler for one `(appId, environment)` pair.
 * `appId` and `environment` are bound strictly from `scope` and never read from request payloads.
 */
export function createScopedStorageHandler(
  store: SqliteAppKvStore,
  scope: AppStorageScope,
): (req: Request) => Promise<Response> {
  if (!scope || typeof scope.appId !== 'string' || scope.appId.length === 0) {
    throw new InvalidStorageInputError('scope.appId must be a non-empty string');
  }
  if (typeof scope.environment !== 'string' || scope.environment.length === 0) {
    throw new InvalidStorageInputError('scope.environment must be a non-empty string');
  }

  // Freeze scope inside closure so request payloads can never override appId/environment.
  const boundScope: AppStorageScope = {
    appId: scope.appId,
    environment: scope.environment,
  };

  return async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname;
    const isKnownEndpoint =
      pathname === '/kv/load-all' ||
      pathname === '/kv/put-record' ||
      pathname === '/kv/delete-record' ||
      pathname === '/kv/delete-records' ||
      pathname === '/kv/set-global';

    if (!isKnownEndpoint) {
      return jsonResponse(404, { ok: false, error: 'not_found' });
    }
    if (req.method.toUpperCase() !== 'POST') {
      return jsonResponse(405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' });
    }

    try {
      const body = await parseJsonObject(req);

      switch (pathname) {
        case '/kv/load-all': {
          if (typeof body['hasGlobal'] !== 'boolean') {
            throw new InvalidStorageInputError('hasGlobal must be a boolean');
          }
          const result = store.loadAll(
            boundScope,
            body['unit'] as string,
            body['tables'] as readonly string[],
            body['hasGlobal'],
          );
          return jsonResponse(200, {
            ok: true,
            tables: result.tables,
            global: result.global,
          });
        }

        case '/kv/put-record': {
          if (!Object.hasOwn(body, 'value') || body['value'] === undefined) {
            throw new InvalidStorageInputError('value is required');
          }
          store.putRecord(
            boundScope,
            body['unit'] as string,
            body['table'] as string,
            body['key'] as string,
            body['value'],
          );
          return jsonResponse(200, { ok: true });
        }

        case '/kv/delete-record': {
          store.deleteRecord(
            boundScope,
            body['unit'] as string,
            body['table'] as string,
            body['key'] as string,
          );
          return jsonResponse(200, { ok: true });
        }

        case '/kv/delete-records': {
          store.deleteRecords(
            boundScope,
            body['unit'] as string,
            body['table'] as string,
            body['keys'] as readonly string[],
          );
          return jsonResponse(200, { ok: true });
        }

        case '/kv/set-global': {
          if (!Object.hasOwn(body, 'value') || body['value'] === undefined) {
            throw new InvalidStorageInputError('value is required');
          }
          store.setGlobal(boundScope, body['unit'] as string, body['value']);
          return jsonResponse(200, { ok: true });
        }

        default:
          return jsonResponse(404, { ok: false, error: 'not_found' });
      }
    } catch (err) {
      if (err instanceof InvalidStorageInputError) {
        return jsonResponse(400, {
          ok: false,
          error: 'invalid_request',
          detail: err.message,
        });
      }
      if (err instanceof StorageUnavailableError) {
        return jsonResponse(503, {
          ok: false,
          error: 'storage_unavailable',
          detail: err.message,
        });
      }
      const detail = err instanceof Error ? err.message : String(err);
      return jsonResponse(503, {
        ok: false,
        error: 'storage_unavailable',
        detail,
      });
    }
  };
}
