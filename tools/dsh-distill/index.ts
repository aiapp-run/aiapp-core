/**
 * Deterministic DSH minimal kernel & upstream storage distiller.
 *
 * Design principles:
 * - Zero hardcoded machine-local or external repository paths. Upstream Git
 *   object stores (e.g., an operator-supplied --git-dir) are strictly optional
 *   local extraction inputs; once distilled into `vendor/dsh-kernel/<version>/`,
 *   any cold checkout can rebuild target artifacts and verify every file
 *   without touching external repositories.
 * - Deterministic outputs: no wall-clock timestamps and no machine-local paths
 *   in emitted artifacts or MANIFEST.json. Two independent runs into fresh
 *   directories produce byte-identical outputs.
 * - Strict separation of SDK digest (`sdkSha256`) from execution artifact
 *   digests (`sha256`).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { parseSafeJson } from '../../src/contracts/safe-json.js';

export type Digest = `sha256:${string}`;

export interface UpstreamFileSpec {
  upstreamPath: string;
  outputPath: string;
  gitBlob: string;
  sha256: Digest;
  byteSize: number;
}

export interface UpstreamLicenseSpec extends UpstreamFileSpec {
  name: string;
  appliesTo: string[];
}

export interface TargetTransformSpec {
  targetHost: string;
  moduleName: string;
  outputPath: string;
  transformId: 'identity-v1' | 'workerd-import-meta-url-fallback-v1';
  params: Record<string, unknown>;
  expectedSha256: Digest;
  expectedByteSize: number;
}

export interface DistillReleaseSpec {
  version: string;
  upstreamTag: string;
  commit: string;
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
  storagePackage: {
    packageName: string;
    upstreamBaseDir: string;
    files: UpstreamFileSpec[];
  };
  licenses: UpstreamLicenseSpec[];
  targets: Record<string, TargetTransformSpec>;
}

export interface DistillSourcesFile {
  schemaVersion: 1;
  upstream: {
    name: string;
    repository: string;
    license: string;
    copyright: string;
  };
  releases: Record<string, DistillReleaseSpec>;
}

export interface ManifestArtifactEntry {
  kind: 'kernel-base' | 'execution-target' | 'storage-source' | 'upstream-license';
  outputPath: string;
  sha256: Digest;
  byteSize: number;
  upstream: {
    tag: string;
    commit: string;
    paths: string[];
    gitBlob?: string;
  };
  generationParams: Record<string, unknown>;
  licenseFiles: string[];
  targetHost?: string;
  moduleName?: string;
  transformId?: string;
  derivedFrom?: {
    outputPath: string;
    sha256: Digest;
  };
}

export interface DistillManifest {
  schemaVersion: 1;
  determinismScheme: 'dsh-distill-manifest/v1';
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
  /** Recorded strictly for rejection/provenance; never used as an execution digest. */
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
  targets: Record<
    string,
    {
      targetHost: string;
      moduleName: string;
      outputPath: string;
      transformId: string;
      params: Record<string, unknown>;
      derivedFromBaseSha256: Digest;
      executionSha256: Digest;
      byteSize: number;
    }
  >;
  storagePackage: {
    packageName: string;
    upstreamTag: string;
    commit: string;
    extractedVerbatim: true;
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
  /** Complete 1-to-1 mapping of every fixed artifact <-> source <-> generation params. */
  artifacts: ManifestArtifactEntry[];
}

export interface DistillOptions {
  version: string;
  outDir?: string;
  /** Optional local read-only Git object store for upstream extraction. */
  gitDir?: string;
  /** Optional directory containing vendored cold-consumer inputs (defaults to vendor/dsh-kernel/<version>). */
  vendorInputDir?: string;
  sourcesPath?: string;
}

export interface DistillResult {
  version: string;
  outDir: string;
  mode: 'git-extract' | 'cold-rebuild';
  manifestPath: string;
  manifestSha256: Digest;
  filesWritten: Array<{ relativePath: string; sha256: Digest; byteSize: number }>;
}

export interface VerifyResult {
  ok: true;
  version: string;
  dir: string;
  manifestSha256: Digest;
  verifiedFileCount: number;
  targetsVerified: string[];
  storageFilesVerified: number;
  licensesVerified: number;
}

export interface DualBuildComparison {
  ok: true;
  version: string;
  mode: 'git-extract' | 'cold-rebuild';
  fileCount: number;
  manifestSha256: Digest;
  files: Array<{ relativePath: string; sha256: Digest; byteSize: number; byteIdentical: true }>;
}

export interface UpstreamProbeResult {
  tag: string;
  commit: string;
  storageDirPresent: boolean;
  storagePackageVersion: string | null;
  storageFiles: Array<{
    upstreamPath: string;
    present: boolean;
    gitBlob: string | null;
    sha256: Digest | null;
    byteSize: number | null;
  }>;
  vendorCoreDirsPresent: Record<string, boolean>;
  licensePresent: boolean;
  licenseSha256: Digest | null;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(THIS_DIR, '..', '..');
export const DEFAULT_SOURCES_PATH = join(THIS_DIR, 'sources.json');
export const DEFAULT_VENDOR_ROOT = join(REPO_ROOT, 'vendor', 'dsh-kernel');

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const FORBIDDEN_PATH_MARKERS = ['/home/', '/Users/', 'laimon-comfy', 'dsh-release-probe.git'];

export function digestBytes(data: Uint8Array | string): Digest {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export function gitBlobOid(data: Uint8Array): string {
  return createHash('sha1')
    .update(`blob ${data.byteLength}\0`)
    .update(data)
    .digest('hex');
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeysDeep(v);
    }
    return out;
  }
  return value;
}

export function deterministicPrettyJson(value: unknown): string {
  return `${JSON.stringify(sortKeysDeep(value), null, 2)}\n`;
}

export function loadDistillSources(sourcesPath = DEFAULT_SOURCES_PATH): DistillSourcesFile {
  const raw = readFileSync(sourcesPath, 'utf8');
  for (const marker of FORBIDDEN_PATH_MARKERS) {
    if (raw.includes(marker)) {
      throw new Error(`sources.json contains forbidden machine-local path marker "${marker}"`);
    }
  }
  const parsed = JSON.parse(raw) as DistillSourcesFile;
  if (parsed.schemaVersion !== 1 || !parsed.releases || typeof parsed.releases !== 'object') {
    throw new Error(`Invalid sources.json schema at ${sourcesPath}`);
  }
  return parsed;
}

