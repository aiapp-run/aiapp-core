/**
 * Pins fail-closed digest boundary validation in `src/control/kernel-admin.ts`:
 * corrupt digest columns in `kernel_execution_targets`, `kernel_execution_modules`,
 * `kernel_target_pointers`, and `dsh_kernel_bases` must throw `ContractError`
 * immediately via `expectDigest` instead of failing open to downstream DB/file
 * lookups or returning unvalidated strings as `Digest`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { ContractError } from '../src/contracts/index.js';
import {
  getKernelStatus,
  listDshKernelBases,
  prepareDshKernel,
  readActiveExecutionTarget,
  readDshKernelBase,
  runMigrations,
  verifyExecutionTarget,
} from '../src/control/index.js';
import { SUPPORTED_DSH_KERNELS } from '../src/control/kernel-admin.js';

const KERNEL = SUPPORTED_DSH_KERNELS[0]!;
const VALID_DIGEST_A = `sha256:${'a'.repeat(64)}`;
const VALID_DIGEST_B = `sha256:${'b'.repeat(64)}`;
const VALID_DIGEST_C = `sha256:${'c'.repeat(64)}`;
const VALID_DIGEST_D = `sha256:${'d'.repeat(64)}`;
const VALID_DIGEST_E = `sha256:${'e'.repeat(64)}`;

function makeSeededKernelDb(
  t: TestContext,
  overrides: {
    targetId?: string;
    baseArtifactSha256?: string;
    sdkSha256?: string;
    moduleGraphDigest?: string;
    executionSha256?: string;
    manifestSha256?: string;
    moduleSha256?: string;
    pointerActiveTargetId?: string;
    baseRowSdkSha256?: string;
    baseRowRuntimeSha256?: string;
  } = {},
): { dbPath: string; missingArtifactPath: string; targetId: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'kernel-digest-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'catalog.sqlite');
  const missingArtifactPath = path.join(dir, 'missing-on-disk.mjs');
  runMigrations(dbPath);

  const targetId = overrides.targetId ?? VALID_DIGEST_A;
  const baseArtifactSha256 = overrides.baseArtifactSha256 ?? KERNEL.runtimeArtifactSha256;
  const sdkSha256 = overrides.sdkSha256 ?? KERNEL.sdkSha256;
  const moduleGraphDigest = overrides.moduleGraphDigest ?? VALID_DIGEST_B;
  const executionSha256 = overrides.executionSha256 ?? VALID_DIGEST_C;
  const manifestSha256 = overrides.manifestSha256 ?? VALID_DIGEST_D;
  const moduleSha256 = overrides.moduleSha256 ?? VALID_DIGEST_E;
  const pointerActiveTargetId = overrides.pointerActiveTargetId ?? targetId;
  const baseRowSdkSha256 = overrides.baseRowSdkSha256 ?? KERNEL.sdkSha256;
  const baseRowRuntimeSha256 = overrides.baseRowRuntimeSha256 ?? KERNEL.runtimeArtifactSha256;

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      `INSERT INTO dsh_kernel_bases(
         version, upstream_tag, commit_sha, plugin_interface_version,
         runtime_artifact_sha256, sdk_sha256, byte_size, artifact_path, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      KERNEL.version,
      KERNEL.upstreamTag,
      KERNEL.commit,
      KERNEL.pluginInterfaceVersion,
      baseRowRuntimeSha256,
      baseRowSdkSha256,
      KERNEL.byteSize,
      missingArtifactPath,
      '2026-01-01T00:00:00.000Z',
    );

    db.prepare(
      `INSERT INTO kernel_execution_targets(
         id, kernel_version, upstream_tag, commit_sha, plugin_interface_version,
         base_artifact_sha256, sdk_sha256, target_host, transform_id, params_json,
         module_graph_digest, execution_sha256, total_byte_size, manifest_sha256,
         status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      targetId,
      KERNEL.version,
      KERNEL.upstreamTag,
      KERNEL.commit,
      KERNEL.pluginInterfaceVersion,
      baseArtifactSha256,
      sdkSha256,
      'cloudflare-workers',
      'identity',
      '{}',
      moduleGraphDigest,
      executionSha256,
      10,
      manifestSha256,
      'verified',
      '2026-01-01T00:00:00.000Z',
    );

    db.prepare(
      `INSERT INTO kernel_execution_modules(
         target_id, module_name, role, sha256, byte_size, artifact_path
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(targetId, 'index.mjs', 'entry', moduleSha256, 10, missingArtifactPath);

    db.prepare(
      `INSERT INTO kernel_target_pointers(
         kernel_version, target_host, active_target_id, generation, updated_at
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(KERNEL.version, 'cloudflare-workers', pointerActiveTargetId, 1, '2026-01-01T00:00:00.000Z');
  } finally {
    db.close();
  }

  return { dbPath, missingArtifactPath, targetId };
}

function assertContractError(fn: () => unknown, pattern: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof ContractError, `expected ContractError, got ${String(thrown)}`);
  assert.match(thrown.message, pattern);
}

test('verifyExecutionTarget and readActiveExecutionTarget fail closed with ContractError on corrupt target digests', (t) => {
  const cases: Array<{
    name: string;
    overrides: Parameters<typeof makeSeededKernelDb>[1];
    pattern: RegExp;
  }> = [
    {
      name: 'corrupt sdk_sha256',
      overrides: { sdkSha256: 'not-a-digest' },
      pattern: /sdkSha256.*sha256:/i,
    },
    {
      name: 'corrupt base_artifact_sha256',
      overrides: { baseArtifactSha256: 'not-a-digest' },
      pattern: /baseArtifactSha256.*sha256:/i,
    },
    {
      name: 'corrupt module_graph_digest',
      overrides: { moduleGraphDigest: 'not-a-digest' },
      pattern: /moduleGraphDigest.*sha256:/i,
    },
    {
      name: 'corrupt execution_sha256',
      overrides: { executionSha256: 'not-a-digest' },
      pattern: /executionSha256.*sha256:/i,
    },
    {
      name: 'corrupt manifest_sha256',
      overrides: { manifestSha256: 'not-a-digest' },
      pattern: /manifestSha256.*sha256:/i,
    },
    {
      name: 'corrupt target id',
      overrides: { targetId: 'not-a-digest' },
      pattern: /(id|activeTargetId).*sha256:/i,
    },
  ];

  for (const c of cases) {
    const { dbPath, targetId } = makeSeededKernelDb(t, c.overrides);
    assertContractError(
      () =>
        verifyExecutionTarget({
          dbPath,
          version: KERNEL.version,
          targetHost: 'cloudflare-workers',
          targetId,
        }),
      c.pattern,
    );
    assertContractError(
      () =>
        readActiveExecutionTarget({
          dbPath,
          version: KERNEL.version,
          targetHost: 'cloudflare-workers',
        }),
      c.pattern,
    );
  }
});

test('getKernelStatus and listDshKernelBases fail closed with ContractError on corrupt digest columns', (t) => {
  const { dbPath: corruptTargetDb } = makeSeededKernelDb(t, { sdkSha256: 'corrupt-sdk' });
  assertContractError(
    () => getKernelStatus({ dbPath: corruptTargetDb }),
    /sdkSha256.*sha256:/i,
  );

  const { dbPath: corruptModuleDb } = makeSeededKernelDb(t, { moduleSha256: 'corrupt-module' });
  assertContractError(
    () => getKernelStatus({ dbPath: corruptModuleDb }),
    /sha256.*sha256:/i,
  );

  const { dbPath: corruptBaseDb } = makeSeededKernelDb(t, { baseRowRuntimeSha256: 'corrupt-base' });
  assertContractError(
    () => listDshKernelBases(corruptBaseDb),
    /runtimeArtifactSha256.*sha256:/i,
  );
  assertContractError(
    () => getKernelStatus({ dbPath: corruptBaseDb }),
    /runtimeArtifactSha256.*sha256:/i,
  );
});

test('readDshKernelBase fails closed with ContractError on corrupt sdk_sha256 before disk read', (t) => {
  const { dbPath } = makeSeededKernelDb(t, { baseRowSdkSha256: 'corrupt-sdk' });
  assertContractError(
    () =>
      readDshKernelBase({
        dbPath,
        pin: {
          version: KERNEL.version,
          upstreamTag: KERNEL.upstreamTag,
          commit: KERNEL.commit,
          pluginInterfaceVersion: KERNEL.pluginInterfaceVersion,
          runtimeArtifactSha256: KERNEL.runtimeArtifactSha256,
        },
      }),
    /sdkSha256.*sha256:/i,
  );
});

test('prepareDshKernel and verifyExecutionTarget succeed for 0.3.0-rc.2', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiapp-core-kernel-030rc2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'control.sqlite');
  const workDir = path.join(dir, 'work');

  const prepared = prepareDshKernel({
    dbPath,
    workDir,
    version: '0.3.0-rc.2',
  });
  assert.equal(prepared.version, '0.3.0-rc.2');
  const verified = verifyExecutionTarget({
    dbPath,
    version: '0.3.0-rc.2',
    targetHost: 'cloudflare-workers',
  });
  assert.equal(verified.ok, true);
});

test('prepareDshKernel and verifyExecutionTarget succeed for 0.3.0-rc.5', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiapp-core-kernel-030rc5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'control.sqlite');
  const workDir = path.join(dir, 'work');

  const prepared = prepareDshKernel({
    dbPath,
    workDir,
    version: '0.3.0-rc.5',
  });
  assert.equal(prepared.version, '0.3.0-rc.5');
  const verified = verifyExecutionTarget({
    dbPath,
    version: '0.3.0-rc.5',
    targetHost: 'cloudflare-workers',
    vendorOnly: true,
  });
  assert.equal(verified.ok, true);
});

test('prepareDshKernel and verifyExecutionTarget succeed for 0.4.0-alpha.2', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiapp-core-kernel-040alpha2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'control.sqlite');
  const workDir = path.join(dir, 'work');

  const prepared = prepareDshKernel({
    dbPath,
    workDir,
    version: '0.4.0-alpha.2',
  });
  assert.equal(prepared.version, '0.4.0-alpha.2');
  const verified = verifyExecutionTarget({
    dbPath,
    version: '0.4.0-alpha.2',
    targetHost: 'cloudflare-workers',
    vendorOnly: true,
  });
  assert.equal(verified.ok, true);
});

test('supported DSH kernels enforce distinct runtimeArtifactSha256 from sdkSha256 and between true distilled releases', () => {
  const byVersion = new Map(SUPPORTED_DSH_KERNELS.map((k) => [k.version, k]));
  for (const kernel of SUPPORTED_DSH_KERNELS) {
    assert.notEqual(
      kernel.runtimeArtifactSha256,
      kernel.sdkSha256,
      `kernel ${kernel.version} runtimeArtifactSha256 must not equal sdkSha256`,
    );
  }
  const v022 = byVersion.get('0.2.2-rc.5');
  const v030rc2 = byVersion.get('0.3.0-rc.2');
  const v030rc5 = byVersion.get('0.3.0-rc.5');
  const v040 = byVersion.get('0.4.0-alpha.2');
  assert.ok(v022 && v030rc2 && v030rc5 && v040);
  const uniqueRuntimeDigests = new Set([
    v022.runtimeArtifactSha256,
    v030rc2.runtimeArtifactSha256,
    v030rc5.runtimeArtifactSha256,
    v040.runtimeArtifactSha256,
  ]);
  assert.equal(
    uniqueRuntimeDigests.size,
    4,
    '0.2.2-rc.5, 0.3.0-rc.2, 0.3.0-rc.5, and 0.4.0-alpha.2 must have distinct true-distilled runtimeArtifactSha256 digests',
  );
});
