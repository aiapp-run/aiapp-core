import { createServer } from 'node:net';

export const RESERVED_1975X_MIN = 19750;
export const RESERVED_1975X_MAX = 19759;

export interface PortBand {
  readonly min: number;
  readonly max: number;
}

export interface PickPortOptions {
  readonly min?: number;
  readonly max?: number;
  readonly allowReserved1975x?: boolean;
  readonly exclude?: ReadonlySet<number>;
  readonly host?: string;
}

export function isReserved1975xPort(port: number): boolean {
  return Number.isInteger(port) && port >= RESERVED_1975X_MIN && port <= RESERVED_1975X_MAX;
}

function parsePortInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new RangeError(`${label}: expected integer port in 1..65535, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new RangeError(`${label}: port ${n} out of range 1..65535`);
  }
  return n;
}

/**
 * Parse an optional port band from environment variables:
 * - `AIAPP_TEST_PORT_BAND="min-max"` (e.g. `"19700-19709"`)
 * - or `AIAPP_TEST_PORT_MIN` + `AIAPP_TEST_PORT_MAX`
 * Returns `null` when neither is set. Throws `RangeError` on malformed values.
 */
export function parseConfiguredPortBand(env: NodeJS.ProcessEnv = process.env): PortBand | null {
  const bandRaw = env.AIAPP_TEST_PORT_BAND?.trim();
  if (bandRaw !== undefined && bandRaw.length > 0) {
    const match = /^(\d+)\s*[-:]\s*(\d+)$/.exec(bandRaw);
    if (!match) {
      throw new RangeError(
        `AIAPP_TEST_PORT_BAND: expected "min-max" in 1..65535, got ${JSON.stringify(bandRaw)}`,
      );
    }
    const min = parsePortInt(match[1]!, 'AIAPP_TEST_PORT_BAND.min');
    const max = parsePortInt(match[2]!, 'AIAPP_TEST_PORT_BAND.max');
    if (min > max) {
      throw new RangeError(`AIAPP_TEST_PORT_BAND: min (${min}) must be <= max (${max})`);
    }
    return { min, max };
  }

  const minRaw = env.AIAPP_TEST_PORT_MIN?.trim();
  const maxRaw = env.AIAPP_TEST_PORT_MAX?.trim();
  if ((minRaw !== undefined && minRaw.length > 0) || (maxRaw !== undefined && maxRaw.length > 0)) {
    if (!minRaw || !maxRaw) {
      throw new RangeError(
        'AIAPP_TEST_PORT_MIN and AIAPP_TEST_PORT_MAX must both be set when configuring a port band',
      );
    }
    const min = parsePortInt(minRaw, 'AIAPP_TEST_PORT_MIN');
    const max = parsePortInt(maxRaw, 'AIAPP_TEST_PORT_MAX');
    if (min > max) {
      throw new RangeError(`AIAPP_TEST_PORT_MIN (${min}) must be <= AIAPP_TEST_PORT_MAX (${max})`);
    }
    return { min, max };
  }

  return null;
}

/** Band for a suite with a hardcoded fallback: `AIAPP_TEST_PORT_BAND` wins when configured, the fallback preserves today's behavior. */
export function testPortBand(fallback: PortBand): PortBand {
  return parseConfiguredPortBand() ?? fallback;
}

async function tryBindPort(port: number, host: string): Promise<number | null> {
  return await new Promise<number | null>((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', (err: NodeJS.ErrnoException) => {
      if (port !== 0 && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        resolve(null);
        return;
      }
      reject(err);
    });
    probe.listen(port, host, () => {
      const address = probe.address();
      const boundPort = address && typeof address === 'object' ? address.port : 0;
      probe.close(() => {
        if (boundPort > 0) {
          resolve(boundPort);
        } else {
          reject(new Error('pickPort: OS did not return a usable port'));
        }
      });
    });
  });
}

/**
 * In-band unique allocation state (P19 Seat 1 root fix for the scenario9
 * duplicate-port flake): the probe binds and closes before returning, so a
 * second sequential call could re-draw the first call's just-released port.
 * Every issued port is therefore remembered (with a monotonic issue seq) and
 * skipped until recycled oldest-first; in-flight probes are marked
 * synchronously before the first await so concurrent calls cannot double-draw
 * the same candidate.
 */
const issuedPorts = new Map<number, number>();
const inFlightPorts = new Set<number>();
let issueSeq = 0;
const bandCursorByBand = new Map<string, number>();

function issuePort(port: number): void {
  issueSeq += 1;
  issuedPorts.set(port, issueSeq);
}

/**
 * Return ports to the allocator so the next pickPort call may reuse them
 * immediately (call once when the servers bound on those ports have closed).
 */
export function releasePorts(ports: number | readonly number[]): void {
  const list = typeof ports === 'number' ? [ports] : ports;
  for (const port of list) {
    issuedPorts.delete(port);
  }
}

/**
 * Ask the OS for a currently free TCP port on 127.0.0.1 (or configured host).
 * Respects `options.min`/`options.max` or `AIAPP_TEST_PORT_BAND` / `AIAPP_TEST_PORT_MIN`+`MAX`
 * when set, and avoids the reserved `19750..19759` (`1975x`) band unless explicitly requested.
 *
 * Uniqueness: any two live allocations in the same band are distinct, and any
 * `span` consecutive allocations over a `span`-sized band are pairwise
 * distinct while their owners stay closed; exhausted bands recycle the oldest
 * issued port only after re-proving it is currently bindable.
 */
export async function pickPort(options?: PickPortOptions): Promise<number> {
  const host = options?.host ?? '127.0.0.1';
  const envBand = parseConfiguredPortBand();
  const hasExplicitBounds = options?.min !== undefined || options?.max !== undefined;
  const min = options?.min ?? envBand?.min;
  const max = options?.max ?? envBand?.max;

  const explicit1975xRequested =
    options?.allowReserved1975x === true ||
    (hasExplicitBounds &&
      min !== undefined &&
      max !== undefined &&
      min >= RESERVED_1975X_MIN &&
      max <= RESERVED_1975X_MAX);

  if (min !== undefined && max !== undefined) {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 65535 || min > max) {
      throw new RangeError(`pickPort: invalid port band ${min}..${max}`);
    }
    const span = max - min + 1;
    const bandKey = `${String(min)}-${String(max)}`;
    const cursor = bandCursorByBand.get(bandKey) ?? 0;
    const candidateAllowed = (candidate: number): boolean =>
      !(options?.exclude?.has(candidate) ?? false) &&
      (explicit1975xRequested || !isReserved1975xPort(candidate));

    for (let i = 0; i < span; i += 1) {
      const offset = (cursor + i) % span;
      const candidate = min + offset;
      if (!candidateAllowed(candidate)) continue;
      if (issuedPorts.has(candidate) || inFlightPorts.has(candidate)) continue;
      inFlightPorts.add(candidate);
      try {
        const bound = await tryBindPort(candidate, host);
        if (bound !== null) {
          issuePort(candidate);
          bandCursorByBand.set(bandKey, (offset + 1) % span);
          return bound;
        }
      } finally {
        inFlightPorts.delete(candidate);
      }
    }

    const issuedByAge = [...issuedPorts.entries()].sort((a, b) => a[1] - b[1]);
    for (const [candidate] of issuedByAge) {
      if (candidate < min || candidate > max) continue;
      if (!candidateAllowed(candidate)) continue;
      if (inFlightPorts.has(candidate)) continue;
      inFlightPorts.add(candidate);
      try {
        const bound = await tryBindPort(candidate, host);
        if (bound !== null) {
          issuePort(candidate);
          return bound;
        }
      } finally {
        inFlightPorts.delete(candidate);
      }
    }
    throw new Error(`pickPort: no free port available in configured band ${min}..${max} on ${host}`);
  }

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bound = await tryBindPort(0, host);
    if (bound === null) continue;
    if (options?.exclude?.has(bound)) continue;
    if (!explicit1975xRequested && isReserved1975xPort(bound)) continue;
    if (issuedPorts.has(bound) || inFlightPorts.has(bound)) continue;
    issuePort(bound);
    return bound;
  }

  throw new Error(`pickPort: failed to allocate a non-reserved ephemeral port on ${host}`);
}

/**
 * Assert that a TCP port on 127.0.0.1 can be bound right now (i.e. a server
 * that closed it has fully released the socket). Resolves when a probe binds
 * and closes cleanly; rejects with a descriptive error otherwise.
 */
export async function expectPortBindable(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (err: NodeJS.ErrnoException) => {
      reject(new Error(`端口 ${port} 在 close 后未能立即复用（bind 失败：${err.code ?? err.message}）`));
    });
    probe.listen(port, '127.0.0.1', () => {
      probe.close(() => resolve());
    });
  });
}
