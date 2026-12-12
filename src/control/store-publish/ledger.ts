// Storage-free ledger judgment for store-publish operations: the deterministic
// request hash and the stored terminal-response contract. Shared by the Node
// sqlite control plane (store-publish/operate.ts) and the D1 CAS write face
// (store-publish/d1-operations.ts) so both faces answer replay idempotency and
// conflict detection with one implementation.
import { ContractError } from '../../contracts/errors.js';
import { forbiddenJsonKeyOf, parseSafeJson } from '../../contracts/safe-json.js';
import { digestOfJson } from '../../contracts/hash.js';
import type { Digest } from '../../contracts/types.js';
import type { StorePublishResult } from './types.js';

export interface LedgerRow {
  publisher: string;
  operationId: string;
  requestHash: string;
  status: string;
  releaseId: string;
  generation: number;
  responseJson: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Deterministic request hash over `{ appId, environment, candidateReleaseId, expectedGeneration }`
 * using `digestOfJson` (`"sha256:" + sha256Hex(canonicalJson(...))`).
 */
export function computeStorePublishRequestHash(input: {
  appId: string;
  environment: string;
  candidateReleaseId: string;
  expectedGeneration: number;
}): Digest {
  return digestOfJson({
    appId: input.appId,
    environment: input.environment,
    candidateReleaseId: input.candidateReleaseId,
    expectedGeneration: input.expectedGeneration,
  });
}

export function parseStoredPublishResult(row: LedgerRow): StorePublishResult {
  let parsed: unknown;
  try {
    parsed = parseSafeJson(row.responseJson);
  } catch (err) {
    if (forbiddenJsonKeyOf(err)) {
      throw new ContractError(
        `storePublishOperation: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) contains forbidden key "${err.key}"`,
      );
    }
    throw new ContractError(
      `storePublishOperation: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) is invalid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ContractError(
      `storePublishOperation: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) is not an object`,
    );
  }
  const rec: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
  if (
    rec['status'] !== 'published' ||
    typeof rec['releaseId'] !== 'string' ||
    typeof rec['generation'] !== 'number' ||
    !Number.isSafeInteger(rec['generation']) ||
    rec['generation'] < 0 ||
    typeof rec['origin'] !== 'string' ||
    typeof rec['activatedAt'] !== 'string'
  ) {
    throw new ContractError(
      `storePublishOperation: store_publish_operations.response_json for (${row.publisher}, ${row.operationId}) has unexpected shape`,
    );
  }
  return {
    status: 'published',
    duplicate: typeof rec['duplicate'] === 'boolean' ? rec['duplicate'] : false,
    releaseId: rec['releaseId'],
    generation: rec['generation'],
    origin: rec['origin'],
    activatedAt: rec['activatedAt'],
  };
}
