import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isReserved1975xPort,
  parseConfiguredPortBand,
  pickPort,
  RESERVED_1975X_MAX,
  RESERVED_1975X_MIN,
  testPortBand,
} from './helpers/pickPort.js';
import { resolveWranglerEnvironmentConfig } from '../src/control/staging-config.js';
import {
  allocateLoopbackPort,
  resolveRunnerLoopbackEndpoint,
} from '../examples/official-web-profile/reference/runner.js';
import { startOfficialWebProfileAdapterServer } from '../examples/official-web-profile/adapter/dev.js';
import { stableJsonStringify } from '../src/build/repro-json.js';
import { P28_PORT_BAND_FALLBACK } from './helpers/p28PortBand.js';

test('parseConfiguredPortBand parses AIAPP_TEST_PORT_BAND and MIN/MAX, and rejects invalid bands', () => {
  assert.equal(parseConfiguredPortBand({}), null);
  assert.deepEqual(
    parseConfiguredPortBand({ AIAPP_TEST_PORT_BAND: '19700-19709' }),
    { min: 19700, max: 19709 },
  );
  assert.deepEqual(
    parseConfiguredPortBand({ AIAPP_TEST_PORT_BAND: '19620:19639' }),
    { min: 19620, max: 19639 },
  );
  assert.deepEqual(
    parseConfiguredPortBand({ AIAPP_TEST_PORT_MIN: '19720', AIAPP_TEST_PORT_MAX: '19729' }),
    { min: 19720, max: 19729 },
  );
  assert.throws(() => parseConfiguredPortBand({ AIAPP_TEST_PORT_BAND: 'bad' }), RangeError);
  assert.throws(() => parseConfiguredPortBand({ AIAPP_TEST_PORT_BAND: '19709-19700' }), RangeError);
  assert.throws(() => parseConfiguredPortBand({ AIAPP_TEST_PORT_BAND: '19620;19639' }), RangeError);
  assert.throws(() => parseConfiguredPortBand({ AIAPP_TEST_PORT_MIN: '19700' }), RangeError);
});

test('testPortBand falls back verbatim to 19910-19919 when unset and honors AIAPP_TEST_PORT_BAND when set', () => {
  const fallback = { min: 19910, max: 19919 };
  const prev = {
    band: process.env.AIAPP_TEST_PORT_BAND,
    min: process.env.AIAPP_TEST_PORT_MIN,
    max: process.env.AIAPP_TEST_PORT_MAX,
  };
  try {
    delete process.env.AIAPP_TEST_PORT_BAND;
    delete process.env.AIAPP_TEST_PORT_MIN;
    delete process.env.AIAPP_TEST_PORT_MAX;
    assert.deepEqual(testPortBand(fallback), { min: 19910, max: 19919 });
    process.env.AIAPP_TEST_PORT_BAND = '19700-19709';
    assert.deepEqual(testPortBand(fallback), { min: 19700, max: 19709 });
  } finally {
    if (prev.band === undefined) delete process.env.AIAPP_TEST_PORT_BAND;
    else process.env.AIAPP_TEST_PORT_BAND = prev.band;
    if (prev.min === undefined) delete process.env.AIAPP_TEST_PORT_MIN;
    else process.env.AIAPP_TEST_PORT_MIN = prev.min;
    if (prev.max === undefined) delete process.env.AIAPP_TEST_PORT_MAX;
    else process.env.AIAPP_TEST_PORT_MAX = prev.max;
  }
});