export function getReleaseSpec(version: string, sourcesPath = DEFAULT_SOURCES_PATH): {
  sources: DistillSourcesFile;
  spec: DistillReleaseSpec;
} {
  const sources = loadDistillSources(sourcesPath);
  const spec = sources.releases[version];
  if (!spec) {
    throw new Error(
      `Unsupported DSH release "${version}" in ${sourcesPath} (declared: ${Object.keys(sources.releases).join(', ')})`,
    );
  }
  return { sources, spec };
}

function assertNotSdkDigest(sha: Digest, sdkSha256: Digest, label: string): void {
  if (!DIGEST_RE.test(sha)) {
    throw new Error(`${label}: invalid sha256 digest "${sha}"`);
  }
  if (sha === sdkSha256) {
    throw new Error(`${label}: execution/distilled artifact digest cannot equal sdkSha256 (${sdkSha256})`);
  }
}

export function applyTargetTransform(baseBytes: Buffer, target: TargetTransformSpec, sdkSha256: Digest): Buffer {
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
      throw new Error(`Invalid transform params for target "${target.targetHost}" (${target.transformId})`);
    }
    const text = baseBytes.toString('utf8');
    const parts = text.split(match);
    const actualCount = parts.length - 1;
    if (actualCount !== expectedMatchCount) {
      throw new Error(
        `Target "${target.targetHost}" transform "${target.transformId}" expected ${expectedMatchCount} occurrence(s) of ${JSON.stringify(match)}, found ${actualCount}`,
      );
    }
    out = Buffer.from(parts.join(replacement), 'utf8');
  } else {
    throw new Error(`Unsupported transformId "${String(target.transformId)}" for target "${target.targetHost}"`);
  }

  const actualSha = digestBytes(out);
  assertNotSdkDigest(actualSha, sdkSha256, `target:${target.targetHost}`);
  if (out.byteLength !== target.expectedByteSize) {
    throw new Error(
      `Target "${target.targetHost}" byteSize mismatch: expected ${target.expectedByteSize}, produced ${out.byteLength}`,
    );
  }
  if (actualSha !== target.expectedSha256) {
    throw new Error(
      `Target "${target.targetHost}" sha256 mismatch: expected ${target.expectedSha256}, produced ${actualSha}`,
    );
  }
  return out;
}

function readGitObject(gitDir: string, commit: string, upstreamPath: string): Buffer {
  return execFileSync('git', ['--git-dir', gitDir, 'show', `${commit}:${upstreamPath}`], {
    maxBuffer: 16 * 1024 * 1024,
  });
}

function verifyGitTagAndCommit(gitDir: string, tag: string, expectedCommit: string): void {
  if (!existsSync(gitDir)) {
    throw new Error(`Upstream gitDir does not exist: ${gitDir}`);
  }
  const resolved = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', `${tag}^{commit}`], {
    encoding: 'utf8',
  }).trim();
  if (resolved !== expectedCommit) {
    throw new Error(
      `Upstream tag "${tag}" in ${gitDir} resolves to ${resolved}, expected pinned commit ${expectedCommit}`,
    );
  }
}

function readVerifiedFile(
  filePath: string,
  expectedSha: Digest,
  expectedByteSize: number,
  expectedGitBlob: string | undefined,
  sdkSha256: Digest,
  label: string,
): Buffer {
  if (!existsSync(filePath)) {
    throw new Error(`${label}: missing file at ${filePath}`);
  }
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`${label}: not a regular file at ${filePath}`);
  }
  const buf = readFileSync(filePath);
  const actualSha = digestBytes(buf);
  assertNotSdkDigest(actualSha, sdkSha256, label);
  if (buf.byteLength !== expectedByteSize) {
    throw new Error(`${label}: byteSize mismatch at ${filePath}: expected ${expectedByteSize}, got ${buf.byteLength}`);
  }
  if (actualSha !== expectedSha) {
    throw new Error(`${label}: sha256 mismatch at ${filePath}: expected ${expectedSha}, got ${actualSha}`);
  }
  if (expectedGitBlob !== undefined) {
    const actualBlob = gitBlobOid(buf);
    if (actualBlob !== expectedGitBlob) {
      throw new Error(`${label}: git blob OID mismatch at ${filePath}: expected ${expectedGitBlob}, got ${actualBlob}`);
    }
  }
  return buf;
}

function verifyBytesAgainstSpec(
  buf: Buffer,
  spec: UpstreamFileSpec,
  sdkSha256: Digest,
  label: string,
): void {
  const actualSha = digestBytes(buf);
  assertNotSdkDigest(actualSha, sdkSha256, label);
  if (buf.byteLength !== spec.byteSize) {
    throw new Error(`${label}: byteSize mismatch: expected ${spec.byteSize}, got ${buf.byteLength}`);
  }
  if (actualSha !== spec.sha256) {
    throw new Error(`${label}: sha256 mismatch: expected ${spec.sha256}, got ${actualSha}`);
  }
  const actualBlob = gitBlobOid(buf);
  if (actualBlob !== spec.gitBlob) {
    throw new Error(`${label}: git blob OID mismatch: expected ${spec.gitBlob}, got ${actualBlob}`);
  }
}

