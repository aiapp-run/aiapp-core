import { ContractError } from './errors.js';
import { parseSafeJson } from './safe-json.js';
import { expectKnownFields, expectObject, fmt } from './validate.js';

export const BILLING_HOST_PATHS = {
  balance: '/_aiapp/billing/balance',
  quote: '/_aiapp/billing/quote',
  reserve: '/_aiapp/billing/reserve',
  settle: '/_aiapp/billing/settle',
  release: '/_aiapp/billing/release',
} as const;

export type BillingPayer = 'user' | 'app_sponsor_pool';
export type ServiceBillingPolicy = 'caller_pays' | 'app_sponsor_pool';
export type BillingMode = 'free' | 'metered';

export function billingPayerForPolicy(policy?: ServiceBillingPolicy): BillingPayer {
  return policy === 'app_sponsor_pool' ? 'app_sponsor_pool' : 'user';
}

export interface CallChainBudgetEnvelope {
  readonly rootCallId: string;
  readonly maxBudgetMilliCredits: number;
  readonly defaultPayer?: BillingPayer;
}

export interface BillingBalanceRequest {
  readonly userId: string;
  readonly appId: string;
  readonly payer?: BillingPayer;
}

export interface BillingBalanceResult {
  readonly mode: BillingMode;
  readonly availableMilliCredits: number;
  readonly reservedMilliCredits: number;
  readonly topupUrl: string | null;
}

export interface BillingQuoteRequest {
  readonly userId: string;
  readonly appId: string;
  readonly estimatedMilliCredits: number;
  readonly payer?: BillingPayer;
}

export interface BillingQuoteResult {
  readonly mode: BillingMode;
  readonly estimatedMilliCredits: number;
  readonly availableMilliCredits: number;
  readonly sufficient: boolean;
  readonly shortfallMilliCredits: number;
  readonly topupUrl: string | null;
}

export interface BillingReserveRequest {
  readonly userId: string;
  readonly appId: string;
  readonly operationId: string;
  readonly maxMilliCredits: number;
  readonly reason: string;
  readonly payer?: BillingPayer;
  readonly rootCallId?: string;
  readonly maxBudgetMilliCredits?: number;
}

export type BillingReserveResult =
  | {
      readonly ok: true;
      readonly mode: BillingMode;
      readonly reservedMilliCredits: number;
      readonly alreadyReserved: boolean;
      readonly availableMilliCredits: number;
    }
  | {
      readonly ok: false;
      readonly status: 402 | 409 | 503;
      readonly code: 'insufficient_credits' | 'budget_exceeded' | 'amount_mismatch' | 'billing_unavailable';
      readonly shortfallMilliCredits?: number;
      readonly topupUrl?: string | null;
    };

export interface BillingSettleRequest {
  readonly userId: string;
  readonly appId: string;
  readonly operationId: string;
  readonly actualMilliCredits: number;
  readonly rebateMilliCredits?: number;
  readonly payer?: BillingPayer;
  readonly rootCallId?: string;
}

export type BillingSettleResult =
  | {
      readonly ok: true;
      readonly mode: BillingMode;
      readonly chargedMilliCredits: number;
      readonly refundedMilliCredits: number;
      readonly alreadySettled: boolean;
      readonly availableMilliCredits: number;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 503;
      readonly code: 'reservation_not_found' | 'invalid_reservation_state' | 'billing_unavailable';
    };

export interface BillingReleaseRequest {
  readonly userId: string;
  readonly appId: string;
  readonly operationId: string;
  readonly payer?: BillingPayer;
}

export type BillingReleaseResult =
  | {
      readonly ok: true;
      readonly mode: BillingMode;
      readonly releasedMilliCredits: number;
      readonly alreadyReleased: boolean;
      readonly availableMilliCredits: number;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 503;
      readonly code: 'reservation_not_found' | 'invalid_reservation_state' | 'billing_unavailable';
    };