test('the release-promote-pin-cas-p28 suite keeps the verbatim 19900-19909 fallback and honors AIAPP_TEST_PORT_BAND', () => {
  const fallback = P28_PORT_BAND_FALLBACK;
  const prev = {
    band: process.env.AIAPP_TEST_PORT_BAND,
    min: process.env.AIAPP_TEST_PORT_MIN,
    max: process.env.AIAPP_TEST_PORT_MAX,
  };
  try {
    delete process.env.AIAPP_TEST_PORT_BAND;
    delete process.env.AIAPP_TEST_PORT_MIN;
    delete process.env.AIAPP_TEST_PORT_MAX;
    assert.deepEqual(fallback, { min: 19900, max: 19909 });
    assert.deepEqual(testPortBand(fallback), { min: 19900, max: 19909 });
    process.env.AIAPP_TEST_PORT_BAND = '19710-19719';
    assert.deepEqual(testPortBand(fallback), { min: 19710, max: 19719 });
  } finally {
    if (prev.band === undefined) delete process.env.AIAPP_TEST_PORT_BAND;
    else process.env.AIAPP_TEST_PORT_BAND = prev.band;
    if (prev.min === undefined) delete process.env.AIAPP_TEST_PORT_MIN;
    else process.env.AIAPP_TEST_PORT_MIN = prev.min;
    if (prev.max === undefined) delete process.env.AIAPP_TEST_PORT_MAX;
    else process.env.AIAPP_TEST_PORT_MAX = prev.max;
  }
});

test('pickPort respects configured port band and skips 1975x unless explicitly requested', async () => {
  const prevBand = process.env.AIAPP_TEST_PORT_BAND;
  const activeBand = parseConfiguredPortBand() ?? { min: 19700, max: 19709 };
  const activeBandStr = `${activeBand.min}-${activeBand.max}`;
  try {
    process.env.AIAPP_TEST_PORT_BAND = activeBandStr;
    const bandPort = await pickPort();
    assert.ok(
      bandPort >= activeBand.min && bandPort <= activeBand.max,
      `expected port in ${activeBand.min}..${activeBand.max}, got ${bandPort}`,
    );
    assert.equal(isReserved1975xPort(bandPort), false);

    // Band confined to 19750..19759 via env must skip all 1975x candidates without binding them
    process.env.AIAPP_TEST_PORT_BAND = `${RESERVED_1975X_MIN}-${RESERVED_1975X_MAX}`;
    await assert.rejects(
      () => pickPort(),
      new RegExp(`no free port available in configured band ${RESERVED_1975X_MIN}\\.\\.${RESERVED_1975X_MAX}`),
    );

    if (prevBand === undefined) {
      // Band spanning 19750..19759 via env must skip 1975x when not explicitly requested
      process.env.AIAPP_TEST_PORT_BAND = `${RESERVED_1975X_MIN}-${RESERVED_1975X_MAX + 1}`;
      const nonReserved = await pickPort();
      assert.equal(nonReserved, RESERVED_1975X_MAX + 1);

      // Explicit options.min/max inside 1975x allows 1975x (use full range in case 19750 is bound)
      const explicit = await pickPort({ min: RESERVED_1975X_MIN, max: RESERVED_1975X_MAX });
      assert.equal(isReserved1975xPort(explicit), true);
    } else if (!isReserved1975xPort(activeBand.min)) {
      // With an explicitly configured band, explicit options.min/max are honored
      // against the configured band instead of the reserved-1975x probe.
      const explicitConfigured = await pickPort({ min: activeBand.min, max: activeBand.min });
      assert.equal(explicitConfigured, activeBand.min);
    }
  } finally {
    if (prevBand === undefined) delete process.env.AIAPP_TEST_PORT_BAND;
    else process.env.AIAPP_TEST_PORT_BAND = prevBand;
  }
});

test('runner allocateLoopbackPort respects AIAPP_TEST_PORT_BAND while preserving explicit port', async () => {
  const prevBand = process.env.AIAPP_TEST_PORT_BAND;
  const activeBand = parseConfiguredPortBand() ?? { min: 19700, max: 19709 };
  const activeBandStr = `${activeBand.min}-${activeBand.max}`;
  try {
    process.env.AIAPP_TEST_PORT_BAND = activeBandStr;
    const allocated = await allocateLoopbackPort();
    assert.ok(
      allocated >= activeBand.min && allocated <= activeBand.max,
      `expected port in ${activeBand.min}..${activeBand.max}, got ${allocated}`,
    );

    const explicit = await resolveRunnerLoopbackEndpoint({ port: 19755 });
    assert.equal(explicit.port, 19755);
    assert.equal(explicit.source, 'explicit');
  } finally {
    if (prevBand === undefined) delete process.env.AIAPP_TEST_PORT_BAND;
    else process.env.AIAPP_TEST_PORT_BAND = prevBand;
  }
});