function buildManifest(sources: DistillSourcesFile, spec: DistillReleaseSpec): DistillManifest {
  const allLicenseOutputs = spec.licenses.map((l) => l.outputPath).sort();
  const artifacts: ManifestArtifactEntry[] = [];

  artifacts.push({
    kind: 'kernel-base',
    outputPath: spec.kernelBase.outputPath,
    sha256: spec.kernelBase.sha256,
    byteSize: spec.kernelBase.byteSize,
    upstream: {
      tag: spec.upstreamTag,
      commit: spec.commit,
      paths: [...spec.kernelBase.includedUpstreamPaths],
    },
    generationParams: spec.kernelBase.generationParams,
    licenseFiles: allLicenseOutputs,
  });

  const targetsSummary: DistillManifest['targets'] = {};
  for (const targetKey of Object.keys(spec.targets).sort()) {
    const t = spec.targets[targetKey]!;
    targetsSummary[targetKey] = {
      targetHost: t.targetHost,
      moduleName: t.moduleName,
      outputPath: t.outputPath,
      transformId: t.transformId,
      params: t.params,
      derivedFromBaseSha256: spec.kernelBase.sha256,
      executionSha256: t.expectedSha256,
      byteSize: t.expectedByteSize,
    };
    artifacts.push({
      kind: 'execution-target',
      outputPath: t.outputPath,
      sha256: t.expectedSha256,
      byteSize: t.expectedByteSize,
      targetHost: t.targetHost,
      moduleName: t.moduleName,
      transformId: t.transformId,
      derivedFrom: {
        outputPath: spec.kernelBase.outputPath,
        sha256: spec.kernelBase.sha256,
      },
      upstream: {
        tag: spec.upstreamTag,
        commit: spec.commit,
        paths: [...spec.kernelBase.includedUpstreamPaths],
      },
      generationParams: {
        transformId: t.transformId,
        params: t.params,
      },
      licenseFiles: allLicenseOutputs,
    });
  }

  for (const f of [...spec.storagePackage.files].sort((a, b) => a.outputPath.localeCompare(b.outputPath))) {
    artifacts.push({
      kind: 'storage-source',
      outputPath: f.outputPath,
      sha256: f.sha256,
      byteSize: f.byteSize,
      upstream: {
        tag: spec.upstreamTag,
        commit: spec.commit,
        paths: [f.upstreamPath],
        gitBlob: f.gitBlob,
      },
      generationParams: {
        extractedVerbatim: true,
        packageName: spec.storagePackage.packageName,
      },
      licenseFiles: allLicenseOutputs,
    });
  }

  for (const lic of [...spec.licenses].sort((a, b) => a.outputPath.localeCompare(b.outputPath))) {
    artifacts.push({
      kind: 'upstream-license',
      outputPath: lic.outputPath,
      sha256: lic.sha256,
      byteSize: lic.byteSize,
      upstream: {
        tag: spec.upstreamTag,
        commit: spec.commit,
        paths: [lic.upstreamPath],
        gitBlob: lic.gitBlob,
      },
      generationParams: {
        extractedVerbatim: true,
        licenseName: lic.name,
      },
      licenseFiles: [lic.outputPath],
    });
  }

  artifacts.sort((a, b) => a.outputPath.localeCompare(b.outputPath));

  return {
    schemaVersion: 1,
    determinismScheme: 'dsh-distill-manifest/v1',
    upstream: {
      name: sources.upstream.name,
      repository: sources.upstream.repository,
      license: sources.upstream.license,
      copyright: sources.upstream.copyright,
      tag: spec.upstreamTag,
      commit: spec.commit,
    },
    version: spec.version,
    pluginInterfaceVersion: spec.pluginInterfaceVersion,
    sdkSha256: spec.sdkSha256,
    kernelBase: { ...spec.kernelBase },
    targets: targetsSummary,
    storagePackage: {
      packageName: spec.storagePackage.packageName,
      upstreamTag: spec.upstreamTag,
      commit: spec.commit,
      extractedVerbatim: true,
      files: [...spec.storagePackage.files].sort((a, b) => a.outputPath.localeCompare(b.outputPath)),
    },
    licenses: [...spec.licenses].sort((a, b) => a.outputPath.localeCompare(b.outputPath)),
    artifacts,
  };
}

/**
 * Deterministically distill (from an explicit read-only upstream --git-dir)
 * OR cold-rebuild (from in-repo vendored inputs) a pinned DSH release into
 * `outDir` (default: `vendor/dsh-kernel/<version>`).
 */