export interface BillingHostContract {
  getBalance(input: BillingBalanceRequest): Promise<BillingBalanceResult>;
  quote(input: BillingQuoteRequest): Promise<BillingQuoteResult>;
  reserve(input: BillingReserveRequest): Promise<BillingReserveResult>;
  settle(input: BillingSettleRequest): Promise<BillingSettleResult>;
  release(input: BillingReleaseRequest): Promise<BillingReleaseResult>;
}

export interface BillingFetcher {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function expectSafeId(value: unknown, where: string): string {
  if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value) || !SAFE_ID_RE.test(value)) {
    throw new ContractError(`${where}: expected a safe identifier (1-128 chars), got ${fmt(value)}`);
  }
  return value;
}

function expectReason(value: unknown, where: string): string {
  if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value)) {
    throw new ContractError(`${where}: expected a printable string, got ${fmt(value)}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    throw new ContractError(`${where}: must be 1-200 characters`);
  }
  return trimmed;
}

function expectNonNegativeSafeInt(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ContractError(`${where}: expected a non-negative safe integer, got ${fmt(value)}`);
  }
  return value;
}

function parseOptionalPayer(value: unknown, where: string): BillingPayer | undefined {
  if (value === undefined) return undefined;
  if (value === 'user' || value === 'app_sponsor_pool') return value;
  throw new ContractError(`${where}: expected "user" or "app_sponsor_pool", got ${fmt(value)}`);
}

const BALANCE_FIELDS = ['userId', 'appId', 'payer'] as const;
const QUOTE_FIELDS = ['userId', 'appId', 'estimatedMilliCredits', 'payer'] as const;
const RESERVE_FIELDS = [
  'userId',
  'appId',
  'operationId',
  'maxMilliCredits',
  'reason',
  'payer',
  'rootCallId',
  'maxBudgetMilliCredits',
] as const;
const SETTLE_FIELDS = [
  'userId',
  'appId',
  'operationId',
  'actualMilliCredits',
  'rebateMilliCredits',
  'payer',
  'rootCallId',
] as const;
const RELEASE_FIELDS = ['userId', 'appId', 'operationId', 'payer'] as const;

export function parseBillingBalanceRequest(
  raw: unknown,
  where = 'billingBalanceRequest',
): BillingBalanceRequest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, BALANCE_FIELDS);
  const payer = parseOptionalPayer(obj['payer'], `${where}.payer`);
  return {
    userId: expectSafeId(obj['userId'], `${where}.userId`),
    appId: expectSafeId(obj['appId'], `${where}.appId`),
    ...(payer !== undefined ? { payer } : {}),
  };
}

export function parseBillingQuoteRequest(
  raw: unknown,
  where = 'billingQuoteRequest',
): BillingQuoteRequest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, QUOTE_FIELDS);
  const payer = parseOptionalPayer(obj['payer'], `${where}.payer`);
  return {
    userId: expectSafeId(obj['userId'], `${where}.userId`),
    appId: expectSafeId(obj['appId'], `${where}.appId`),
    estimatedMilliCredits: expectNonNegativeSafeInt(
      obj['estimatedMilliCredits'],
      `${where}.estimatedMilliCredits`,
    ),
    ...(payer !== undefined ? { payer } : {}),
  };
}

export function parseBillingReserveRequest(
  raw: unknown,
  where = 'billingReserveRequest',
): BillingReserveRequest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, RESERVE_FIELDS);
  const payer = parseOptionalPayer(obj['payer'], `${where}.payer`);
  const rootCallId =
    obj['rootCallId'] === undefined ? undefined : expectSafeId(obj['rootCallId'], `${where}.rootCallId`);
  const maxBudgetMilliCredits =
    obj['maxBudgetMilliCredits'] === undefined
      ? undefined
      : expectNonNegativeSafeInt(obj['maxBudgetMilliCredits'], `${where}.maxBudgetMilliCredits`);
  return {
    userId: expectSafeId(obj['userId'], `${where}.userId`),
    appId: expectSafeId(obj['appId'], `${where}.appId`),
    operationId: expectSafeId(obj['operationId'], `${where}.operationId`),
    maxMilliCredits: expectNonNegativeSafeInt(obj['maxMilliCredits'], `${where}.maxMilliCredits`),
    reason: expectReason(obj['reason'], `${where}.reason`),
    ...(payer !== undefined ? { payer } : {}),
    ...(rootCallId !== undefined ? { rootCallId } : {}),
    ...(maxBudgetMilliCredits !== undefined ? { maxBudgetMilliCredits } : {}),
  };
}

export function parseBillingSettleRequest(
  raw: unknown,
  where = 'billingSettleRequest',
): BillingSettleRequest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, SETTLE_FIELDS);
  const payer = parseOptionalPayer(obj['payer'], `${where}.payer`);
  const rebateMilliCredits =
    obj['rebateMilliCredits'] === undefined
      ? undefined
      : expectNonNegativeSafeInt(obj['rebateMilliCredits'], `${where}.rebateMilliCredits`);
  const rootCallId =
    obj['rootCallId'] === undefined ? undefined : expectSafeId(obj['rootCallId'], `${where}.rootCallId`);
  return {
    userId: expectSafeId(obj['userId'], `${where}.userId`),
    appId: expectSafeId(obj['appId'], `${where}.appId`),
    operationId: expectSafeId(obj['operationId'], `${where}.operationId`),
    actualMilliCredits: expectNonNegativeSafeInt(obj['actualMilliCredits'], `${where}.actualMilliCredits`),
    ...(rebateMilliCredits !== undefined ? { rebateMilliCredits } : {}),
    ...(payer !== undefined ? { payer } : {}),
    ...(rootCallId !== undefined ? { rootCallId } : {}),
  };
}

export function parseBillingReleaseRequest(
  raw: unknown,
  where = 'billingReleaseRequest',
): BillingReleaseRequest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, RELEASE_FIELDS);
  const payer = parseOptionalPayer(obj['payer'], `${where}.payer`);
  return {
    userId: expectSafeId(obj['userId'], `${where}.userId`),
    appId: expectSafeId(obj['appId'], `${where}.appId`),
    operationId: expectSafeId(obj['operationId'], `${where}.operationId`),
    ...(payer !== undefined ? { payer } : {}),
  };
}

export function createNoopFreeBillingHost(): BillingHostContract {
  return {
    async getBalance(input) {
      parseBillingBalanceRequest(input);
      return {
        mode: 'free',
        availableMilliCredits: 0,
        reservedMilliCredits: 0,
        topupUrl: null,
      };
    },
    async quote(input) {
      const parsed = parseBillingQuoteRequest(input);
      return {
        mode: 'free',
        estimatedMilliCredits: parsed.estimatedMilliCredits,
        availableMilliCredits: 0,
        sufficient: true,
        shortfallMilliCredits: 0,
        topupUrl: null,
      };
    },
    async reserve(input) {
      parseBillingReserveRequest(input);
      return {
        ok: true,
        mode: 'free',
        reservedMilliCredits: 0,
        alreadyReserved: false,
        availableMilliCredits: 0,
      };
    },
    async settle(input) {
      parseBillingSettleRequest(input);
      return {
        ok: true,
        mode: 'free',
        chargedMilliCredits: 0,
        refundedMilliCredits: 0,
        alreadySettled: false,
        availableMilliCredits: 0,
      };
    },
    async release(input) {
      parseBillingReleaseRequest(input);
      return {
        ok: true,
        mode: 'free',
        releasedMilliCredits: 0,
        alreadyReleased: false,
        availableMilliCredits: 0,
      };
    },
  };
}

export function createFailClosedBillingHost(): BillingHostContract {
  return {
    async getBalance(input) {
      parseBillingBalanceRequest(input);
      return {
        mode: 'metered',
        availableMilliCredits: 0,
        reservedMilliCredits: 0,
        topupUrl: null,
      };
    },
    async quote(input) {
      const parsed = parseBillingQuoteRequest(input);
      return {
        mode: 'metered',
        estimatedMilliCredits: parsed.estimatedMilliCredits,
        availableMilliCredits: 0,
        sufficient: false,
        shortfallMilliCredits: parsed.estimatedMilliCredits,
        topupUrl: null,
      };
    },
    async reserve(input) {
      parseBillingReserveRequest(input);
      return { ok: false, status: 503, code: 'billing_unavailable' };
    },
    async settle(input) {
      parseBillingSettleRequest(input);
      return { ok: false, status: 503, code: 'billing_unavailable' };
    },
    async release(input) {
      parseBillingReleaseRequest(input);
      return { ok: false, status: 503, code: 'billing_unavailable' };
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cancelBody(res: Response): void {
  void res.body?.cancel().catch(() => {});
}

async function readBoundedJsonRecord(res: Response): Promise<Record<string, unknown> | null> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    cancelBody(res);
    return null;
  }
  const rawLength = res.headers.get('content-length');
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    const declared = Number(trimmed);
    if (!/^[0-9]+$/.test(trimmed) || !Number.isSafeInteger(declared) || declared > MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }
  let text: string;
  if (res.body !== null) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let total = 0;
    const chunks: string[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      text = chunks.join('');
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_RESPONSE_BYTES) {
      return null;
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return null;
    }
  }
  if (text.trim().length === 0) return null;
  try {
    const parsed: unknown = parseSafeJson(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readSafeIntField(obj: Record<string, unknown>, key: string): number | null {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function readModeField(obj: Record<string, unknown>): BillingMode | null {
  const val = Object.hasOwn(obj, keyOfMode) ? obj[keyOfMode] : undefined;
  return val === 'free' || val === 'metered' ? val : null;
}
const keyOfMode = 'mode';

function readNullableUrlField(obj: Record<string, unknown>, key: string): string | null | undefined {
  if (!Object.hasOwn(obj, key)) return null;
  const val = obj[key];
  if (val === null) return null;
  if (typeof val !== 'string' || CONTROL_CHAR_RE.test(val) || val.length > 2048) return undefined;
  try {
    const parsed = new URL(val);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return undefined;
    }
    return val;
  } catch {
    return undefined;
  }
}

export function createHttpBillingHostClient(
  fetcher: BillingFetcher,
  options: {
    readonly baseUrl?: string;
    readonly serviceToken?: string;
    readonly timeoutMs?: number;
  } = {},
): BillingHostContract {
  const baseUrl = (options.baseUrl ?? 'https://billing.aiapp.internal').replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const postRpc = async (
    path: string,
    payload: object,
  ): Promise<{ readonly status: number; readonly body: Record<string, unknown> | null }> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (options.serviceToken !== undefined && options.serviceToken.trim().length > 0) {
      headers['x-aiapp-billing-token'] = options.serviceToken.trim();
    }
    try {
      const res = await fetcher.fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        cancelBody(res);
        return { status: 503, body: null };
      }
      const body = await readBoundedJsonRecord(res);
      return { status: res.status, body };
    } catch {
      return { status: 503, body: null };
    }
  };

  return {
    async getBalance(input) {
      const parsed = parseBillingBalanceRequest(input);
      const res = await postRpc(BILLING_HOST_PATHS.balance, parsed);
      if (res.status !== 200 || res.body === null) {
        return { mode: 'metered', availableMilliCredits: 0, reservedMilliCredits: 0, topupUrl: null };
      }
      const mode = readModeField(res.body);
      const availableMilliCredits = readSafeIntField(res.body, 'availableMilliCredits');
      const reservedMilliCredits = readSafeIntField(res.body, 'reservedMilliCredits');
      const topupUrl = readNullableUrlField(res.body, 'topupUrl');
      if (
        mode === null ||
        availableMilliCredits === null ||
        reservedMilliCredits === null ||
        topupUrl === undefined
      ) {
        return { mode: 'metered', availableMilliCredits: 0, reservedMilliCredits: 0, topupUrl: null };
      }
      return { mode, availableMilliCredits, reservedMilliCredits, topupUrl };
    },

    async quote(input) {
      const parsed = parseBillingQuoteRequest(input);
      const res = await postRpc(BILLING_HOST_PATHS.quote, parsed);
      if (res.status !== 200 || res.body === null) {
        return {
          mode: 'metered',
          estimatedMilliCredits: parsed.estimatedMilliCredits,
          availableMilliCredits: 0,
          sufficient: false,
          shortfallMilliCredits: parsed.estimatedMilliCredits,
          topupUrl: null,
        };
      }
      const mode = readModeField(res.body);
      const estimatedMilliCredits = readSafeIntField(res.body, 'estimatedMilliCredits');
      const availableMilliCredits = readSafeIntField(res.body, 'availableMilliCredits');
      const shortfallMilliCredits = readSafeIntField(res.body, 'shortfallMilliCredits');
      const sufficient = Object.hasOwn(res.body, 'sufficient') ? res.body['sufficient'] : undefined;
      const topupUrl = readNullableUrlField(res.body, 'topupUrl');
      if (
        mode === null ||
        estimatedMilliCredits === null ||
        availableMilliCredits === null ||
        shortfallMilliCredits === null ||
        typeof sufficient !== 'boolean' ||
        topupUrl === undefined
      ) {
        return {
          mode: 'metered',
          estimatedMilliCredits: parsed.estimatedMilliCredits,
          availableMilliCredits: 0,
          sufficient: false,
          shortfallMilliCredits: parsed.estimatedMilliCredits,
          topupUrl: null,
        };
      }
      return {
        mode,
        estimatedMilliCredits,
        availableMilliCredits,
        sufficient,
        shortfallMilliCredits,
        topupUrl,
      };
    },

    async reserve(input) {
      const parsed = parseBillingReserveRequest(input);
      const res = await postRpc(BILLING_HOST_PATHS.reserve, parsed);
      if (res.status === 200 && res.body !== null) {
        const mode = readModeField(res.body);
        const reservedMilliCredits = readSafeIntField(res.body, 'reservedMilliCredits');
        const availableMilliCredits = readSafeIntField(res.body, 'availableMilliCredits');
        const alreadyReserved = Object.hasOwn(res.body, 'alreadyReserved')
          ? res.body['alreadyReserved']
          : undefined;
        if (
          mode !== null &&
          reservedMilliCredits !== null &&
          availableMilliCredits !== null &&
          typeof alreadyReserved === 'boolean'
        ) {
          return {
            ok: true,
            mode,
            reservedMilliCredits,
            alreadyReserved,
            availableMilliCredits,
          };
        }
      }
      if (res.status === 402) {
        const shortfall =
          res.body !== null ? readSafeIntField(res.body, 'shortfallMilliCredits') ?? undefined : undefined;
        const topupUrl = res.body !== null ? readNullableUrlField(res.body, 'topupUrl') : undefined;
        const code =
          res.body !== null && res.body['error'] === 'budget_exceeded'
            ? 'budget_exceeded'
            : 'insufficient_credits';
        return {
          ok: false,
          status: 402,
          code,
          ...(shortfall !== undefined ? { shortfallMilliCredits: shortfall } : {}),
          ...(topupUrl !== undefined ? { topupUrl } : {}),
        };
      }
      if (res.status === 409) {
        return { ok: false, status: 409, code: 'amount_mismatch' };
      }
      return { ok: false, status: 503, code: 'billing_unavailable' };
    },

    async settle(input) {
      const parsed = parseBillingSettleRequest(input);
      const res = await postRpc(BILLING_HOST_PATHS.settle, parsed);
      if (res.status === 200 && res.body !== null) {
        const mode = readModeField(res.body);
        const chargedMilliCredits = readSafeIntField(res.body, 'chargedMilliCredits');
        const refundedMilliCredits = readSafeIntField(res.body, 'refundedMilliCredits');
        const availableMilliCredits = readSafeIntField(res.body, 'availableMilliCredits');
        const alreadySettled = Object.hasOwn(res.body, 'alreadySettled')
          ? res.body['alreadySettled']
          : undefined;
        if (
          mode !== null &&
          chargedMilliCredits !== null &&
          refundedMilliCredits !== null &&
          availableMilliCredits !== null &&
          typeof alreadySettled === 'boolean'
        ) {
          return {
            ok: true,
            mode,
            chargedMilliCredits,
            refundedMilliCredits,
            alreadySettled,
            availableMilliCredits,
          };
        }
      }
      if (res.status === 404) {
        return { ok: false, status: 404, code: 'reservation_not_found' };
      }
      if (res.status === 409) {
        return { ok: false, status: 409, code: 'invalid_reservation_state' };
      }
      return { ok: false, status: 503, code: 'billing_unavailable' };
    },

    async release(input) {
      const parsed = parseBillingReleaseRequest(input);
      const res = await postRpc(BILLING_HOST_PATHS.release, parsed);
      if (res.status === 200 && res.body !== null) {
        const mode = readModeField(res.body);
        const releasedMilliCredits = readSafeIntField(res.body, 'releasedMilliCredits');
        const availableMilliCredits = readSafeIntField(res.body, 'availableMilliCredits');
        const alreadyReleased = Object.hasOwn(res.body, 'alreadyReleased')
          ? res.body['alreadyReleased']
          : undefined;
        if (
          mode !== null &&
          releasedMilliCredits !== null &&
          availableMilliCredits !== null &&
          typeof alreadyReleased === 'boolean'
        ) {
          return {
            ok: true,
            mode,
            releasedMilliCredits,
            alreadyReleased,
            availableMilliCredits,
          };
        }
      }
      if (res.status === 404) {
        return { ok: false, status: 404, code: 'reservation_not_found' };
      }
      if (res.status === 409) {
        return { ok: false, status: 409, code: 'invalid_reservation_state' };
      }
      return { ok: false, status: 503, code: 'billing_unavailable' };
    },
  };
}

/**
 * Enforces a Constitution §4.4 call-chain budget envelope over a BillingHostContract:
 * - Stamps/verifies `rootCallId` across all reserve/settle calls in the chain.
 * - Defaults `payer` to `envelope.defaultPayer` when the caller omits it.
 * - Tracks reserved/settled/released milli-credits across hops and fails closed
 *   with `402 insufficient_credits` before calling `inner.reserve` if a new
 *   reservation would exceed `envelope.maxBudgetMilliCredits`.
 */
export function createBudgetedBillingHost(
  inner: BillingHostContract,
  envelope: CallChainBudgetEnvelope,
): BillingHostContract {
  const rootCallId = expectSafeId(envelope.rootCallId, 'callChainBudgetEnvelope.rootCallId');
  const maxBudgetMilliCredits = expectNonNegativeSafeInt(
    envelope.maxBudgetMilliCredits,
    'callChainBudgetEnvelope.maxBudgetMilliCredits',
  );
  const defaultPayer = parseOptionalPayer(
    envelope.defaultPayer,
    'callChainBudgetEnvelope.defaultPayer',
  );

  interface BudgetLedgerEntry {
    reserved: number;
    settled?: number;
    released?: boolean;
  }

  const ledger = new Map<string, BudgetLedgerEntry>();

  const totalCommittedMilliCredits = (): number => {
    let total = 0;
    for (const entry of ledger.values()) {
      if (entry.released === true) continue;
      total += entry.settled ?? entry.reserved;
    }
    return total;
  };

  const operationKey = (appId: string, operationId: string): string => `${appId}\0${operationId}`;

  const resolveEffectivePayer = (payer?: BillingPayer): BillingPayer | undefined =>
    payer ?? defaultPayer;

  const assertMatchingRootCallId = (inputRootCallId: string | undefined, where: string): void => {
    if (inputRootCallId !== undefined && inputRootCallId !== rootCallId) {
      throw new ContractError(
        `${where}: rootCallId ${fmt(inputRootCallId)} does not match envelope rootCallId ${fmt(rootCallId)}`,
      );
    }
  };

  return {
    async getBalance(input) {
      const parsed = parseBillingBalanceRequest(input);
      const effectivePayer = resolveEffectivePayer(parsed.payer);
      return inner.getBalance({
        ...parsed,
        ...(effectivePayer !== undefined ? { payer: effectivePayer } : {}),
      });
    },

    async quote(input) {
      const parsed = parseBillingQuoteRequest(input);
      const effectivePayer = resolveEffectivePayer(parsed.payer);
      return inner.quote({
        ...parsed,
        ...(effectivePayer !== undefined ? { payer: effectivePayer } : {}),
      });
    },

    async reserve(input) {
      const parsed = parseBillingReserveRequest(input);
      assertMatchingRootCallId(parsed.rootCallId, 'billingReserveRequest.rootCallId');
      const effectivePayer = resolveEffectivePayer(parsed.payer);
      const key = operationKey(parsed.appId, parsed.operationId);
      const existing = ledger.get(key);
      const previousEntry = existing !== undefined ? { ...existing } : undefined;
      const committed = totalCommittedMilliCredits();
      if (existing === undefined || existing.released === true) {
        if (committed + parsed.maxMilliCredits > maxBudgetMilliCredits) {
          const remaining = Math.max(0, maxBudgetMilliCredits - committed);
          return {
            ok: false,
            status: 402,
            code: 'insufficient_credits',
            shortfallMilliCredits: parsed.maxMilliCredits - remaining,
          };
        }
        ledger.set(key, { reserved: parsed.maxMilliCredits });
      } else if (parsed.maxMilliCredits > existing.reserved) {
        const currentWeight = existing.settled ?? existing.reserved;
        if (committed - currentWeight + parsed.maxMilliCredits > maxBudgetMilliCredits) {
          const remaining = Math.max(0, maxBudgetMilliCredits - (committed - currentWeight));
          return {
            ok: false,
            status: 402,
            code: 'insufficient_credits',
            shortfallMilliCredits: parsed.maxMilliCredits - remaining,
          };
        }
        ledger.set(key, { ...existing, reserved: parsed.maxMilliCredits });
      }

      const rollback = (): void => {
        if (previousEntry === undefined) {
          ledger.delete(key);
        } else {
          ledger.set(key, previousEntry);
        }
      };

      let res: BillingReserveResult;
      try {
        res = await inner.reserve({
          ...parsed,
          rootCallId,
          ...(effectivePayer !== undefined ? { payer: effectivePayer } : {}),
        });
      } catch (err) {
        rollback();
        throw err;
      }
      if (!res.ok) {
        rollback();
      }
      return res;
    },

    async settle(input) {
      const parsed = parseBillingSettleRequest(input);
      assertMatchingRootCallId(parsed.rootCallId, 'billingSettleRequest.rootCallId');
      const effectivePayer = resolveEffectivePayer(parsed.payer);
      const res = await inner.settle({
        ...parsed,
        rootCallId,
        ...(effectivePayer !== undefined ? { payer: effectivePayer } : {}),
      });
      if (res.ok) {
        const key = operationKey(parsed.appId, parsed.operationId);
        const existing = ledger.get(key);
        if (existing !== undefined) {
          existing.settled = res.chargedMilliCredits;
        } else {
          ledger.set(key, {
            reserved: res.chargedMilliCredits,
            settled: res.chargedMilliCredits,
          });
        }
      }
      return res;
    },

    async release(input) {
      const parsed = parseBillingReleaseRequest(input);
      const effectivePayer = resolveEffectivePayer(parsed.payer);
      const res = await inner.release({
        ...parsed,
        ...(effectivePayer !== undefined ? { payer: effectivePayer } : {}),
      });
      if (res.ok) {
        const key = operationKey(parsed.appId, parsed.operationId);
        const existing = ledger.get(key);
        if (existing !== undefined) {
          existing.released = true;
        }
      }
      return res;
    },
  };
}
