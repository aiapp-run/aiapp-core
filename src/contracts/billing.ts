import { ContractError } from './errors.js';
import { expectKnownFields, expectObject, fmt } from './validate.js';

export const BILLING_HOST_PATHS = {
  balance: '/_aiapp/billing/balance',
  quote: '/_aiapp/billing/quote',
  reserve: '/_aiapp/billing/reserve',
  settle: '/_aiapp/billing/settle',
  release: '/_aiapp/billing/release',
} as const;

export type BillingPayer = 'user' | 'app_sponsor_pool';
export type BillingMode = 'free' | 'metered';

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
      readonly code: 'insufficient_credits' | 'amount_mismatch' | 'billing_unavailable';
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
  return {
    userId: expectSafeId(obj['userId'], `${where}.userId`),
    appId: expectSafeId(obj['appId'], `${where}.appId`),
    operationId: expectSafeId(obj['operationId'], `${where}.operationId`),
    maxMilliCredits: expectNonNegativeSafeInt(obj['maxMilliCredits'], `${where}.maxMilliCredits`),
    reason: expectReason(obj['reason'], `${where}.reason`),
    ...(payer !== undefined ? { payer } : {}),
    ...(rootCallId !== undefined ? { rootCallId } : {}),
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
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    if (!/^[0-9]+$/.test(trimmed) || Number(trimmed) > MAX_RESPONSE_BYTES) {
      cancelBody(res);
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
    text = await res.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
      return null;
    }
  }
  if (text.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(text);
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
        return {
          ok: false,
          status: 402,
          code: 'insufficient_credits',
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
