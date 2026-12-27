// DSH minimal kernel base & execution-target administration:
// - prepareDshKernel: verify distilled vendor base.mjs (or explicit sourcePath)
//   against pinned SHA-256 & byte size, reject SDK digest masquerading as
//   runtime artifact, copy to <workDir>/kernels/<version>/base.mjs, record in
//   dsh_kernel_bases, and (when using the in-repo distilled vendor manifest)
//   register verified execution targets into kernel_execution_targets /
//   kernel_execution_modules / kernel_target_pointers.
// - registerExecutionTarget: verify every module's sha256 + byteSize before any
//   DB write (rejecting SDK digest spoofing), copy verified bytes into
//   <workDir>/kernels/<version>/targets/<targetHost>/<hex>, record target +
//   modules, and atomically update kernel_target_pointers (failure leaves the
//   old pointer completely untouched).
// - verifyExecutionTarget: strictly read-only verification of registered DB
//   execution targets & modules (and/or standalone cold-clone vendor manifest).
// - getKernelStatus: strictly read-only snapshot of bases, pointers, and targets.
// - readActiveExecutionTarget: strictly read-only verified loader for Z3/Z4.
// - readDshKernelBase: strictly read-only lookup from dsh_kernel_bases + disk
//   byte/SHA-256 verification.
// - requireVerifiedDshKernelBaseForLock: gate for initHello, prepareActivation,
//   and activateRelease when lock.dshKernel is present (also verifies active
//   execution target modules when registered).
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { forbiddenJsonKeyOf, maxJsonDepth, parseSafeJson, SAFE_JSON_MAX_DEPTH } from '../contracts/safe-json.js';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ContractError, canonicalJson, digestOf, digestOfJson } from '../contracts/index.js';
import type { CompositionLock, Digest, DshKernelPin } from '../contracts/index.js';
import { expectDigest, expectNonEmptyString, expectNonNegativeInt } from '../contracts/validate.js';
import { runMigrations } from './index.js';
import { ReleaseGenerationConflict, ReleaseLockTimeoutError } from './release-admin.js';

const DEFAULT_BUSY_TIMEOUT_MS = 2000;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TARGET_HOST_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FORBIDDEN_PATH_MARKERS = ['/home/', '/Users/', 'laimon-comfy', 'dsh-release-probe.git'];

export interface SupportedDshKernelEntry {
  upstreamTag: string;
  version: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
  byteSize: number;
  vendorRelativePath: string;
}

export const SUPPORTED_DSH_KERNELS: readonly SupportedDshKernelEntry[] = [
  {
    upstreamTag: 'dsh-v0.2.2-rc.4',
    version: '0.2.2-rc.4',
    commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
    pluginInterfaceVersion: 1,
    runtimeArtifactSha256: 'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
    sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
    byteSize: 109798,
    vendorRelativePath: '0.2.2-rc.4/base.mjs',
  },
  {
    upstreamTag: 'dsh-v0.2.2-rc.5',
    version: '0.2.2-rc.5',
    commit: '9c2670d3bce5275e0d1610272958121af87787bb',
    pluginInterfaceVersion: 1,
    runtimeArtifactSha256: 'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
    sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
    byteSize: 109798,
    vendorRelativePath: '0.2.2-rc.5/base.mjs',
  },
  {
    upstreamTag: 'dsh-v0.3.0-rc.2',
    version: '0.3.0-rc.2',
    commit: 'e2fa19e0b3e42e690f3196f51829b4222fcaa77f',
    pluginInterfaceVersion: 1,
    runtimeArtifactSha256: 'sha256:03fecf83b699e189f0d51c4f86f9ca8ce7111c4bdd027b3a85e9ca2fcf6e85c1',
    sdkSha256: 'sha256:362e3faa45ab8011a2fe5f2182f09fc5c508f4bcfeddc69fac1c16c75f273235',
    byteSize: 118505,
    vendorRelativePath: '0.3.0-rc.2/base.mjs',
  },
  {
    upstreamTag: 'dsh-v0.3.0-rc.5',
    version: '0.3.0-rc.5',
    commit: '19babcd8293559806d1dc6c1c66f491b674c72b2',
    pluginInterfaceVersion: 1,
    runtimeArtifactSha256: 'sha256:7674c8e542eb35db1e51d55c56f3159c050f3fb08d896fd38aaff706bdfb6412',
    sdkSha256: 'sha256:fe1647c581a684e0ed0ae5b7ac223965cf57720957a98107286a88c3d83a6399',
    byteSize: 118505,
    vendorRelativePath: '0.3.0-rc.5/base.mjs',
  },
  {
    upstreamTag: 'dsh-v0.4.0-alpha.2',
    version: '0.4.0-alpha.2',
    commit: 'f21b7cef12b0781b7fbf9c838014c4357e8c4042',
    pluginInterfaceVersion: 1,
    runtimeArtifactSha256: 'sha256:c7647cd9b51d8c0a2c60a9918cf0d2af19c3b63dab7c61827f1365645961b7ed',
    sdkSha256: 'sha256:13eeafde3b6acc55484c054ef1d60da41b389ebf8ea24f88ab51a6c9c37f3084',
    byteSize: 122768,
    vendorRelativePath: '0.4.0-alpha.2/base.mjs',
  },
];

export interface VendorManifestTarget {
  targetHost: string;
  moduleName: string;
  outputPath: string;
  transformId: string;
  params: Record<string, unknown>;
  derivedFromBaseSha256: Digest;
  executionSha256: Digest;
  byteSize: number;
}

export interface VendorKernelManifest {
  schemaVersion: 1;
  determinismScheme: string;
  upstream: {
    name: string;
    repository: string;
    license: string;
    copyright: string;
    tag: string;
    commit: string;
  };
  version: string;
  pluginInterfaceVersion: number;
  sdkSha256: Digest;
  kernelBase: {
    outputPath: string;
    sha256: Digest;
    byteSize: number;
    exports: string[];
    includedUpstreamPaths: string[];
    excludedCategories: string[];
    generationParams: Record<string, unknown>;
  };
  targets: Record<string, VendorManifestTarget>;
  storagePackage: {
    packageName: string;
    upstreamTag: string;
    commit: string;
    extractedVerbatim: boolean;
    files: Array<{
      upstreamPath: string;
      outputPath: string;
      gitBlob: string;
      sha256: Digest;
      byteSize: number;
    }>;
  };
  licenses: Array<{
    name: string;
    upstreamPath: string;
    outputPath: string;
    gitBlob: string;
    sha256: Digest;
    byteSize: number;
    appliesTo: string[];
  }>;
  artifacts: Array<{
    kind: string;
    outputPath: string;
    sha256: Digest;
    byteSize: number;
    upstream: { tag: string; commit: string; paths: string[]; gitBlob?: string };
    generationParams: Record<string, unknown>;
    licenseFiles: string[];
  }>;
}

export interface PrepareDshKernelOptions {
  dbPath: string;
  workDir: string;
  version?: string;
  sourcePath?: string;
  busyTimeoutMs?: number;
}

export interface PrepareDshKernelResult {
  created: boolean;
  version: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
  byteSize: number;
  artifactPath: string;
  executionTargets?: Array<{
    targetHost: string;
    targetId: Digest;
    executionSha256: Digest;
    moduleGraphDigest: Digest;
    generation: number;
  }>;
}

export interface ReadDshKernelBaseOptions {
  dbPath: string;
  pin: DshKernelPin;
}

export interface DshKernelBaseRecord {
  pin: DshKernelPin;
  content: Buffer;
  artifactPath: string;
}

export interface ListedDshKernelBase {
  version: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
  byteSize: number;
  artifactPath: string;
  createdAt: string;
}

/** One module input supplied when registering an execution target (e.g. from Z3/Z4). */
export interface ExecutionModuleInput {
  moduleName: string;
  role: string;
  sourcePath: string;
  expectedSha256: Digest;
  expectedByteSize: number;
}

export interface ExecutionModuleRecord {
  moduleName: string;
  role: string;
  sha256: Digest;
  byteSize: number;
  artifactPath: string;
}

export interface RegisterExecutionTargetOptions {
  dbPath: string;
  workDir: string;
  version?: string;
  targetHost: string;
  /** Optional custom modules (e.g. full module graph from Z3). Defaults to vendor MANIFEST target module. */
  modules?: ExecutionModuleInput[];
  transformId?: string;
  params?: Record<string, unknown>;
  /** Override base.mjs path when verifying upstream base identity. */
  baseSourcePath?: string;
  /** Optional vendor version dir override for manifest lookup. */
  vendorVersionDir?: string;
  /** Whether to advance kernel_target_pointers to this target (default: true). */
  activate?: boolean;
  /** Optional CAS guard on kernel_target_pointers.generation when activating. */
  expectedGeneration?: number;
  busyTimeoutMs?: number;
}

export interface RegisterExecutionTargetResult {
  targetId: Digest;
  created: boolean;
  activated: boolean;
  generation: number | null;
  kernelVersion: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  baseArtifactSha256: Digest;
  sdkSha256: Digest;
  targetHost: string;
  transformId: string;
  params: Record<string, unknown>;
  moduleGraphDigest: Digest;
  executionSha256: Digest;
  totalByteSize: number;
  manifestSha256: Digest;
  modules: ExecutionModuleRecord[];
}

export interface VerifyExecutionTargetOptions {
  dbPath?: string;
  version?: string;
  targetHost?: string;
  targetId?: string;
  /** When true, verify cold-clone vendor/dsh-kernel/<version>/MANIFEST.json without a database. */
  vendorOnly?: boolean;
  vendorVersionDir?: string;
}

export interface VerifyExecutionTargetResult {
  ok: true;
  mode: 'catalog' | 'vendor-only';
  kernelVersion: string;
  upstreamTag: string;
  commit: string;
  targetHost?: string;
  targetId?: Digest;
  activeTargetId?: Digest | null;
  generation?: number | null;
  baseArtifactSha256: Digest;
  sdkSha256: Digest;
  executionSha256?: Digest;
  moduleGraphDigest?: Digest;
  manifestSha256: Digest;
  modulesVerified: Array<{
    moduleName: string;
    role: string;
    sha256: Digest;
    byteSize: number;
    artifactPath: string;
  }>;
  storageFilesVerified?: number;
  licensesVerified?: number;
}