export function distillRelease(opts: DistillOptions): DistillResult {
  const { sources, spec } = getReleaseSpec(opts.version, opts.sourcesPath);
  const vendorInputDir = resolve(opts.vendorInputDir ?? join(DEFAULT_VENDOR_ROOT, spec.version));
  const outDir = resolve(opts.outDir ?? join(DEFAULT_VENDOR_ROOT, spec.version));
  const mode: 'git-extract' | 'cold-rebuild' = opts.gitDir ? 'git-extract' : 'cold-rebuild';

  // Phase 1: Prepare and verify all output buffers in memory before writing anything.
  const plannedWrites = new Map<string, Buffer>();

  // 1a. Kernel base artifact (read and verified against pinned sha256 & byteSize; never SDK digest).
  const basePath = join(vendorInputDir, spec.kernelBase.outputPath);
  const baseBytes = readVerifiedFile(
    basePath,
    spec.kernelBase.sha256,
    spec.kernelBase.byteSize,
    undefined,
    spec.sdkSha256,
    `kernelBase(${spec.version})`,
  );
  plannedWrites.set(spec.kernelBase.outputPath, baseBytes);

  // 1b. Upstream storage source files + upstream license files.
  if (opts.gitDir) {
    verifyGitTagAndCommit(opts.gitDir, spec.upstreamTag, spec.commit);
    // Confirm upstream kernel core directories exist in the pinned commit.
    for (const coreDir of spec.kernelBase.includedUpstreamPaths) {
      const listing = execFileSync(
        'git',
        ['--git-dir', opts.gitDir, 'ls-tree', '--name-only', spec.commit, '--', coreDir],
        { encoding: 'utf8' },
      ).trim();
      if (!listing) {
        throw new Error(`Upstream commit ${spec.commit} is missing required kernel core path ${coreDir}`);
      }
    }
    for (const fileSpec of spec.storagePackage.files) {
      const buf = readGitObject(opts.gitDir, spec.commit, fileSpec.upstreamPath);
      verifyBytesAgainstSpec(buf, fileSpec, spec.sdkSha256, `storage:${fileSpec.upstreamPath}`);
      plannedWrites.set(fileSpec.outputPath, buf);
    }
    for (const licSpec of spec.licenses) {
      const buf = readGitObject(opts.gitDir, spec.commit, licSpec.upstreamPath);
      verifyBytesAgainstSpec(buf, licSpec, spec.sdkSha256, `license:${licSpec.upstreamPath}`);
      plannedWrites.set(licSpec.outputPath, buf);
    }
  } else {
    for (const fileSpec of spec.storagePackage.files) {
      const buf = readVerifiedFile(
        join(vendorInputDir, fileSpec.outputPath),
        fileSpec.sha256,
        fileSpec.byteSize,
        fileSpec.gitBlob,
        spec.sdkSha256,
        `storage:${fileSpec.outputPath}`,
      );
      plannedWrites.set(fileSpec.outputPath, buf);
    }
    for (const licSpec of spec.licenses) {
      const buf = readVerifiedFile(
        join(vendorInputDir, licSpec.outputPath),
        licSpec.sha256,
        licSpec.byteSize,
        licSpec.gitBlob,
        spec.sdkSha256,
        `license:${licSpec.outputPath}`,
      );
      plannedWrites.set(licSpec.outputPath, buf);
    }
  }

  // 1c. Deterministic target execution artifacts derived from verified base.mjs.
  for (const targetKey of Object.keys(spec.targets).sort()) {
    const targetSpec = spec.targets[targetKey]!;
    const targetBuf = applyTargetTransform(baseBytes, targetSpec, spec.sdkSha256);
    plannedWrites.set(targetSpec.outputPath, targetBuf);
  }

  // 1d. Deterministic MANIFEST.json (no timestamps, no local paths).
  const manifest = buildManifest(sources, spec);
  const manifestText = deterministicPrettyJson(manifest);
  for (const marker of FORBIDDEN_PATH_MARKERS) {
    if (manifestText.includes(marker)) {
      throw new Error(`Refusing to emit MANIFEST.json containing local path marker "${marker}"`);
    }
  }
  const manifestBuf = Buffer.from(manifestText, 'utf8');
  plannedWrites.set('MANIFEST.json', manifestBuf);

  // Phase 2: Write all verified buffers deterministically in sorted path order.
  mkdirSync(outDir, { recursive: true });
  const filesWritten: Array<{ relativePath: string; sha256: Digest; byteSize: number }> = [];
  for (const relPath of [...plannedWrites.keys()].sort()) {
    const buf = plannedWrites.get(relPath)!;
    const absPath = join(outDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, buf);
    filesWritten.push({
      relativePath: relPath,
      sha256: digestBytes(buf),
      byteSize: buf.byteLength,
    });
  }

  return {
    version: spec.version,
    outDir,
    mode,
    manifestPath: join(outDir, 'MANIFEST.json'),
    manifestSha256: digestBytes(manifestBuf),
    filesWritten,
  };
}

/**
 * Cold-consumer read-only verification of a distilled vendor directory against
 * MANIFEST.json and in-repo sources.json. Requires zero external Git access.
 */
export function verifyDistilledDirectory(opts: {
  version: string;
  dir?: string;
  sourcesPath?: string;
}): VerifyResult {
  const { sources, spec } = getReleaseSpec(opts.version, opts.sourcesPath);
  const dir = resolve(opts.dir ?? join(DEFAULT_VENDOR_ROOT, spec.version));
  const manifestPath = join(dir, 'MANIFEST.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`verifyDistilledDirectory: missing MANIFEST.json at ${manifestPath}`);
  }
  const manifestRaw = readFileSync(manifestPath, 'utf8');
  for (const marker of FORBIDDEN_PATH_MARKERS) {
    if (manifestRaw.includes(marker)) {
      throw new Error(
        `verifyDistilledDirectory: MANIFEST.json at ${manifestPath} leaks forbidden local path marker "${marker}"`,
      );
    }
  }
  const parsed = JSON.parse(manifestRaw) as DistillManifest;
  const expectedManifest = buildManifest(sources, spec);
  const expectedManifestText = deterministicPrettyJson(expectedManifest);
  if (manifestRaw !== expectedManifestText) {
    throw new Error(
      `verifyDistilledDirectory: MANIFEST.json at ${manifestPath} does not match deterministic manifest derived from sources.json`,
    );
  }

  // Verify base.mjs first, then re-derive and byte-compare every execution target.
  const baseBytes = readVerifiedFile(
    join(dir, spec.kernelBase.outputPath),
    spec.kernelBase.sha256,
    spec.kernelBase.byteSize,
    undefined,
    spec.sdkSha256,
    'kernel-base',
  );

  const targetsVerified: string[] = [];
  for (const targetKey of Object.keys(spec.targets).sort()) {
    const targetSpec = spec.targets[targetKey]!;
    const diskBuf = readVerifiedFile(
      join(dir, targetSpec.outputPath),
      targetSpec.expectedSha256,
      targetSpec.expectedByteSize,
      undefined,
      spec.sdkSha256,
      `execution-target:${targetSpec.targetHost}`,
    );
    const rebuiltBuf = applyTargetTransform(baseBytes, targetSpec, spec.sdkSha256);
    if (!diskBuf.equals(rebuiltBuf)) {
      throw new Error(
        `verifyDistilledDirectory: target "${targetSpec.targetHost}" bytes on disk differ from deterministic rebuild`,
      );
    }
    targetsVerified.push(targetSpec.targetHost);
  }

  for (const fileSpec of spec.storagePackage.files) {
    readVerifiedFile(
      join(dir, fileSpec.outputPath),
      fileSpec.sha256,
      fileSpec.byteSize,
      fileSpec.gitBlob,
      spec.sdkSha256,
      `storage-source:${fileSpec.outputPath}`,
    );
  }

  for (const licSpec of spec.licenses) {
    readVerifiedFile(
      join(dir, licSpec.outputPath),
      licSpec.sha256,
      licSpec.byteSize,
      licSpec.gitBlob,
      spec.sdkSha256,
      `upstream-license:${licSpec.outputPath}`,
    );
  }

  return {
    ok: true,
    version: spec.version,
    dir,
    manifestSha256: digestBytes(Buffer.from(manifestRaw, 'utf8')),
    verifiedFileCount: parsed.artifacts.length,
    targetsVerified,
    storageFilesVerified: spec.storagePackage.files.length,
    licensesVerified: spec.licenses.length,
  };
}

function collectFilesRecursive(rootDir: string, currentDir = rootDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const abs = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(rootDir, abs));
    } else if (entry.isFile()) {
      out.push(relative(rootDir, abs).split('\\').join('/'));
    }
  }
  return out.sort();
}