test('resolveWranglerEnvironmentConfig returns structuredClone-isolated nested objects', () => {
  const input = {
    name: 'aiapp-staging',
    vars: { ORIGIN: 'https://example.test' },
    env: {
      staging: {
        vars: { ORIGIN: 'https://staging.example.test' },
        d1_databases: [{ binding: 'DB', database_name: 'app-db', database_id: '0000' }],
      },
    },
  };

  const resolved = resolveWranglerEnvironmentConfig(input, 'staging');
  const vars = resolved['vars'];
  assert.ok(typeof vars === 'object' && vars !== null && !Array.isArray(vars));
  Reflect.set(vars, 'ORIGIN', 'https://mutated.example.test');
  assert.equal(input.env.staging.vars.ORIGIN, 'https://staging.example.test');
});

test('startOfficialWebProfileAdapterServer respects AIAPP_TEST_PORT_BAND when port is 0', async () => {
  const prevBand = process.env.AIAPP_TEST_PORT_BAND;
  const activeBand = parseConfiguredPortBand() ?? { min: 19700, max: 19709 };
  const activeBandStr = `${activeBand.min}-${activeBand.max}`;
  let handle: Awaited<ReturnType<typeof startOfficialWebProfileAdapterServer>> | undefined;
  try {
    process.env.AIAPP_TEST_PORT_BAND = activeBandStr;
    handle = await startOfficialWebProfileAdapterServer({ port: 0 });
    assert.ok(
      handle.port >= activeBand.min && handle.port <= activeBand.max,
      `expected adapter port in ${activeBand.min}..${activeBand.max}, got ${handle.port}`,
    );
  } finally {
    await handle?.close();
    if (prevBand === undefined) delete process.env.AIAPP_TEST_PORT_BAND;
    else process.env.AIAPP_TEST_PORT_BAND = prevBand;
  }

  for (const badPort of [-1, 65536, 1.5, Number.NaN]) {
    await assert.rejects(
      () => startOfficialWebProfileAdapterServer({ port: badPort }),
      RangeError,
    );
  }
});

test('concurrent allocateLoopbackPort, pickPort, and stableJsonStringify stay deterministic and avoid 1975x', async () => {
  const prevBand = process.env.AIAPP_TEST_PORT_BAND;
  const activeBand = parseConfiguredPortBand() ?? { min: 19700, max: 19709 };
  const activeBandStr = `${activeBand.min}-${activeBand.max}`;
  try {
    process.env.AIAPP_TEST_PORT_BAND = activeBandStr;
    const ports = await Promise.all([
      allocateLoopbackPort(),
      allocateLoopbackPort(),
      pickPort(),
      pickPort(),
    ]);
    for (const port of ports) {
      assert.ok(
        port >= activeBand.min && port <= activeBand.max,
        `expected port in ${activeBand.min}..${activeBand.max}, got ${port}`,
      );
      assert.equal(isReserved1975xPort(port), false);
    }

    const expected = stableJsonStringify({ a: 1, b: { c: 2, d: 3 } });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        Promise.resolve(
          idx % 2 === 0
            ? stableJsonStringify({ b: { d: 3, c: 2 }, a: 1 })
            : stableJsonStringify({ a: 1, b: { c: 2, d: 3 } }),
        ),
      ),
    );
    for (const out of results) {
      assert.equal(out, expected);
    }
  } finally {
    if (prevBand === undefined) delete process.env.AIAPP_TEST_PORT_BAND;
    else process.env.AIAPP_TEST_PORT_BAND = prevBand;
  }
});