export interface KernelTargetPointerRecord {
  kernelVersion: string;
  targetHost: string;
  activeTargetId: Digest;
  generation: number;
  updatedAt: string;
}

export interface ListedExecutionTarget {
  targetId: Digest;
  kernelVersion: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  baseArtifactSha256: Digest;
  sdkSha256: Digest;
  targetHost: string;
  transformId: string;
  params: Record<string, unknown>;
  moduleGraphDigest: Digest;
  executionSha256: Digest;
  totalByteSize: number;
  manifestSha256: Digest;
  status: string;
  active: boolean;
  createdAt: string;
  modules: ExecutionModuleRecord[];
}

export interface KernelStatusSnapshot {
  dbPath: string;
  supportedVersions: string[];
  bases: ListedDshKernelBase[];
  pointers: KernelTargetPointerRecord[];
  targets: ListedExecutionTarget[];
}

export interface VerifiedExecutionTargetBundle {
  targetId: Digest;
  kernelVersion: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  baseArtifactSha256: Digest;
  sdkSha256: Digest;
  targetHost: string;
  transformId: string;
  params: Record<string, unknown>;
  moduleGraphDigest: Digest;
  executionSha256: Digest;
  totalByteSize: number;
  manifestSha256: Digest;
  generation: number;
  modules: Array<ExecutionModuleRecord & { content: Buffer }>;
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function isVendorKernelManifest(value: unknown): value is VendorKernelManifest {
  if (!isPlainRecord(value)) return false;
  if (!Object.hasOwn(value, 'schemaVersion') || value['schemaVersion'] !== 1) return false;
  if (!Object.hasOwn(value, 'version') || typeof value['version'] !== 'string') return false;
  if (!Object.hasOwn(value, 'upstream') || !isPlainRecord(value['upstream'])) return false;
  if (!Object.hasOwn(value, 'kernelBase') || !isPlainRecord(value['kernelBase'])) return false;
  return Object.hasOwn(value, 'targets') && isPlainRecord(value['targets']);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateBusyTimeoutMs(busyTimeoutMs: number | undefined, operation: string): number {
  if (busyTimeoutMs === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (typeof busyTimeoutMs !== 'number' || !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new ContractError(
      `${operation}: busyTimeoutMs must be a non-negative safe integer, got ${String(busyTimeoutMs)}`,
    );
  }
  return busyTimeoutMs;
}

export function isSqliteBusyError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const errcode = 'errcode' in err ? err.errcode : undefined;
  if (typeof errcode === 'number' && (errcode === 5 || (errcode & 0xff) === 5)) {
    return true;
  }
  const code = 'code' in err ? err.code : undefined;
  if (code === 'SQLITE_BUSY') return true;
  const errstr = 'errstr' in err ? err.errstr : undefined;
  if (typeof errstr === 'string' && /database is locked/i.test(errstr)) {
    return true;
  }
  const message = err instanceof Error ? err.message : 'message' in err ? err.message : undefined;
  if (typeof message === 'string' && (/database is locked/i.test(message) || /SQLITE_BUSY/i.test(message))) {
    return true;
  }
  return false;
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Transaction may already be gone.
  }
}

function vendorKernelRoot(): string {
  return fileURLToPath(new URL('../../vendor/dsh-kernel', import.meta.url));
}

function findSupportedKernel(version: string, operation: string): SupportedDshKernelEntry {
  const entry = SUPPORTED_DSH_KERNELS.find((k) => k.version === version);
  if (entry === undefined) {
    throw new ContractError(
      `${operation}: unsupported DSH kernel version "${version}" (supported: ${SUPPORTED_DSH_KERNELS.map((k) => k.version).join(', ')})`,
    );
  }
  return entry;
}

function assertNotSdkDigest(digest: Digest, forbiddenSdkSha: Digest | undefined, label: string): void {
  if (!DIGEST_RE.test(digest)) {
    throw new ContractError(`${label}: invalid sha256 digest "${digest}"`);
  }
  if (
    (forbiddenSdkSha !== undefined && digest === forbiddenSdkSha) ||
    SUPPORTED_DSH_KERNELS.some((k) => k.sdkSha256 === digest)
  ) {
    throw new ContractError(
      `${label}: digest ${digest} is an SDK digest and cannot be used as an execution artifact digest`,
    );
  }
}

function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function readAndVerifyKernelFile(
  filePath: string,
  expectedSha: Digest,
  expectedByteSize: number,
  forbiddenSdkSha: Digest | undefined,
  operation: string,
): Buffer {
  assertNotSdkDigest(expectedSha, forbiddenSdkSha, `${operation}: expectedSha`);
  let stat: Stats;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      throw new ContractError(`${operation}: DSH kernel artifact file missing at ${filePath}`);
    }
    throw new ContractError(`${operation}: cannot stat DSH kernel artifact at ${filePath}: ${errText(err)}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ContractError(`${operation}: DSH kernel artifact path is not a regular file: ${filePath}`);
  }
  const bytes = readFileSync(filePath);
  const actualSha = digestOf(bytes);
  assertNotSdkDigest(actualSha, forbiddenSdkSha, `${operation}: file(${filePath})`);
  if (stat.size !== expectedByteSize || bytes.byteLength !== expectedByteSize) {
    throw new ContractError(
      `${operation}: DSH kernel artifact byte size mismatch at ${filePath}: expected ${expectedByteSize}, found ${bytes.byteLength}`,
    );
  }
  if (actualSha !== expectedSha) {
    throw new ContractError(
      `${operation}: DSH kernel artifact digest mismatch at ${filePath}: expected ${expectedSha}, got ${actualSha}`,
    );
  }
  return bytes;
}

function computeModuleGraphDigest(input: {
  kernelVersion: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  baseArtifactSha256: Digest;
  targetHost: string;
  transformId: string;
  params: Record<string, unknown>;
  modules: ReadonlyArray<{ moduleName: string; role: string; sha256: Digest; byteSize: number }>;
}): Digest {
  const sortedModules = [...input.modules]
    .map((m) => ({
      moduleName: m.moduleName,
      role: m.role,
      sha256: m.sha256,
      byteSize: m.byteSize,
    }))
    .sort((a, b) => (a.moduleName < b.moduleName ? -1 : a.moduleName > b.moduleName ? 1 : 0));

  return digestOfJson({
    schemaVersion: 1,
    kernelVersion: input.kernelVersion,
    upstreamTag: input.upstreamTag,
    commit: input.commit,
    pluginInterfaceVersion: input.pluginInterfaceVersion,
    baseArtifactSha256: input.baseArtifactSha256,
    targetHost: input.targetHost,
    transformId: input.transformId,
    params: input.params,
    modules: sortedModules,
  });
}

function applyManifestTargetTransform(
  baseBytes: Buffer,
  target: VendorManifestTarget,
  sdkSha256: Digest,
  operation: string,
): Buffer {
  let out: Buffer;
  if (target.transformId === 'identity-v1') {
    out = Buffer.from(baseBytes);
  } else if (target.transformId === 'workerd-import-meta-url-fallback-v1') {
    const match = target.params['match'];
    const replacement = target.params['replacement'];
    const expectedMatchCount = target.params['expectedMatchCount'];
    if (
      typeof match !== 'string' ||
      match.length === 0 ||
      typeof replacement !== 'string' ||
      typeof expectedMatchCount !== 'number' ||
      !Number.isSafeInteger(expectedMatchCount) ||
      expectedMatchCount < 1
    ) {
      throw new ContractError(
        `${operation}: invalid transform params for target "${target.targetHost}" (${target.transformId})`,
      );
    }
    const text = baseBytes.toString('utf8');
    const parts = text.split(match);
    const actualCount = parts.length - 1;
    if (actualCount !== expectedMatchCount) {
      throw new ContractError(
        `${operation}: target "${target.targetHost}" transform expected ${expectedMatchCount} match(es), found ${actualCount}`,
      );
    }
    out = Buffer.from(parts.join(replacement), 'utf8');
  } else {
    throw new ContractError(
      `${operation}: unsupported transformId "${target.transformId}" for target "${target.targetHost}"`,
    );
  }
  const actualSha = digestOf(out);
  assertNotSdkDigest(actualSha, sdkSha256, `${operation}: transform(${target.targetHost})`);
  if (out.byteLength !== target.byteSize || actualSha !== target.executionSha256) {
    throw new ContractError(
      `${operation}: transform rebuild mismatch for target "${target.targetHost}": expected (${target.executionSha256}, ${target.byteSize} B), got (${actualSha}, ${out.byteLength} B)`,
    );
  }
  return out;
}

/**
 * Load and validate the in-repo distilled vendor MANIFEST.json for `version`.
 * Strictly read-only, zero external repository paths allowed.
 */
export function readVendorKernelManifest(
  version = SUPPORTED_DSH_KERNELS[0]!.version,
  vendorVersionDir?: string,
): { manifest: VendorKernelManifest; manifestSha256: Digest; dir: string } {
  const entry = findSupportedKernel(version, 'readVendorKernelManifest');
  const dir = resolve(vendorVersionDir ?? join(vendorKernelRoot(), entry.version));
  const manifestPath = join(dir, 'MANIFEST.json');
  let manifestStat;
  try {
    manifestStat = lstatSync(manifestPath);
  } catch {
    throw new ContractError(`readVendorKernelManifest: missing MANIFEST.json at ${manifestPath}`);
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new ContractError(`readVendorKernelManifest: MANIFEST.json at ${manifestPath} must be a regular non-symlink file`);
  }
  const raw = readFileSync(manifestPath, 'utf8');
  for (const marker of FORBIDDEN_PATH_MARKERS) {
    if (raw.includes(marker)) {
      throw new ContractError(
        `readVendorKernelManifest: MANIFEST.json at ${manifestPath} contains forbidden local path marker "${marker}"`,
      );
    }
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = parseSafeJson(raw);
  } catch (err) {
    throw new ContractError(`readVendorKernelManifest: invalid JSON at ${manifestPath}: ${errText(err)}`);
  }
  if (!isVendorKernelManifest(parsedRaw)) {
    throw new ContractError(
      `readVendorKernelManifest: MANIFEST.json at ${manifestPath} does not match VendorKernelManifest shape`,
    );
  }
  const parsed = parsedRaw;
  if (
    parsed.schemaVersion !== 1 ||
    parsed.version !== entry.version ||
    parsed.upstream?.tag !== entry.upstreamTag ||
    parsed.upstream?.commit !== entry.commit ||
    parsed.pluginInterfaceVersion !== entry.pluginInterfaceVersion ||
    parsed.sdkSha256 !== entry.sdkSha256 ||
    parsed.kernelBase?.sha256 !== entry.runtimeArtifactSha256 ||
    parsed.kernelBase?.byteSize !== entry.byteSize
  ) {
    throw new ContractError(
      `readVendorKernelManifest: MANIFEST.json at ${manifestPath} does not match pinned metadata for ${entry.version}`,
    );
  }
  assertNotSdkDigest(parsed.kernelBase.sha256, entry.sdkSha256, 'readVendorKernelManifest:kernelBase');
  for (const [host, target] of Object.entries(parsed.targets ?? {})) {
    assertNotSdkDigest(target.executionSha256, entry.sdkSha256, `readVendorKernelManifest:target:${host}`);
  }
  return {
    manifest: parsed,
    manifestSha256: digestOf(Buffer.from(raw, 'utf8')),
    dir,
  };
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName) !== undefined
  );
}

function upsertBaseRowInTx(
  db: DatabaseSync,
  entry: SupportedDshKernelEntry,
  destPath: string,
  operation: string,
): boolean {
  const existing = db
    .prepare(
      `SELECT upstream_tag AS upstreamTag,
              plugin_interface_version AS pluginInterfaceVersion,
              sdk_sha256 AS sdkSha256,
              byte_size AS byteSize,
              artifact_path AS artifactPath
       FROM dsh_kernel_bases
       WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
    )
    .get(entry.version, entry.commit, entry.runtimeArtifactSha256);