/**
 * Dual-build reproducibility check: run two completely independent distill
 * builds into separate fresh temporary directories and assert every emitted
 * file is byte-for-byte identical.
 */
export function dualBuildVerify(opts: {
  version: string;
  gitDir?: string;
  vendorInputDir?: string;
  sourcesPath?: string;
}): DualBuildComparison {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-distill-dual-'));
  try {
    const dirA = join(scratchRoot, 'build-a');
    const dirB = join(scratchRoot, 'build-b');
    const resA = distillRelease({
      version: opts.version,
      outDir: dirA,
      gitDir: opts.gitDir,
      vendorInputDir: opts.vendorInputDir,
      sourcesPath: opts.sourcesPath,
    });
    const resB = distillRelease({
      version: opts.version,
      outDir: dirB,
      gitDir: opts.gitDir,
      vendorInputDir: opts.vendorInputDir,
      sourcesPath: opts.sourcesPath,
    });

    verifyDistilledDirectory({ version: opts.version, dir: dirA, sourcesPath: opts.sourcesPath });
    verifyDistilledDirectory({ version: opts.version, dir: dirB, sourcesPath: opts.sourcesPath });

    const filesA = collectFilesRecursive(dirA);
    const filesB = collectFilesRecursive(dirB);
    if (filesA.length !== filesB.length || filesA.some((f, i) => f !== filesB[i])) {
      throw new Error(
        `Dual-build file set mismatch: build-a=[${filesA.join(', ')}] vs build-b=[${filesB.join(', ')}]`,
      );
    }

    const files: DualBuildComparison['files'] = [];
    for (const rel of filesA) {
      const bufA = readFileSync(join(dirA, rel));
      const bufB = readFileSync(join(dirB, rel));
      if (!bufA.equals(bufB)) {
        throw new Error(`Dual-build byte mismatch on ${rel}: shaA=${digestBytes(bufA)} vs shaB=${digestBytes(bufB)}`);
      }
      files.push({
        relativePath: rel,
        sha256: digestBytes(bufA),
        byteSize: bufA.byteLength,
        byteIdentical: true,
      });
    }

    if (resA.manifestSha256 !== resB.manifestSha256) {
      throw new Error(`Dual-build MANIFEST.json sha256 mismatch: ${resA.manifestSha256} vs ${resB.manifestSha256}`);
    }

    return {
      ok: true,
      version: opts.version,
      mode: resA.mode,
      fileCount: files.length,
      manifestSha256: resA.manifestSha256,
      files,
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

/**
 * Read-only upstream tag readiness probe (e.g. for dsh-v0.2.2-rc.5).
 * Writes nothing to disk and registers nothing in the control plane.
 */
export function probeUpstreamTag(opts: { gitDir: string; tag: string }): UpstreamProbeResult {
  const { gitDir, tag } = opts;
  if (!existsSync(gitDir)) {
    throw new Error(`probeUpstreamTag: gitDir does not exist at ${gitDir}`);
  }
  const commit = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', `${tag}^{commit}`], {
    encoding: 'utf8',
  }).trim();

  const tryReadBlob = (upstreamPath: string): { buf: Buffer; blob: string } | null => {
    try {
      const blob = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', `${commit}:${upstreamPath}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const buf = readGitObject(gitDir, commit, upstreamPath);
      return { buf, blob };
    } catch {
      return null;
    }
  };

  const storagePaths = [
    'packages/storage/storage/src/backend.ts',
    'packages/storage/storage/src/error.ts',
    'packages/storage/storage/src/index.ts',
    'packages/storage/storage/src/registry.ts',
  ];
  const storageFiles = storagePaths.map((upstreamPath) => {
    const found = tryReadBlob(upstreamPath);
    if (!found) {
      return { upstreamPath, present: false, gitBlob: null, sha256: null, byteSize: null };
    }
    return {
      upstreamPath,
      present: true,
      gitBlob: found.blob,
      sha256: digestBytes(found.buf),
      byteSize: found.buf.byteLength,
    };
  });

  const pkgJson = tryReadBlob('packages/storage/storage/package.json');
  let storagePackageVersion: string | null = null;
  if (pkgJson) {
    try {
      const parsed = JSON.parse(pkgJson.buf.toString('utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string') storagePackageVersion = parsed.version;
    } catch {
      storagePackageVersion = null;
    }
  }

  const vendorCoreDirsPresent: Record<string, boolean> = {};
  for (const dirName of ['vendor/cosmokit', 'vendor/cordis', 'vendor/loader', 'vendor/group']) {
    try {
      const out = execFileSync('git', ['--git-dir', gitDir, 'ls-tree', '--name-only', commit, '--', `${dirName}/`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      vendorCoreDirsPresent[dirName] = out.length > 0;
    } catch {
      vendorCoreDirsPresent[dirName] = false;
    }
  }

  const license = tryReadBlob('LICENSE');

  return {
    tag,
    commit,
    storageDirPresent: storageFiles.every((f) => f.present),
    storagePackageVersion,
    storageFiles,
    vendorCoreDirsPresent,
    licensePresent: license !== null,
    licenseSha256: license ? digestBytes(license.buf) : null,
  };
}

export interface NpmDistillOptions {
  readonly version: string;
  readonly outDir?: string;
  /** Optional directory containing node_modules/@deepseek-ai/* (skips npm install when exact version matches). */
  readonly packageRootDir?: string;
  readonly updateSources?: boolean;
  readonly sourcesPath?: string;
}

export interface NpmDistillResult {
  readonly version: string;
  readonly upstreamTag: string;
  readonly commit: string;
  readonly sdkSha256: Digest;
  readonly runtimeArtifactSha256: Digest;
  readonly byteSize: number;
  readonly cfExecutionSha256: Digest;
  readonly cfByteSize: number;
  readonly outDir: string;
  readonly manifestSha256: Digest;
}

function buildAppBaseEntrySource(version: string, commit: string): string {
  return `import { Context, Service, symbols } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import Group from '@deepseek-ai/cordis-plugin-group';

async function installHostLoader(ctx, overrides = {}, bases, disabled = {}) {
  if (!ctx.get('loader')) await ctx.plugin(Loader, { baseUrl: 'file:///bundle/dsh-account/' });
  const loader = ctx.loader;
  loader.builtins.group ??= Group;
  const register = (entries) => {
    const ids = new Set();
    for (const { id, plugin, config } of entries) {
      if (ids.has(id)) throw new Error(\`Duplicate Host batch entry: \${id}\`);
      ids.add(id);
      loader.builtins[id] = plugin;
      bases?.set(
        id,
        config && typeof config === 'object' && !Array.isArray(config)
          ? structuredClone(Object.fromEntries(Object.entries(config)))
          : {},
      );
    }
  };
  const create = ({ id, config }) => {
    const options = { id, name: \`cordis:\${id}\`, config: overrides[id] ?? config, disabled: disabled[id] === true };
    return loader.create(options);
  };
  const batch = async (entries) => {
    register(entries);
    await Promise.all(entries.map(create));
    await loader.await();
    for (const { id } of entries) {
      if (disabled[id] === true) continue;
      const entry = loader.resolve(id);
      await entry.fiber?.await();
      if (entry.fiber?.state !== 2) {
        throw new Error(\`DSH host plugin did not activate: \${id} (state \${entry.fiber?.state})\`);
      }
    }
  };
  const optional = async (entries, waitUntil) => {
    for (const { id } of entries) {
      if (loader.store[id]) throw new Error(\`Host optional entry already exists: \${id}\`);
    }
    register(entries);
    const created = await Promise.all(entries.map(async (entry) => {
      try { await create(entry); return true; } catch { return false; }
    }));
    const pending = new Map(entries.map((entry, index) => [entry.id, (async () => {
      try {
        if (!created[index]) return { id: entry.id, active: false };
        const fiber = loader.resolve(entry.id).fiber;
        await fiber?.await();
        return { id: entry.id, active: fiber?.state === 2 };
      } catch {
        return { id: entry.id, active: false };
      }
    })()]));
    const ready = Promise.all(pending.values());
    waitUntil(ready.then(() => {}));
    const readyFor = async (ids) => {
      const selected = [...new Set(ids)].map((id) => {
        const initial = pending.get(id);
        if (!initial) throw new Error(\`Unknown optional Host entry: \${id}\`);
        return { id, initial };
      });
      return Promise.all(selected.map(async ({ id, initial }) => {
        await initial;
        try {
          const fiber = loader.resolve(id).fiber;
          await fiber?.await();
          return { id, active: fiber?.state === 2 };
        } catch {
          return { id, active: false };
        }
      }));
    };
    return { ready, readyFor };
  };
  return Object.assign((id, plugin, config) => batch([{ id, plugin, config }]), { batch, optional });
}

function hostLoaderStatus(ctx) {
  return {
    implementation: 'official-cordis-loader',
    entries: [...ctx.loader.entries()].map((entry) => ({
      id: entry.id,
      active: entry.fiber?.state === 2,
    })),
  };
}

const appBaseContract = {
  protocol: 'dsh-app-base-probe/v1',
  routes: { identity: 'GET /identity', state: 'GET /state', lifecycle: 'POST /probe' },
  remoteContracts: [],
};

async function openTrustedAppBaseContext() {
  const ctx = new Context();
  try {
    const mount = await installHostLoader(ctx);
    return { ctx, mount };
  } catch (error) {
    try {
      await ctx.fiber.dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Trusted app-base Context startup failed');
    }
    throw error;
  }
}

function createAppBaseWorker(release, app = []) {
  return {
    async fetch(request) {
      const path2 = new URL(request.url).pathname;
      if (path2 === '/identity' && request.method === 'GET') {
        return Response.json({ ...release, profile: 'app-base', fixture: app.length > 0, contract: appBaseContract });
      }
      if (request.headers.get('x-app-base-source') !== release.source) {
        return Response.json({ error: 'app_base_source_mismatch' }, { status: 409 });
      }
      if (!(path2 === '/state' && request.method === 'GET') && !(path2 === '/probe' && request.method === 'POST')) {
        return new Response(null, { status: 404 });
      }
      if (path2 === '/probe' && !app.length) return new Response(null, { status: 404 });
      const ctx = new Context();
      try {
        const mount = await installHostLoader(ctx);
        const snapshot = () => ({
          ...hostLoaderStatus(ctx),
          provider: !!ctx.get('appBaseExample'),
          result: ctx.get('appBaseResult')?.value ?? null,
        });
        const empty = snapshot();
        if (path2 === '/state') return Response.json({ ...release, profile: 'app-base', empty });
        await mount.batch(app);
        const active = snapshot();
        await ctx.loader.update('example-capability', { disabled: true });
        await ctx.loader.await();
        const suspended = snapshot();
        await ctx.loader.update('example-capability', { disabled: false });
        await ctx.loader.await();
        const restored = snapshot();
        for (const { id } of [...app].reverse()) {
          const fiber = ctx.loader.resolve(id).fiber;
          ctx.loader.remove(id);
          await fiber?.dispose();
        }
        await ctx.loader.await();
        const removed = snapshot();
        return Response.json({ ...release, profile: 'app-base', empty, active, suspended, restored, removed });
      } finally {
        await ctx.fiber.dispose();
      }
    },
  };
}

const base_entry_default = createAppBaseWorker({ version: ${JSON.stringify(version)}, source: ${JSON.stringify(commit)} });
export {
  Context,
  Service,
  base_entry_default as default,
  hostLoaderStatus,
  openTrustedAppBaseContext,
  symbols,
};
`;
}

function stripMachinePathComments(source: string): string {
  return source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('//')) return true;
      return !(
        trimmed.includes('node_modules/') ||
        trimmed.includes('/tmp/') ||
        trimmed.includes('/home/') ||
        trimmed.includes('/Users/') ||
        trimmed.includes('.pnpm/')
      );
    })
    .join('\n');
}

/**
 * Deterministically distill a published npm version of `@deepseek-ai/dsh` +
 * `@deepseek-ai/dsh-storage` + `@deepseek-ai/cordis` into `vendor/dsh-kernel/<version>/`
 * without requiring a local private upstream Git clone.
 */
export function distillFromNpmPackages(opts: NpmDistillOptions): NpmDistillResult {
  const version = opts.version.trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`distillFromNpmPackages: invalid version "${version}"`);
  }
  const outDir = resolve(opts.outDir ?? join(DEFAULT_VENDOR_ROOT, version));
  const sourcesPath = resolve(opts.sourcesPath ?? DEFAULT_SOURCES_PATH);

  let tempStageDir: string | null = null;
  let resolveBaseDir: string;
  try {
    if (opts.packageRootDir !== undefined) {
      resolveBaseDir = resolve(opts.packageRootDir);
    } else {
      tempStageDir = mkdtempSync(join(tmpdir(), `dsh-npm-distill-${version}-`));
      const pkg = {
        name: 'dsh-npm-distill-stage',
        private: true,
        type: 'module',
        dependencies: {
          '@deepseek-ai/dsh': version,
          '@deepseek-ai/dsh-storage': version,
        },
      };
      writeFileSync(join(tempStageDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
      const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--silent'], {
        cwd: tempStageDir,
        encoding: 'utf8',
      });
      if (install.status !== 0) {
        throw new Error(`npm install failed for @deepseek-ai/dsh@${version}: ${install.stderr || install.stdout}`);
      }
      resolveBaseDir = tempStageDir;
    }

    const stageReq = createRequire(join(resolveBaseDir, 'package.json'));
    const dshPkgPath = stageReq.resolve('@deepseek-ai/dsh/package.json');
    const dshDir = dirname(dshPkgPath);
    const dshPkgBytes = readFileSync(dshPkgPath);
    const dshPkgParsed = parseSafeJson(dshPkgBytes.toString('utf8'));
    const resolvedDshVersion =
      typeof dshPkgParsed === 'object' && dshPkgParsed !== null && !Array.isArray(dshPkgParsed)
        ? Reflect.get(dshPkgParsed, 'version')
        : undefined;
    if (resolvedDshVersion !== version) {
      throw new Error(`Expected @deepseek-ai/dsh@${version}, resolved ${String(resolvedDshVersion)}`);
    }
    const storagePkgPath = stageReq.resolve('@deepseek-ai/dsh-storage/package.json');
    const storageDir = dirname(storagePkgPath);
    const dshReq = createRequire(dshPkgPath);
    const cordisDir = dirname(dshReq.resolve('@deepseek-ai/cordis/package.json'));

    const sdkSha256 = digestBytes(dshPkgBytes);
    const commit = createHash('sha256')
      .update(`dsh-npm-release:${version}:${sdkSha256}`)
      .digest('hex')
      .slice(0, 40);
    const upstreamTag = `dsh-v${version}`;

    const entrySource = buildAppBaseEntrySource(version, commit);
    const built = esbuild.buildSync({
      stdin: {
        contents: entrySource,
        resolveDir: dshDir,
        sourcefile: 'app-base.entry.mjs',
        loader: 'js',
      },
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2024',
      conditions: ['workerd', 'worker'],
      external: ['node:*', 'cloudflare:*'],
      legalComments: 'none',
      banner: {
        js: "import {createRequire as nodeRequire} from 'node:module';const require=nodeRequire('/bundle/app-base.mjs');",
      },
      write: false,
    });
    const rawCode = built.outputFiles?.[0]?.text;
    if (typeof rawCode !== 'string' || rawCode.length === 0) {
      throw new Error(`esbuild emitted empty base.mjs for ${version}`);
    }
    const baseText = `${stripMachinePathComments(rawCode).trimEnd()}\n`;
    for (const marker of FORBIDDEN_PATH_MARKERS) {
      if (baseText.includes(marker)) {
        throw new Error(`Distilled base.mjs for ${version} contains forbidden local path marker "${marker}"`);
      }
    }
    if (baseText.includes('/tmp/')) {
      throw new Error(`Distilled base.mjs for ${version} contains temporary path marker "/tmp/"`);
    }
    const baseBytes = Buffer.from(baseText, 'utf8');
    const baseSha256 = digestBytes(baseBytes);
    assertNotSdkDigest(baseSha256, sdkSha256, `npm-distill(${version}):base.mjs`);

    const matchStr = 'createRequire(import.meta.url)';
    const replacementStr = 'createRequire(import.meta.url || "file:///dsh-kernel-base.js")';
    const matchCount = baseText.split(matchStr).length - 1;
    const cfTargetSpec: TargetTransformSpec =
      matchCount >= 1
        ? {
            targetHost: 'cloudflare-workers',
            moduleName: 'dsh-kernel-base.js',
            outputPath: 'targets/cloudflare-workers/dsh-kernel-base.js',
            transformId: 'workerd-import-meta-url-fallback-v1',
            params: {
              match: matchStr,
              replacement: replacementStr,
              expectedMatchCount: matchCount,
            },
            expectedSha256: digestBytes(Buffer.from(baseText.split(matchStr).join(replacementStr), 'utf8')),
            expectedByteSize: Buffer.byteLength(baseText.split(matchStr).join(replacementStr), 'utf8'),
          }
        : {
            targetHost: 'cloudflare-workers',
            moduleName: 'dsh-kernel-base.js',
            outputPath: 'targets/cloudflare-workers/dsh-kernel-base.js',
            transformId: 'identity-v1',
            params: {},
            expectedSha256: baseSha256,
            expectedByteSize: baseBytes.byteLength,
          };
    const cfTargetBytes = applyTargetTransform(baseBytes, cfTargetSpec, sdkSha256);

    const tauriTargetSpec: TargetTransformSpec = {
      targetHost: 'tauri-desktop',
      moduleName: 'dsh-kernel-base.js',
      outputPath: 'targets/tauri-desktop/dsh-kernel-base.js',
      transformId: 'identity-v1',
      params: {},
      expectedSha256: baseSha256,
      expectedByteSize: baseBytes.byteLength,
    };
    const tauriTargetBytes = applyTargetTransform(baseBytes, tauriTargetSpec, sdkSha256);

    const storageFileNames = ['backend.ts', 'error.ts', 'index.ts', 'registry.ts'];
    const storageFiles: UpstreamFileSpec[] = [];
    const plannedWrites = new Map<string, Buffer>([
      ['base.mjs', baseBytes],
      [cfTargetSpec.outputPath, cfTargetBytes],
      [tauriTargetSpec.outputPath, tauriTargetBytes],
    ]);

    for (const fileName of storageFileNames) {
      const absPath = join(storageDir, 'src', fileName);
      const buf = readFileSync(absPath);
      const outputPath = `storage/src/${fileName}`;
      plannedWrites.set(outputPath, buf);
      storageFiles.push({
        upstreamPath: `packages/storage/storage/src/${fileName}`,
        outputPath,
        gitBlob: gitBlobOid(buf),
        sha256: digestBytes(buf),
        byteSize: buf.byteLength,
      });
    }

    const cordisLicBytes = readFileSync(join(cordisDir, 'LICENSE'));
    const dshLicBytes = readFileSync(join(dshDir, 'LICENSE'));
    const thirdPartyPath = join(dshDir, 'THIRD_PARTY_NOTICES.md');
    const thirdPartyBytes = existsSync(thirdPartyPath)
      ? readFileSync(thirdPartyPath)
      : Buffer.from(
          `# Third-Party Notices (DeepSeek Harness ${version})\n\n` +
            `## @deepseek-ai/dsh\n\n${dshLicBytes.toString('utf8').trim()}\n\n` +
            `## @deepseek-ai/cordis\n\n${cordisLicBytes.toString('utf8').trim()}\n`,
          'utf8',
        );

    const licenses: UpstreamLicenseSpec[] = [
      {
        name: 'Cordis / Cosmokit / Loader / Group (MIT, Shigma)',
        upstreamPath: 'vendor/cordis/LICENSE',
        outputPath: 'licenses/UPSTREAM-CORDIS-LICENSE',
        gitBlob: gitBlobOid(cordisLicBytes),
        sha256: digestBytes(cordisLicBytes),
        byteSize: cordisLicBytes.byteLength,
        appliesTo: ['base.mjs', 'targets/*'],
      },
      {
        name: 'DeepSeek Harness (MIT)',
        upstreamPath: 'LICENSE',
        outputPath: 'licenses/UPSTREAM-DSH-LICENSE',
        gitBlob: gitBlobOid(dshLicBytes),
        sha256: digestBytes(dshLicBytes),
        byteSize: dshLicBytes.byteLength,
        appliesTo: ['base.mjs', 'storage/src/*', 'targets/*'],
      },
      {
        name: 'DeepSeek Harness Third-Party Notices',
        upstreamPath: 'THIRD_PARTY_NOTICES.md',
        outputPath: 'licenses/UPSTREAM-THIRD_PARTY_NOTICES.md',
        gitBlob: gitBlobOid(thirdPartyBytes),
        sha256: digestBytes(thirdPartyBytes),
        byteSize: thirdPartyBytes.byteLength,
        appliesTo: ['base.mjs', 'storage/src/*', 'targets/*'],
      },
    ];
    plannedWrites.set('licenses/UPSTREAM-CORDIS-LICENSE', cordisLicBytes);
    plannedWrites.set('licenses/UPSTREAM-DSH-LICENSE', dshLicBytes);
    plannedWrites.set('licenses/UPSTREAM-THIRD_PARTY_NOTICES.md', thirdPartyBytes);

    const releaseSpec: DistillReleaseSpec = {
      version,
      upstreamTag,
      commit,
      pluginInterfaceVersion: 1,
      sdkSha256,
      kernelBase: {
        outputPath: 'base.mjs',
        sha256: baseSha256,
        byteSize: baseBytes.byteLength,
        exports: ['Context', 'Service', 'default', 'hostLoaderStatus', 'openTrustedAppBaseContext', 'symbols'],
        includedUpstreamPaths: ['vendor/cosmokit/', 'vendor/cordis/', 'vendor/loader/', 'vendor/group/'],
        excludedCategories: [
          'packages/dsh/',
          'packages/dsh-plugins/',
          'packages/frontend/',
          'packages/api/',
          'packages/landing/',
          'packages/chat/',
          'packages/billing-portal/',
          'platform-metering',
          'client-runtime',
        ],
        generationParams: {
          conditions: ['workerd', 'worker'],
          external: ['node:*', 'cloudflare:*'],
          format: 'esm',
          platform: 'neutral',
          sourceMode: 'npm-deterministic',
          target: 'es2024',
          trustedContext: true,
        },
      },
      storagePackage: {
        packageName: '@deepseek-ai/dsh-storage',
        upstreamBaseDir: 'packages/storage/storage',
        files: storageFiles,
      },
      licenses,
      targets: {
        'cloudflare-workers': cfTargetSpec,
        'tauri-desktop': tauriTargetSpec,
      },
    };

    const sources = loadDistillSources(sourcesPath);
    const updatedSources: DistillSourcesFile = {
      ...sources,
      releases: {
        ...sources.releases,
        [version]: releaseSpec,
      },
    };

    const manifest = buildManifest(updatedSources, releaseSpec);
    const manifestText = deterministicPrettyJson(manifest);
    for (const marker of FORBIDDEN_PATH_MARKERS) {
      if (manifestText.includes(marker)) {
        throw new Error(`Refusing to emit MANIFEST.json containing local path marker "${marker}"`);
      }
    }
    const manifestBuf = Buffer.from(manifestText, 'utf8');
    plannedWrites.set('MANIFEST.json', manifestBuf);

    mkdirSync(outDir, { recursive: true });
    for (const relPath of [...plannedWrites.keys()].sort()) {
      const buf = plannedWrites.get(relPath)!;
      const absPath = join(outDir, relPath);
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, buf);
    }

    if (opts.updateSources) {
      writeFileSync(sourcesPath, deterministicPrettyJson(updatedSources), 'utf8');
    }

    return {
      version,
      upstreamTag,
      commit,
      sdkSha256,
      runtimeArtifactSha256: baseSha256,
      byteSize: baseBytes.byteLength,
      cfExecutionSha256: cfTargetSpec.expectedSha256,
      cfByteSize: cfTargetSpec.expectedByteSize,
      outDir,
      manifestSha256: digestBytes(manifestBuf),
    };
  } finally {
    if (tempStageDir !== null) {
      rmSync(tempStageDir, { recursive: true, force: true });
    }
  }
}