  if (existing !== undefined) {
    const matches =
      existing['upstreamTag'] === entry.upstreamTag &&
      Number(existing['pluginInterfaceVersion']) === entry.pluginInterfaceVersion &&
      existing['sdkSha256'] === entry.sdkSha256 &&
      Number(existing['byteSize']) === entry.byteSize;
    if (!matches) {
      throw new ContractError(
        `${operation}: dsh_kernel_bases row for ${entry.version} (${entry.commit}) conflicts with expected metadata`,
      );
    }
    if (existing['artifactPath'] !== destPath) {
      db.prepare(
        `UPDATE dsh_kernel_bases
         SET artifact_path = ?
         WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
      ).run(destPath, entry.version, entry.commit, entry.runtimeArtifactSha256);
    }
    return false;
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO dsh_kernel_bases(
       version, upstream_tag, commit_sha, plugin_interface_version,
       runtime_artifact_sha256, sdk_sha256, byte_size, artifact_path, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.version,
    entry.upstreamTag,
    entry.commit,
    entry.pluginInterfaceVersion,
    entry.runtimeArtifactSha256,
    entry.sdkSha256,
    entry.byteSize,
    destPath,
    now,
  );
  return true;
}

function registerTargetInTx(
  db: DatabaseSync,
  params: {
    targetId: Digest;
    entry: SupportedDshKernelEntry;
    targetHost: string;
    transformId: string;
    transformParams: Record<string, unknown>;
    moduleGraphDigest: Digest;
    executionSha256: Digest;
    totalByteSize: number;
    manifestSha256: Digest;
    modules: ExecutionModuleRecord[];
    activate: boolean;
    expectedGeneration?: number;
    operation: string;
  },
): { created: boolean; activated: boolean; generation: number | null } {
  const {
    targetId,
    entry,
    targetHost,
    transformId,
    transformParams,
    moduleGraphDigest,
    executionSha256,
    totalByteSize,
    manifestSha256,
    modules,
    activate,
    expectedGeneration,
    operation,
  } = params;

  const paramsDepth = maxJsonDepth(transformParams);
  if (paramsDepth > SAFE_JSON_MAX_DEPTH) {
    throw new ContractError(
      `${operation}: transform params exceed the maximum JSON depth (${paramsDepth} > ${SAFE_JSON_MAX_DEPTH})`,
    );
  }
  const paramsJson = canonicalJson(transformParams);
  const now = new Date().toISOString();

  const existing = db
    .prepare(
      `SELECT kernel_version AS kernelVersion,
              upstream_tag AS upstreamTag,
              commit_sha AS commitSha,
              plugin_interface_version AS pluginInterfaceVersion,
              base_artifact_sha256 AS baseArtifactSha256,
              sdk_sha256 AS sdkSha256,
              target_host AS targetHost,
              transform_id AS transformId,
              params_json AS paramsJson,
              module_graph_digest AS moduleGraphDigest,
              execution_sha256 AS executionSha256,
              total_byte_size AS totalByteSize,
              manifest_sha256 AS manifestSha256
       FROM kernel_execution_targets
       WHERE id = ?`,
    )
    .get(targetId);

  let created = false;
  if (existing !== undefined) {
    const matches =
      existing['kernelVersion'] === entry.version &&
      existing['upstreamTag'] === entry.upstreamTag &&
      existing['commitSha'] === entry.commit &&
      Number(existing['pluginInterfaceVersion']) === entry.pluginInterfaceVersion &&
      existing['baseArtifactSha256'] === entry.runtimeArtifactSha256 &&
      existing['sdkSha256'] === entry.sdkSha256 &&
      existing['targetHost'] === targetHost &&
      existing['transformId'] === transformId &&
      existing['paramsJson'] === paramsJson &&
      existing['moduleGraphDigest'] === moduleGraphDigest &&
      existing['executionSha256'] === executionSha256 &&
      Number(existing['totalByteSize']) === totalByteSize &&
      existing['manifestSha256'] === manifestSha256;
    if (!matches) {
      throw new ContractError(
        `${operation}: kernel_execution_targets row ${targetId} already exists with conflicting metadata`,
      );
    }
    const existingMods = db
      .prepare(
        `SELECT module_name AS moduleName, role, sha256, byte_size AS byteSize, artifact_path AS artifactPath
         FROM kernel_execution_modules
         WHERE target_id = ?
         ORDER BY module_name ASC`,
      )
      .all(targetId);
    if (existingMods.length !== modules.length) {
      throw new ContractError(
        `${operation}: kernel_execution_modules count mismatch for existing target ${targetId}`,
      );
    }
    const sorted = [...modules].sort((a, b) => (a.moduleName < b.moduleName ? -1 : a.moduleName > b.moduleName ? 1 : 0));
    for (let i = 0; i < sorted.length; i++) {
      const m = sorted[i]!;
      const row = existingMods[i]!;
      if (
        row['moduleName'] !== m.moduleName ||
        row['role'] !== m.role ||
        row['sha256'] !== m.sha256 ||
        Number(row['byteSize']) !== m.byteSize
      ) {
        throw new ContractError(
          `${operation}: kernel_execution_modules metadata conflict for ${targetId} module ${m.moduleName}`,
        );
      }
      if (row['artifactPath'] !== m.artifactPath) {
        db.prepare(
          `UPDATE kernel_execution_modules SET artifact_path = ? WHERE target_id = ? AND module_name = ?`,
        ).run(m.artifactPath, targetId, m.moduleName);
      }
    }
  } else {
    db.prepare(
      `INSERT INTO kernel_execution_targets(
         id, kernel_version, upstream_tag, commit_sha, plugin_interface_version,
         base_artifact_sha256, sdk_sha256, target_host, transform_id, params_json,
         module_graph_digest, execution_sha256, total_byte_size, manifest_sha256,
         status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?)`,
    ).run(
      targetId,
      entry.version,
      entry.upstreamTag,
      entry.commit,
      entry.pluginInterfaceVersion,
      entry.runtimeArtifactSha256,
      entry.sdkSha256,
      targetHost,
      transformId,
      paramsJson,
      moduleGraphDigest,
      executionSha256,
      totalByteSize,
      manifestSha256,
      now,
    );

    const insertMod = db.prepare(
      `INSERT INTO kernel_execution_modules(
         target_id, module_name, role, sha256, byte_size, artifact_path
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const m of modules) {
      insertMod.run(targetId, m.moduleName, m.role, m.sha256, m.byteSize, m.artifactPath);
    }
    created = true;
  }

  let activated = false;
  let generation: number | null = null;
  const pointerRow = db
    .prepare(
      `SELECT active_target_id AS activeTargetId, generation
       FROM kernel_target_pointers
       WHERE kernel_version = ? AND target_host = ?`,
    )
    .get(entry.version, targetHost);

  if (activate) {
    if (pointerRow === undefined) {
      if (expectedGeneration !== undefined && expectedGeneration !== 0) {
        throw new ReleaseGenerationConflict(0, null);
      }
      db.prepare(
        `INSERT INTO kernel_target_pointers(
           kernel_version, target_host, active_target_id, generation, updated_at
         ) VALUES (?, ?, ?, 1, ?)`,
      ).run(entry.version, targetHost, targetId, now);
      activated = true;
      generation = 1;
    } else {
      const currentGen = Number(pointerRow['generation']);
      const currentTargetId = String(pointerRow['activeTargetId']);
      if (expectedGeneration !== undefined && currentGen !== expectedGeneration) {
        throw new ReleaseGenerationConflict(currentGen, currentTargetId);
      }
      if (currentTargetId === targetId) {
        activated = false;
        generation = currentGen;
      } else {
        const outcome = db
          .prepare(
            `UPDATE kernel_target_pointers
             SET active_target_id = ?, generation = generation + 1, updated_at = ?
             WHERE kernel_version = ? AND target_host = ? AND generation = ?`,
          )
          .run(targetId, now, entry.version, targetHost, currentGen);
        if (Number(outcome.changes) !== 1) {
          throw new ReleaseGenerationConflict(currentGen, currentTargetId);
        }
        activated = true;
        generation = currentGen + 1;
      }
    }
  } else if (pointerRow !== undefined) {
    generation = Number(pointerRow['generation']);
  }

  return { created, activated, generation };
}

export function prepareDshKernel(opts: PrepareDshKernelOptions): PrepareDshKernelResult {
  const { dbPath, workDir } = opts;
  const version = opts.version ?? SUPPORTED_DSH_KERNELS[0]!.version;
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'prepareDshKernel');
  const entry = findSupportedKernel(version, 'prepareDshKernel');

  const srcPath = opts.sourcePath ?? join(vendorKernelRoot(), entry.vendorRelativePath);
  const bytes = readAndVerifyKernelFile(
    srcPath,
    entry.runtimeArtifactSha256,
    entry.byteSize,
    entry.sdkSha256,
    'prepareDshKernel',
  );

  // If using the in-repo vendor directory and MANIFEST.json exists, also verify
  // and prepare all distilled execution targets before writing anything to DB.
  const vendorDir = join(vendorKernelRoot(), entry.version);
  const hasVendorManifest = opts.sourcePath === undefined && existsSync(join(vendorDir, 'MANIFEST.json'));

  const preparedTargets: Array<{
    targetHost: string;
    targetId: Digest;
    transformId: string;
    transformParams: Record<string, unknown>;
    moduleGraphDigest: Digest;
    executionSha256: Digest;
    totalByteSize: number;
    manifestSha256: Digest;
    modules: Array<ExecutionModuleRecord & { bytes: Buffer }>;
  }> = [];

  if (hasVendorManifest) {
    const { manifest, manifestSha256, dir } = readVendorKernelManifest(entry.version, vendorDir);
    for (const targetHost of Object.keys(manifest.targets).sort()) {
      const targetSpec = manifest.targets[targetHost]!;
      const srcTargetPath = join(dir, targetSpec.outputPath);
      const targetBytes = readAndVerifyKernelFile(
        srcTargetPath,
        targetSpec.executionSha256,
        targetSpec.byteSize,
        entry.sdkSha256,
        `prepareDshKernel:target(${targetHost})`,
      );
      // Confirm target artifact reproduces byte-for-byte from base.mjs + params.
      const rebuilt = applyManifestTargetTransform(bytes, targetSpec, entry.sdkSha256, 'prepareDshKernel');
      if (!targetBytes.equals(rebuilt)) {
        throw new ContractError(
          `prepareDshKernel: vendor target "${targetHost}" does not match deterministic rebuild from base.mjs`,
        );
      }

      const hex = targetSpec.executionSha256.slice('sha256:'.length);
      const destTargetPath = join(workDir, 'kernels', entry.version, 'targets', targetHost, `${hex}.js`);
      if (existsSync(destTargetPath)) {
        readAndVerifyKernelFile(
          destTargetPath,
          targetSpec.executionSha256,
          targetSpec.byteSize,
          entry.sdkSha256,
          `prepareDshKernel:existingTarget(${targetHost})`,
        );
      }

      const modRecord: ExecutionModuleRecord & { bytes: Buffer } = {
        moduleName: targetSpec.moduleName,
        role: 'dsh-kernel-base',
        sha256: targetSpec.executionSha256,
        byteSize: targetSpec.byteSize,
        artifactPath: destTargetPath,
        bytes: targetBytes,
      };
      const moduleGraphDigest = computeModuleGraphDigest({
        kernelVersion: entry.version,
        upstreamTag: entry.upstreamTag,
        commit: entry.commit,
        pluginInterfaceVersion: entry.pluginInterfaceVersion,
        baseArtifactSha256: entry.runtimeArtifactSha256,
        targetHost,
        transformId: targetSpec.transformId,
        params: targetSpec.params,
        modules: [modRecord],
      });
      assertNotSdkDigest(moduleGraphDigest, entry.sdkSha256, `prepareDshKernel:graph(${targetHost})`);

      preparedTargets.push({
        targetHost,
        targetId: moduleGraphDigest,
        transformId: targetSpec.transformId,
        transformParams: targetSpec.params,
        moduleGraphDigest,
        executionSha256: targetSpec.executionSha256,
        totalByteSize: targetSpec.byteSize,
        manifestSha256,
        modules: [modRecord],
      });
    }
  }

  const destPath = join(workDir, 'kernels', entry.version, 'base.mjs');
  const existingDest = lstatOrNull(destPath);
  if (existingDest !== null) {
    readAndVerifyKernelFile(
      destPath,
      entry.runtimeArtifactSha256,
      entry.byteSize,
      entry.sdkSha256,
      'prepareDshKernel',
    );
  } else {
    mkdirSync(dirname(destPath), { recursive: true });
    writeFileSync(destPath, bytes, { flag: 'wx' });
  }

  for (const target of preparedTargets) {
    for (const mod of target.modules) {
      const existingMod = lstatOrNull(mod.artifactPath);
      if (existingMod !== null) {
        if (existingMod.isSymbolicLink() || !existingMod.isFile()) {
          throw new ContractError(`prepareDshKernel: target module path is not a regular file: ${mod.artifactPath}`);
        }
      } else {
        mkdirSync(dirname(mod.artifactPath), { recursive: true });
        writeFileSync(mod.artifactPath, mod.bytes, { flag: 'wx' });
      }
    }
  }

  try {
    runMigrations(dbPath, undefined, busyTimeoutMs);
  } catch (err) {
    if (isSqliteBusyError(err)) {
      throw new ReleaseLockTimeoutError('prepareDshKernel', busyTimeoutMs, err);
    }
    throw err;
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    try {
      db.exec('BEGIN IMMEDIATE');
      const created = upsertBaseRowInTx(db, entry, destPath, 'prepareDshKernel');

      const registeredTargets: NonNullable<PrepareDshKernelResult['executionTargets']> = [];
      for (const target of preparedTargets) {
        const res = registerTargetInTx(db, {
          targetId: target.targetId,
          entry,
          targetHost: target.targetHost,
          transformId: target.transformId,
          transformParams: target.transformParams,
          moduleGraphDigest: target.moduleGraphDigest,
          executionSha256: target.executionSha256,
          totalByteSize: target.totalByteSize,
          manifestSha256: target.manifestSha256,
          modules: target.modules.map(({ bytes: _b, ...rest }) => rest),
          activate: true,
          operation: 'prepareDshKernel',
        });
        registeredTargets.push({
          targetHost: target.targetHost,
          targetId: target.targetId,
          executionSha256: target.executionSha256,
          moduleGraphDigest: target.moduleGraphDigest,
          generation: res.generation ?? 1,
        });
      }

      db.exec('COMMIT');
      return {
        created,
        version: entry.version,
        upstreamTag: entry.upstreamTag,
        commit: entry.commit,
        pluginInterfaceVersion: entry.pluginInterfaceVersion,
        runtimeArtifactSha256: entry.runtimeArtifactSha256,
        sdkSha256: entry.sdkSha256,
        byteSize: entry.byteSize,
        artifactPath: destPath,
        ...(registeredTargets.length > 0 ? { executionTargets: registeredTargets } : {}),
      };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('prepareDshKernel', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Verify and register an execution target (either from the in-repo vendor
 * MANIFEST.json or from an explicit multi-module graph provided by Z3/Z4).
 *
 * Phase 1 (zero DB writes): verify base.mjs, verify every module's file bytes
 * against expectedSha256 & expectedByteSize, reject any SDK digest spoofing,
 * and compute deterministic moduleGraphDigest.
 * Phase 2 (atomic transaction): record target + modules and optionally advance
 * kernel_target_pointers. Any failure leaves existing pointers untouched.
 */
export function registerExecutionTarget(opts: RegisterExecutionTargetOptions): RegisterExecutionTargetResult {
  const { dbPath, workDir, targetHost } = opts;
  const version = opts.version ?? SUPPORTED_DSH_KERNELS[0]!.version;
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'registerExecutionTarget');
  const activate = opts.activate !== false;

  if (!TARGET_HOST_RE.test(targetHost)) {
    throw new ContractError(
      `registerExecutionTarget: invalid targetHost "${targetHost}" (expected ${TARGET_HOST_RE.source})`,
    );
  }
  if (
    opts.expectedGeneration !== undefined &&
    (!Number.isSafeInteger(opts.expectedGeneration) || opts.expectedGeneration < 0)
  ) {
    throw new ContractError(
      `registerExecutionTarget: expectedGeneration must be a non-negative integer, got ${String(opts.expectedGeneration)}`,
    );
  }

  const entry = findSupportedKernel(version, 'registerExecutionTarget');
  const { manifest, manifestSha256, dir: vendorDir } = readVendorKernelManifest(
    entry.version,
    opts.vendorVersionDir,
  );

  // Verify upstream base.mjs first.
  const baseSourcePath = opts.baseSourcePath ?? join(vendorDir, manifest.kernelBase.outputPath);
  const baseBytes = readAndVerifyKernelFile(
    baseSourcePath,
    entry.runtimeArtifactSha256,
    entry.byteSize,
    entry.sdkSha256,
    'registerExecutionTarget:base',
  );

  // Resolve and verify every module BEFORE touching workDir or SQLite.
  let transformId: string;
  let transformParams: Record<string, unknown>;
  const verifiedModules: Array<ExecutionModuleRecord & { bytes: Buffer }> = [];

  if (opts.modules !== undefined) {
    if (opts.modules.length === 0) {
      throw new ContractError('registerExecutionTarget: modules array must not be empty');
    }
    transformId = opts.transformId ?? 'custom-module-graph-v1';
    transformParams = opts.params ?? {};
    const seen = new Set<string>();
    for (const mod of opts.modules) {
      if (!mod.moduleName || mod.moduleName.includes('..') || mod.moduleName.includes('\\')) {
        throw new ContractError(`registerExecutionTarget: invalid moduleName "${mod.moduleName}"`);
      }
      if (seen.has(mod.moduleName)) {
        throw new ContractError(`registerExecutionTarget: duplicate moduleName "${mod.moduleName}"`);
      }
      seen.add(mod.moduleName);
      if (!mod.role || typeof mod.role !== 'string') {
        throw new ContractError(`registerExecutionTarget: module "${mod.moduleName}" requires a non-empty role`);
      }
      const modBytes = readAndVerifyKernelFile(
        mod.sourcePath,
        mod.expectedSha256,
        mod.expectedByteSize,
        entry.sdkSha256,
        `registerExecutionTarget:module(${mod.moduleName})`,
      );
      const hex = mod.expectedSha256.slice('sha256:'.length);
      const destModPath = join(workDir, 'kernels', entry.version, 'targets', targetHost, `${hex}.mjs`);
      if (existsSync(destModPath)) {
        readAndVerifyKernelFile(
          destModPath,
          mod.expectedSha256,
          mod.expectedByteSize,
          entry.sdkSha256,
          `registerExecutionTarget:existingModule(${mod.moduleName})`,
        );
      }
      verifiedModules.push({
        moduleName: mod.moduleName,
        role: mod.role,
        sha256: mod.expectedSha256,
        byteSize: mod.expectedByteSize,
        artifactPath: destModPath,
        bytes: modBytes,
      });
    }
  } else {
    const manifestTarget = Object.hasOwn(manifest.targets, targetHost)
      ? manifest.targets[targetHost]
      : undefined;
    if (!manifestTarget) {
      throw new ContractError(
        `registerExecutionTarget: targetHost "${targetHost}" is not declared in MANIFEST.json for ${entry.version} (declared: ${Object.keys(manifest.targets).join(', ')})`,
      );
    }
    transformId = opts.transformId ?? manifestTarget.transformId;
    transformParams = opts.params ?? manifestTarget.params;
    const srcTargetPath = join(vendorDir, manifestTarget.outputPath);
    const targetBytes = readAndVerifyKernelFile(
      srcTargetPath,
      manifestTarget.executionSha256,
      manifestTarget.byteSize,
      entry.sdkSha256,
      `registerExecutionTarget:target(${targetHost})`,
    );
    const rebuilt = applyManifestTargetTransform(
      baseBytes,
      manifestTarget,
      entry.sdkSha256,
      'registerExecutionTarget',
    );
    if (!targetBytes.equals(rebuilt)) {
      throw new ContractError(
        `registerExecutionTarget: target "${targetHost}" bytes on disk do not match deterministic rebuild`,
      );
    }
    const hex = manifestTarget.executionSha256.slice('sha256:'.length);
    const destTargetPath = join(workDir, 'kernels', entry.version, 'targets', targetHost, `${hex}.js`);
    if (existsSync(destTargetPath)) {
      readAndVerifyKernelFile(
        destTargetPath,
        manifestTarget.executionSha256,
        manifestTarget.byteSize,
        entry.sdkSha256,
        `registerExecutionTarget:existingTarget(${targetHost})`,
      );
    }
    verifiedModules.push({
      moduleName: manifestTarget.moduleName,
      role: 'dsh-kernel-base',
      sha256: manifestTarget.executionSha256,
      byteSize: manifestTarget.byteSize,
      artifactPath: destTargetPath,
      bytes: targetBytes,
    });
  }

  verifiedModules.sort((a, b) => (a.moduleName < b.moduleName ? -1 : a.moduleName > b.moduleName ? 1 : 0));

  const moduleGraphDigest = computeModuleGraphDigest({
    kernelVersion: entry.version,
    upstreamTag: entry.upstreamTag,
    commit: entry.commit,
    pluginInterfaceVersion: entry.pluginInterfaceVersion,
    baseArtifactSha256: entry.runtimeArtifactSha256,
    targetHost,
    transformId,
    params: transformParams,
    modules: verifiedModules,
  });
  assertNotSdkDigest(moduleGraphDigest, entry.sdkSha256, 'registerExecutionTarget:moduleGraphDigest');

  const primaryKernelMod =
    verifiedModules.find((m) => m.role === 'dsh-kernel-base') ??
    verifiedModules.find((m) => m.moduleName === 'dsh-kernel-base.js');
  const executionSha256 = primaryKernelMod ? primaryKernelMod.sha256 : moduleGraphDigest;
  assertNotSdkDigest(executionSha256, entry.sdkSha256, 'registerExecutionTarget:executionSha256');

  const totalByteSize = verifiedModules.reduce((acc, m) => acc + m.byteSize, 0);
  const targetId = moduleGraphDigest;

  // Materialize verified files into workDir.
  const destBasePath = join(workDir, 'kernels', entry.version, 'base.mjs');
  const existingDestBase = lstatOrNull(destBasePath);
  if (existingDestBase !== null) {
    readAndVerifyKernelFile(
      destBasePath,
      entry.runtimeArtifactSha256,
      entry.byteSize,
      entry.sdkSha256,
      'registerExecutionTarget:destBase',
    );
  } else {
    mkdirSync(dirname(destBasePath), { recursive: true });
    writeFileSync(destBasePath, baseBytes, { flag: 'wx' });
  }

  for (const mod of verifiedModules) {
    const existingMod = lstatOrNull(mod.artifactPath);
    if (existingMod !== null) {
      if (existingMod.isSymbolicLink() || !existingMod.isFile()) {
        throw new ContractError(`registerExecutionTarget: target module path is not a regular file: ${mod.artifactPath}`);
      }
    } else {
      mkdirSync(dirname(mod.artifactPath), { recursive: true });
      writeFileSync(mod.artifactPath, mod.bytes, { flag: 'wx' });
    }
  }

  try {
    runMigrations(dbPath, undefined, busyTimeoutMs);
  } catch (err) {
    if (isSqliteBusyError(err)) {
      throw new ReleaseLockTimeoutError('registerExecutionTarget', busyTimeoutMs, err);
    }
    throw err;
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    try {
      db.exec('BEGIN IMMEDIATE');
      upsertBaseRowInTx(db, entry, destBasePath, 'registerExecutionTarget');
      const moduleRecords = verifiedModules.map(({ bytes: _b, ...rest }) => rest);
      const outcome = registerTargetInTx(db, {
        targetId,
        entry,
        targetHost,
        transformId,
        transformParams,
        moduleGraphDigest,
        executionSha256,
        totalByteSize,
        manifestSha256,
        modules: moduleRecords,
        activate,
        expectedGeneration: opts.expectedGeneration,
        operation: 'registerExecutionTarget',
      });
      db.exec('COMMIT');

      return {
        targetId,
        created: outcome.created,
        activated: outcome.activated,
        generation: outcome.generation,
        kernelVersion: entry.version,
        upstreamTag: entry.upstreamTag,
        commit: entry.commit,
        pluginInterfaceVersion: entry.pluginInterfaceVersion,
        baseArtifactSha256: entry.runtimeArtifactSha256,
        sdkSha256: entry.sdkSha256,
        targetHost,
        transformId,
        params: transformParams,
        moduleGraphDigest,
        executionSha256,
        totalByteSize,
        manifestSha256,
        modules: moduleRecords,
      };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('registerExecutionTarget', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

interface VerifiedTargetRow {
  id: Digest;
  kernelVersion: string;
  upstreamTag: string;
  commitSha: string;
  pluginInterfaceVersion: number;
  baseArtifactSha256: Digest;
  sdkSha256: Digest;
  targetHost: string;
  transformId: string;
  moduleGraphDigest: Digest;
  executionSha256: Digest;
  totalByteSize: number;
  manifestSha256: Digest;
}

function verifyTargetRowWithDb(
  db: DatabaseSync,
  targetId: string,
  operation: string,
): {
  row: VerifiedTargetRow;
  params: Record<string, unknown>;
  modules: Array<ExecutionModuleRecord & { content: Buffer }>;
} {
  const rawRow = db
    .prepare(
      `SELECT id,
              kernel_version AS kernelVersion,
              upstream_tag AS upstreamTag,
              commit_sha AS commitSha,
              plugin_interface_version AS pluginInterfaceVersion,
              base_artifact_sha256 AS baseArtifactSha256,
              sdk_sha256 AS sdkSha256,
              target_host AS targetHost,
              transform_id AS transformId,
              params_json AS paramsJson,
              module_graph_digest AS moduleGraphDigest,
              execution_sha256 AS executionSha256,
              total_byte_size AS totalByteSize,
              manifest_sha256 AS manifestSha256,
              status
       FROM kernel_execution_targets
       WHERE id = ?`,
    )
    .get(targetId);

  if (rawRow === undefined) {
    throw new ContractError(`${operation}: execution target "${targetId}" is not registered`);
  }

  const verifiedTargetId = expectDigest(rawRow['id'], `${operation}:id`);
  const kernelVersion = expectNonEmptyString(rawRow['kernelVersion'], `${operation}:kernelVersion`);
  const upstreamTag = expectNonEmptyString(rawRow['upstreamTag'], `${operation}:upstreamTag`);
  const commit = expectNonEmptyString(rawRow['commitSha'], `${operation}:commitSha`);
  const pluginInterfaceVersion = expectNonNegativeInt(
    rawRow['pluginInterfaceVersion'],
    `${operation}:pluginInterfaceVersion`,
  );
  const baseArtifactSha256 = expectDigest(rawRow['baseArtifactSha256'], `${operation}:baseArtifactSha256`);
  const sdkSha256 = expectDigest(rawRow['sdkSha256'], `${operation}:sdkSha256`);
  const targetHost = expectNonEmptyString(rawRow['targetHost'], `${operation}:targetHost`);
  const transformId = expectNonEmptyString(rawRow['transformId'], `${operation}:transformId`);
  const paramsJson = expectNonEmptyString(rawRow['paramsJson'], `${operation}:paramsJson`);
  const expectedGraphDigest = expectDigest(rawRow['moduleGraphDigest'], `${operation}:moduleGraphDigest`);
  const executionSha256 = expectDigest(rawRow['executionSha256'], `${operation}:executionSha256`);
  const expectedTotalByteSize = expectNonNegativeInt(rawRow['totalByteSize'], `${operation}:totalByteSize`);
  const manifestSha256 = expectDigest(rawRow['manifestSha256'], `${operation}:manifestSha256`);

  assertNotSdkDigest(baseArtifactSha256, sdkSha256, `${operation}:baseArtifactSha256`);
  assertNotSdkDigest(executionSha256, sdkSha256, `${operation}:executionSha256`);
  assertNotSdkDigest(expectedGraphDigest, sdkSha256, `${operation}:moduleGraphDigest`);

  let params: Record<string, unknown>;
  try {
    const parsed: unknown = parseSafeJson(paramsJson);
    if (!isPlainObject(parsed)) {
      throw new Error('params_json is not an object');
    }
    params = parsed;
  } catch (err) {
    if (forbiddenJsonKeyOf(err)) {
      throw new ContractError(
        `${operation}: corrupt params_json on target ${targetId}: params_json contains forbidden key "${err.key}"`,
      );
    }
    throw new ContractError(`${operation}: corrupt params_json on target ${targetId}: ${errText(err)}`);
  }

  // Verify corresponding dsh_kernel_bases row & disk file.
  const baseRow = db
    .prepare(
      `SELECT byte_size AS byteSize, artifact_path AS artifactPath
       FROM dsh_kernel_bases
       WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
    )
    .get(kernelVersion, commit, baseArtifactSha256);
  if (baseRow === undefined) {
    throw new ContractError(
      `${operation}: dsh_kernel_bases row missing for ${kernelVersion} (${commit}, ${baseArtifactSha256})`,
    );
  }
  readAndVerifyKernelFile(
    expectNonEmptyString(baseRow['artifactPath'], `${operation}:base.artifactPath`),
    baseArtifactSha256,
    expectNonNegativeInt(baseRow['byteSize'], `${operation}:base.byteSize`),
    sdkSha256,
    `${operation}:base`,
  );

  const modRows = db
    .prepare(
      `SELECT module_name AS moduleName,
              role,
              sha256,
              byte_size AS byteSize,
              artifact_path AS artifactPath
       FROM kernel_execution_modules
       WHERE target_id = ?
       ORDER BY module_name ASC`,
    )
    .all(targetId);

  if (modRows.length === 0) {
    throw new ContractError(`${operation}: execution target "${targetId}" has zero registered modules`);
  }

  let actualTotalBytes = 0;
  const modules: Array<ExecutionModuleRecord & { content: Buffer }> = [];
  for (const modRow of modRows) {
    const moduleName = expectNonEmptyString(modRow['moduleName'], `${operation}:module.moduleName`);
    const role = expectNonEmptyString(modRow['role'], `${operation}:module(${moduleName}).role`);
    const sha256 = expectDigest(modRow['sha256'], `${operation}:module(${moduleName}).sha256`);
    const byteSize = expectNonNegativeInt(modRow['byteSize'], `${operation}:module(${moduleName}).byteSize`);
    const artifactPath = expectNonEmptyString(
      modRow['artifactPath'],
      `${operation}:module(${moduleName}).artifactPath`,
    );

    const content = readAndVerifyKernelFile(
      artifactPath,
      sha256,
      byteSize,
      sdkSha256,
      `${operation}:module(${moduleName})`,
    );
    actualTotalBytes += byteSize;
    modules.push({ moduleName, role, sha256, byteSize, artifactPath, content });
  }

  if (actualTotalBytes !== expectedTotalByteSize) {
    throw new ContractError(
      `${operation}: total byte size mismatch for target "${targetId}": expected ${expectedTotalByteSize}, got ${actualTotalBytes}`,
    );
  }

  const recomputedGraphDigest = computeModuleGraphDigest({
    kernelVersion,
    upstreamTag,
    commit,
    pluginInterfaceVersion,
    baseArtifactSha256,
    targetHost,
    transformId,
    params,
    modules,
  });
  if (recomputedGraphDigest !== expectedGraphDigest) {
    throw new ContractError(
      `${operation}: moduleGraphDigest mismatch for target "${targetId}": expected ${expectedGraphDigest}, recomputed ${recomputedGraphDigest}`,
    );
  }

  const row: VerifiedTargetRow = {
    id: verifiedTargetId,
    kernelVersion,
    upstreamTag,
    commitSha: commit,
    pluginInterfaceVersion,
    baseArtifactSha256,
    sdkSha256,
    targetHost,
    transformId,
    moduleGraphDigest: expectedGraphDigest,
    executionSha256,
    totalByteSize: expectedTotalByteSize,
    manifestSha256,
  };

  return { row, params, modules };
}

/**
 * Strictly read-only verification of execution targets:
 * - In `vendorOnly` mode: verifies cold-clone `vendor/dsh-kernel/<version>/MANIFEST.json`,
 *   `base.mjs`, all declared target artifacts (re-applying transforms), all 4 storage files,
 *   and all upstream license files without requiring any database or external repository.
 * - In catalog mode: opens `dbPath` read-only and verifies every module file on disk
 *   (sha256 + byteSize + non-SDK + recomputed moduleGraphDigest) and base artifact.
 *   Never writes to the database or moves any pointer.
 */
export function verifyExecutionTarget(opts: VerifyExecutionTargetOptions): VerifyExecutionTargetResult {
  const version = opts.version ?? SUPPORTED_DSH_KERNELS[0]!.version;

  if (opts.vendorOnly === true || opts.dbPath === undefined) {
    const { manifest, manifestSha256, dir } = readVendorKernelManifest(version, opts.vendorVersionDir);
    const baseBytes = readAndVerifyKernelFile(
      join(dir, manifest.kernelBase.outputPath),
      manifest.kernelBase.sha256,
      manifest.kernelBase.byteSize,
      manifest.sdkSha256,
      'verifyExecutionTarget:vendor:base',
    );

    const targetHosts = opts.targetHost
      ? [opts.targetHost]
      : Object.keys(manifest.targets).sort();
    const modulesVerified: VerifyExecutionTargetResult['modulesVerified'] = [];
    let selectedTarget: VendorManifestTarget | undefined;

    for (const host of targetHosts) {
      const targetSpec = Object.hasOwn(manifest.targets, host)
        ? manifest.targets[host]
        : undefined;
      if (!targetSpec) {
        throw new ContractError(
          `verifyExecutionTarget: targetHost "${host}" not found in vendor MANIFEST.json for ${version}`,
        );
      }
      const absTarget = join(dir, targetSpec.outputPath);
      const targetBytes = readAndVerifyKernelFile(
        absTarget,
        targetSpec.executionSha256,
        targetSpec.byteSize,
        manifest.sdkSha256,
        `verifyExecutionTarget:vendor:target(${host})`,
      );
      const rebuilt = applyManifestTargetTransform(
        baseBytes,
        targetSpec,
        manifest.sdkSha256,
        'verifyExecutionTarget:vendor',
      );
      if (!targetBytes.equals(rebuilt)) {
        throw new ContractError(
          `verifyExecutionTarget: vendor target "${host}" bytes differ from deterministic rebuild`,
        );
      }
      modulesVerified.push({
        moduleName: targetSpec.moduleName,
        role: `execution-target:${host}`,
        sha256: targetSpec.executionSha256,
        byteSize: targetSpec.byteSize,
        artifactPath: absTarget,
      });
      if (opts.targetHost === host) selectedTarget = targetSpec;
    }

    for (const sf of manifest.storagePackage.files) {
      readAndVerifyKernelFile(
        join(dir, sf.outputPath),
        sf.sha256,
        sf.byteSize,
        manifest.sdkSha256,
        `verifyExecutionTarget:vendor:storage(${sf.outputPath})`,
      );
    }

    for (const lic of manifest.licenses) {
      readAndVerifyKernelFile(
        join(dir, lic.outputPath),
        lic.sha256,
        lic.byteSize,
        manifest.sdkSha256,
        `verifyExecutionTarget:vendor:license(${lic.outputPath})`,
      );
    }

    return {
      ok: true,
      mode: 'vendor-only',
      kernelVersion: manifest.version,
      upstreamTag: manifest.upstream.tag,
      commit: manifest.upstream.commit,
      ...(selectedTarget
        ? {
            targetHost: selectedTarget.targetHost,
            executionSha256: selectedTarget.executionSha256,
          }
        : {}),
      baseArtifactSha256: manifest.kernelBase.sha256,
      sdkSha256: manifest.sdkSha256,
      manifestSha256,
      modulesVerified,
      storageFilesVerified: manifest.storagePackage.files.length,
      licensesVerified: manifest.licenses.length,
    };
  }

  const dbPath = opts.dbPath;
  if (!existsSync(dbPath)) {
    throw new ContractError(`verifyExecutionTarget: catalog database does not exist at ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!hasTable(db, 'kernel_execution_targets') || !hasTable(db, 'kernel_execution_modules')) {
      throw new ContractError(
        `verifyExecutionTarget: catalog database at ${dbPath} has no execution target tables (run register or prepare first)`,
      );
    }

    const targetHost = opts.targetHost ?? 'cloudflare-workers';
    let targetId = opts.targetId;
    let activeTargetId: Digest | null = null;
    let generation: number | null = null;

    if (hasTable(db, 'kernel_target_pointers')) {
      const ptr = db
        .prepare(
          `SELECT active_target_id AS activeTargetId, generation
           FROM kernel_target_pointers
           WHERE kernel_version = ? AND target_host = ?`,
        )
        .get(version, targetHost);
      if (ptr !== undefined) {
        activeTargetId = expectDigest(ptr['activeTargetId'], 'verifyExecutionTarget:activeTargetId');
        generation = expectNonNegativeInt(ptr['generation'], 'verifyExecutionTarget:generation');
        if (targetId === undefined) {
          targetId = activeTargetId;
        }
      }
    }

    if (targetId === undefined) {
      throw new ContractError(
        `verifyExecutionTarget: no active execution target registered for version "${version}" target "${targetHost}"`,
      );
    }

    const verified = verifyTargetRowWithDb(db, targetId, 'verifyExecutionTarget');
    return {
      ok: true,
      mode: 'catalog',
      kernelVersion: verified.row.kernelVersion,
      upstreamTag: verified.row.upstreamTag,
      commit: verified.row.commitSha,
      targetHost: verified.row.targetHost,
      targetId: verified.row.id,
      activeTargetId,
      generation,
      baseArtifactSha256: verified.row.baseArtifactSha256,
      sdkSha256: verified.row.sdkSha256,
      executionSha256: verified.row.executionSha256,
      moduleGraphDigest: verified.row.moduleGraphDigest,
      manifestSha256: verified.row.manifestSha256,
      modulesVerified: verified.modules.map(({ content: _c, ...rest }) => rest),
    };
  } finally {
    db.close();
  }
}

/**
 * Read-only loader for Z3/Z4: reads and byte-verifies the active execution
 * target bundle for `(version, targetHost)`.
 */
export function readActiveExecutionTarget(opts: {
  dbPath: string;
  version: string;
  targetHost: string;
}): VerifiedExecutionTargetBundle {
  const { dbPath, version, targetHost } = opts;
  if (!existsSync(dbPath)) {
    throw new ContractError(`readActiveExecutionTarget: catalog database does not exist at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!hasTable(db, 'kernel_target_pointers') || !hasTable(db, 'kernel_execution_targets')) {
      throw new ContractError(
        `readActiveExecutionTarget: execution target tables not initialized in ${dbPath}`,
      );
    }
    const ptr = db
      .prepare(
        `SELECT active_target_id AS activeTargetId, generation
         FROM kernel_target_pointers
         WHERE kernel_version = ? AND target_host = ?`,
      )
      .get(version, targetHost);
    if (ptr === undefined) {
      throw new ContractError(
        `readActiveExecutionTarget: no active execution target for ${version} (${targetHost})`,
      );
    }
    const activeTargetId = expectDigest(ptr['activeTargetId'], 'readActiveExecutionTarget:activeTargetId');
    const generation = expectNonNegativeInt(ptr['generation'], 'readActiveExecutionTarget:generation');
    const verified = verifyTargetRowWithDb(db, activeTargetId, 'readActiveExecutionTarget');
    return {
      targetId: activeTargetId,
      kernelVersion: verified.row.kernelVersion,
      upstreamTag: verified.row.upstreamTag,
      commit: verified.row.commitSha,
      pluginInterfaceVersion: verified.row.pluginInterfaceVersion,
      baseArtifactSha256: verified.row.baseArtifactSha256,
      sdkSha256: verified.row.sdkSha256,
      targetHost: verified.row.targetHost,
      transformId: verified.row.transformId,
      params: verified.params,
      moduleGraphDigest: verified.row.moduleGraphDigest,
      executionSha256: verified.row.executionSha256,
      totalByteSize: verified.row.totalByteSize,
      manifestSha256: verified.row.manifestSha256,
      generation,
      modules: verified.modules,
    };
  } finally {
    db.close();
  }
}

/** Strictly read-only status snapshot of kernel bases, target pointers, and registered targets. */
export function getKernelStatus(opts: {
  dbPath: string;
  version?: string;
  targetHost?: string;
}): KernelStatusSnapshot {
  const { dbPath, version, targetHost } = opts;
  if (!existsSync(dbPath)) {
    throw new ContractError(`getKernelStatus: catalog database does not exist at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const bases: ListedDshKernelBase[] = hasTable(db, 'dsh_kernel_bases')
      ? db
          .prepare(
            `SELECT version,
                    upstream_tag AS upstreamTag,
                    commit_sha AS commitSha,
                    plugin_interface_version AS pluginInterfaceVersion,
                    runtime_artifact_sha256 AS runtimeArtifactSha256,
                    sdk_sha256 AS sdkSha256,
                    byte_size AS byteSize,
                    artifact_path AS artifactPath,
                    created_at AS createdAt
             FROM dsh_kernel_bases
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all()
          .map((row) => ({
            version: String(row['version']),
            upstreamTag: String(row['upstreamTag']),
            commit: String(row['commitSha']),
            pluginInterfaceVersion: Number(row['pluginInterfaceVersion']),
            runtimeArtifactSha256: expectDigest(
              row['runtimeArtifactSha256'],
              'getKernelStatus:dsh_kernel_bases.runtimeArtifactSha256',
            ),
            sdkSha256: expectDigest(row['sdkSha256'], 'getKernelStatus:dsh_kernel_bases.sdkSha256'),
            byteSize: Number(row['byteSize']),
            artifactPath: String(row['artifactPath']),
            createdAt: String(row['createdAt']),
          }))
          .filter((b) => version === undefined || b.version === version)
      : [];

    const pointers: KernelTargetPointerRecord[] = hasTable(db, 'kernel_target_pointers')
      ? db
          .prepare(
            `SELECT kernel_version AS kernelVersion,
                    target_host AS targetHost,
                    active_target_id AS activeTargetId,
                    generation,
                    updated_at AS updatedAt
             FROM kernel_target_pointers
             ORDER BY kernel_version ASC, target_host ASC`,
          )
          .all()
          .map((row) => ({
            kernelVersion: String(row['kernelVersion']),
            targetHost: String(row['targetHost']),
            activeTargetId: expectDigest(
              row['activeTargetId'],
              'getKernelStatus:kernel_target_pointers.activeTargetId',
            ),
            generation: Number(row['generation']),
            updatedAt: String(row['updatedAt']),
          }))
          .filter(
            (p) =>
              (version === undefined || p.kernelVersion === version) &&
              (targetHost === undefined || p.targetHost === targetHost),
          )
      : [];

    const activeIds = new Set(pointers.map((p) => `${p.kernelVersion}:${p.targetHost}:${p.activeTargetId}`));

    const targets: ListedExecutionTarget[] =
      hasTable(db, 'kernel_execution_targets') && hasTable(db, 'kernel_execution_modules')
        ? db
            .prepare(
              `SELECT id,
                      kernel_version AS kernelVersion,
                      upstream_tag AS upstreamTag,
                      commit_sha AS commitSha,
                      plugin_interface_version AS pluginInterfaceVersion,
                      base_artifact_sha256 AS baseArtifactSha256,
                      sdk_sha256 AS sdkSha256,
                      target_host AS targetHost,
                      transform_id AS transformId,
                      params_json AS paramsJson,
                      module_graph_digest AS moduleGraphDigest,
                      execution_sha256 AS executionSha256,
                      total_byte_size AS totalByteSize,
                      manifest_sha256 AS manifestSha256,
                      status,
                      created_at AS createdAt
               FROM kernel_execution_targets
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all()
            .filter(
              (row) =>
                (version === undefined || String(row['kernelVersion']) === version) &&
                (targetHost === undefined || String(row['targetHost']) === targetHost),
            )
            .map((row) => {
              const id = expectDigest(row['id'], 'getKernelStatus:kernel_execution_targets.id');
              const kv = String(row['kernelVersion']);
              const th = String(row['targetHost']);
              const modules = db
                .prepare(
                  `SELECT module_name AS moduleName,
                          role,
                          sha256,
                          byte_size AS byteSize,
                          artifact_path AS artifactPath
                   FROM kernel_execution_modules
                   WHERE target_id = ?
                   ORDER BY module_name ASC`,
                )
                .all(id)
                .map((m) => ({
                  moduleName: String(m['moduleName']),
                  role: String(m['role']),
                  sha256: expectDigest(m['sha256'], 'getKernelStatus:kernel_execution_modules.sha256'),
                  byteSize: Number(m['byteSize']),
                  artifactPath: String(m['artifactPath']),
                }));

              let parsedParams: Record<string, unknown> = {};
              try {
                const rawParams: unknown = parseSafeJson(String(row['paramsJson']));
                if (isPlainObject(rawParams)) {
                  parsedParams = rawParams;
                }
              } catch {
                parsedParams = {};
              }

              return {
                targetId: id,
                kernelVersion: kv,
                upstreamTag: String(row['upstreamTag']),
                commit: String(row['commitSha']),
                pluginInterfaceVersion: Number(row['pluginInterfaceVersion']),
                baseArtifactSha256: expectDigest(
                  row['baseArtifactSha256'],
                  'getKernelStatus:kernel_execution_targets.baseArtifactSha256',
                ),
                sdkSha256: expectDigest(
                  row['sdkSha256'],
                  'getKernelStatus:kernel_execution_targets.sdkSha256',
                ),
                targetHost: th,
                transformId: String(row['transformId']),
                params: parsedParams,
                moduleGraphDigest: expectDigest(
                  row['moduleGraphDigest'],
                  'getKernelStatus:kernel_execution_targets.moduleGraphDigest',
                ),
                executionSha256: expectDigest(
                  row['executionSha256'],
                  'getKernelStatus:kernel_execution_targets.executionSha256',
                ),
                totalByteSize: Number(row['totalByteSize']),
                manifestSha256: expectDigest(
                  row['manifestSha256'],
                  'getKernelStatus:kernel_execution_targets.manifestSha256',
                ),
                status: String(row['status']),
                active: activeIds.has(`${kv}:${th}:${id}`),
                createdAt: String(row['createdAt']),
                modules,
              };
            })
        : [];

    return {
      dbPath,
      supportedVersions: SUPPORTED_DSH_KERNELS.map((k) => k.version),
      bases,
      pointers,
      targets,
    };
  } finally {
    db.close();
  }
}

export function readDshKernelBase(opts: ReadDshKernelBaseOptions): DshKernelBaseRecord {
  const { dbPath, pin } = opts;
  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
    throw new ContractError(
      `readDshKernelBase: sdkSha256 cannot equal runtimeArtifactSha256 (${pin.runtimeArtifactSha256})`,
    );
  }
  if (SUPPORTED_DSH_KERNELS.some((k) => k.sdkSha256 === pin.runtimeArtifactSha256)) {
    throw new ContractError(
      `readDshKernelBase: runtimeArtifactSha256 ${pin.runtimeArtifactSha256} is an SDK digest, not a runtime kernel base`,
    );
  }
  if (!existsSync(dbPath)) {
    throw new ContractError(`readDshKernelBase: catalog database does not exist at ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT upstream_tag AS upstreamTag,
                plugin_interface_version AS pluginInterfaceVersion,
                sdk_sha256 AS sdkSha256,
                byte_size AS byteSize,
                artifact_path AS artifactPath
         FROM dsh_kernel_bases
         WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
      )
      .get(pin.version, pin.commit, pin.runtimeArtifactSha256);

    if (row === undefined) {
      throw new ContractError(
        `readDshKernelBase: DSH kernel ${pin.version} (${pin.commit}, ${pin.runtimeArtifactSha256}) is not prepared in catalog; run scripts/kernel-admin.ts prepare first`,
      );
    }

    const upstreamTag = row['upstreamTag'];
    const iface = Number(row['pluginInterfaceVersion']);
    const sdkSha256 = expectDigest(row['sdkSha256'], 'readDshKernelBase:sdkSha256');
    const byteSize = Number(row['byteSize']);
    const artifactPath = row['artifactPath'];

    if (
      typeof upstreamTag !== 'string' ||
      !Number.isSafeInteger(iface) ||
      !Number.isSafeInteger(byteSize) ||
      byteSize < 0 ||
      typeof artifactPath !== 'string'
    ) {
      throw new ContractError(`readDshKernelBase: corrupt dsh_kernel_bases row for ${pin.version}`);
    }

    if (upstreamTag !== pin.upstreamTag || iface !== pin.pluginInterfaceVersion) {
      throw new ContractError(
        `readDshKernelBase: metadata mismatch for ${pin.version}: expected (${pin.upstreamTag}, v${pin.pluginInterfaceVersion}), found (${upstreamTag}, v${iface})`,
      );
    }
    if (sdkSha256 === pin.runtimeArtifactSha256) {
      throw new ContractError(
        `readDshKernelBase: catalog row has sdk_sha256 equal to runtime_artifact_sha256 (${sdkSha256})`,
      );
    }
    if (pin.sdkSha256 !== undefined && sdkSha256 !== pin.sdkSha256) {
      throw new ContractError(
        `readDshKernelBase: sdkSha256 mismatch for ${pin.version}: expected ${pin.sdkSha256}, found ${sdkSha256}`,
      );
    }

    const content = readAndVerifyKernelFile(
      artifactPath,
      pin.runtimeArtifactSha256,
      byteSize,
      sdkSha256,
      'readDshKernelBase',
    );
    return { pin, content, artifactPath };
  } finally {
    db.close();
  }
}

export function listDshKernelBases(dbPath: string): ListedDshKernelBase[] {
  if (!existsSync(dbPath)) {
    throw new ContractError(`listDshKernelBases: catalog database does not exist at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!hasTable(db, 'dsh_kernel_bases')) return [];
    return db
      .prepare(
        `SELECT version,
                upstream_tag AS upstreamTag,
                commit_sha AS commitSha,
                plugin_interface_version AS pluginInterfaceVersion,
                runtime_artifact_sha256 AS runtimeArtifactSha256,
                sdk_sha256 AS sdkSha256,
                byte_size AS byteSize,
                artifact_path AS artifactPath,
                created_at AS createdAt
         FROM dsh_kernel_bases
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all()
      .map((row) => ({
        version: String(row['version']),
        upstreamTag: String(row['upstreamTag']),
        commit: String(row['commitSha']),
        pluginInterfaceVersion: Number(row['pluginInterfaceVersion']),
        runtimeArtifactSha256: expectDigest(
          row['runtimeArtifactSha256'],
          'listDshKernelBases:runtimeArtifactSha256',
        ),
        sdkSha256: expectDigest(row['sdkSha256'], 'listDshKernelBases:sdkSha256'),
        byteSize: Number(row['byteSize']),
        artifactPath: String(row['artifactPath']),
        createdAt: String(row['createdAt']),
      }));
  } finally {
    db.close();
  }
}

/**
 * Verify a DSH kernel pin against its catalog registration and the registered
 * artifact bytes on disk: the dsh_kernel_bases row must exist for
 * (version, commit, runtimeArtifactSha256), the row metadata must match the
 * pin, and the registered artifact file must still digest- and size-verify.
 * Unlike {@link requireVerifiedDshKernelBaseForLock} this gate needs no
 * release workDir, so it also guards operations whose target release's
 * workDir may legitimately be gone (e.g. rollbackRelease).
 */
export function requireVerifiedRegisteredDshKernelBase(
  db: DatabaseSync,
  pin: DshKernelPin,
  operation: string,
): { sdkSha256: Digest; byteSize: number; artifactPath: string } {
  const row = db
    .prepare(
      `SELECT upstream_tag AS upstreamTag,
              plugin_interface_version AS pluginInterfaceVersion,
              sdk_sha256 AS sdkSha256,
              byte_size AS byteSize,
              artifact_path AS artifactPath
       FROM dsh_kernel_bases
       WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
    )
    .get(pin.version, pin.commit, pin.runtimeArtifactSha256);

  if (row === undefined) {
    throw new ContractError(
      `${operation}: DSH kernel ${pin.version} (${pin.commit}, ${pin.runtimeArtifactSha256}) is not registered in dsh_kernel_bases`,
    );
  }

  const upstreamTag = row['upstreamTag'];
  const iface = Number(row['pluginInterfaceVersion']);
  const sdkSha256 = expectDigest(row['sdkSha256'], `${operation}:dsh_kernel_bases.sdkSha256`);
  const byteSize = Number(row['byteSize']);
  const dbArtifactPath = row['artifactPath'];

  if (
    upstreamTag !== pin.upstreamTag ||
    iface !== pin.pluginInterfaceVersion ||
    sdkSha256 === pin.runtimeArtifactSha256 ||
    (pin.sdkSha256 !== undefined && sdkSha256 !== pin.sdkSha256) ||
    typeof dbArtifactPath !== 'string'
  ) {
    throw new ContractError(
      `${operation}: dsh_kernel_bases metadata mismatch for DSH kernel ${pin.version}`,
    );
  }

  readAndVerifyKernelFile(
    dbArtifactPath,
    pin.runtimeArtifactSha256,
    byteSize,
    sdkSha256,
    operation,
  );
  return { sdkSha256, byteSize, artifactPath: dbArtifactPath };
}

export function requireVerifiedDshKernelBaseForLock(
  db: DatabaseSync,
  lock: CompositionLock,
  workDir: string,
  operation: string,
): void {
  const pin = lock.dshKernel;
  if (pin === undefined) return;

  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
    throw new ContractError(
      `${operation}: lock.dshKernel.sdkSha256 cannot equal runtimeArtifactSha256 (${pin.runtimeArtifactSha256})`,
    );
  }
  if (SUPPORTED_DSH_KERNELS.some((k) => k.sdkSha256 === pin.runtimeArtifactSha256)) {
    throw new ContractError(
      `${operation}: lock.dshKernel.runtimeArtifactSha256 ${pin.runtimeArtifactSha256} is an SDK digest, not a runtime kernel base`,
    );
  }

  const kernelArtifact = lock.artifacts.find((a) => a.role === 'dsh-kernel-base');
  if (kernelArtifact === undefined || kernelArtifact.digest !== pin.runtimeArtifactSha256) {
    throw new ContractError(
      `${operation}: lock.artifacts is missing dsh-kernel-base matching ${pin.runtimeArtifactSha256}`,
    );
  }

  const hex = kernelArtifact.digest.slice('sha256:'.length);
  const workDirArtifactPath = join(workDir, 'artifacts', hex);
  readAndVerifyKernelFile(
    workDirArtifactPath,
    pin.runtimeArtifactSha256,
    kernelArtifact.byteSize,
    pin.sdkSha256,
    operation,
  );

  const { sdkSha256 } = requireVerifiedRegisteredDshKernelBase(db, pin, operation);

  // If execution targets are registered in the catalog, verify the active
  // execution target's module bytes on disk (and any extended Z1 pin fields
  // if present on the lock) so tampering any execution module blocks activation
  // and keeps the previous release pointer intact.
  if (
    hasTable(db, 'kernel_target_pointers') &&
    hasTable(db, 'kernel_execution_targets') &&
    hasTable(db, 'kernel_execution_modules')
  ) {
    const requestedTargetHost =
      'targetHost' in pin && typeof pin['targetHost'] === 'string'
        ? pin['targetHost']
        : 'executionTarget' in pin && typeof pin['executionTarget'] === 'string'
          ? pin['executionTarget']
          : 'cloudflare-workers';
    const requestedExecSha =
      'executionArtifactSha256' in pin && typeof pin['executionArtifactSha256'] === 'string'
        ? pin['executionArtifactSha256']
        : 'executionSha256' in pin && typeof pin['executionSha256'] === 'string'
          ? pin['executionSha256']
          : undefined;
    const requestedGraphDigest =
      'moduleGraphDigest' in pin && typeof pin['moduleGraphDigest'] === 'string'
        ? pin['moduleGraphDigest']
        : undefined;

    if (requestedExecSha !== undefined) {
      assertNotSdkDigest(requestedExecSha, sdkSha256, `${operation}:lock.executionSha256`);
    }
    if (requestedGraphDigest !== undefined) {
      assertNotSdkDigest(requestedGraphDigest, sdkSha256, `${operation}:lock.moduleGraphDigest`);
    }

    const ptr = db
      .prepare(
        `SELECT active_target_id AS activeTargetId
         FROM kernel_target_pointers
         WHERE kernel_version = ? AND target_host = ?`,
      )
      .get(pin.version, requestedTargetHost);

    if (ptr !== undefined) {
      const activeTargetId = expectDigest(ptr['activeTargetId'], `${operation}:activeTargetId`);
      const verified = verifyTargetRowWithDb(db, activeTargetId, `${operation}:executionTarget`);
      if (
        requestedExecSha !== undefined &&
        verified.row.executionSha256 !== requestedExecSha
      ) {
        throw new ContractError(
          `${operation}: executionSha256 mismatch for ${pin.version} (${requestedTargetHost}): lock requires ${requestedExecSha}, active target has ${verified.row.executionSha256}`,
        );
      }
      if (
        requestedGraphDigest !== undefined &&
        verified.row.moduleGraphDigest !== requestedGraphDigest
      ) {
        throw new ContractError(
          `${operation}: moduleGraphDigest mismatch for ${pin.version} (${requestedTargetHost}): lock requires ${requestedGraphDigest}, active target has ${verified.row.moduleGraphDigest}`,
        );
      }
    } else if (requestedExecSha !== undefined || requestedGraphDigest !== undefined) {
      throw new ContractError(
        `${operation}: lock pins execution target ${pin.version}/${requestedTargetHost}, but no verified execution target is registered in catalog`,
      );
    }
  }
}
