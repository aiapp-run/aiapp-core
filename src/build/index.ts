// Build layer: compose an app declaration plus local plugins into a
// content-addressed release — artifacts/<hex> files and a lock.json — inside a
// caller-provided workDir.
//
// Guarantees:
// - Every input is read, parsed and validated, and every artifact is produced
//   in memory, BEFORE anything is written. A failed build leaves no lock.json
//   (the runtime treats a workDir without a lock as "nothing to serve").
// - Artifact files are content-addressed: <hex> is the digest without the
//   "sha256:" prefix, and every written file is re-read and re-hashed against
//   the lock before the build reports success.
// - All paths are resolved to absolute form once at entry (anchored at the
//   process cwd, which callers are expected to run from the repository root);
//   bundling is additionally anchored at the absolute plugin directory via
//   esbuild's absWorkingDir, so output bytes never depend on where the build
//   was started.
// - Deterministic and portable: building the same *inputs* twice yields
//   identical digests and an identical releaseId — including from two
//   different checkouts at different absolute paths. The lock therefore never
//   records machine-local paths; where the plugin sources physically lived is
//   traced separately in build-info.json, which is written next to lock.json,
//   is not part of the lock and does not participate in any digest.
// - Never touches any database and never reads or writes .sqlite files.
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { version as esbuildVersion } from 'esbuild';

import {
  ContractError,
  createPackageDependencyLock,
  digestOf,
  digestOfJson,
  parseAppDeclaration,
  parseBuildInfo,
  parseCompositionLock,
  parseManifestPackageId,
  parsePluginManifest,
  sha256Hex,
  verifyPackageDependencyLockIntegrity,
} from '../contracts/index.js';
import { parseJsonText, stableJsonStringify } from './repro-json.js';
import { redactHostPaths } from './artifact-hygiene.js';
import type {
  AppAssembledExportRef,
  AppDeclaration,
  AppPluginRef,
  AppPublicPageDecl,
  ArtifactRecord,
  ArtifactRole,
  BuildInfo,
  CompositionLock,
  CompositionLockExportDep,
  CompositionLockViewItem,
  CompositionLockViews,
  Digest,
  DshKernelPin,
  ExportDependencyDecl,
  ExportKind,
  PackageDependencyLock,
  PluginManifest,
  PublishedExportInput,
  SharedExternalEntry,
  SharedExternalInput,
} from '../contracts/index.js';
import {
  bundleClient,
  bundleHostForTarget,
  bundleLibrary,
  bundleView,
  indexPublishedExports,
  publishedExportKey,
  verifyPublishedExport,
} from './bundle.js';
import type { BundleContext } from './bundle.js';
import {
  resolvePluginExportDependencies,
  resolveSharedExternals,
} from './packaging.js';
import type {
  ResolvePluginExportDepsArgs,
  ResolveSharedExternalsArgs,
  ResolvedPluginDependencies,
} from './packaging.js';
import {
  assembleWorkerdModuleMap,
  CORDIS_SHIM_SOURCE,
  DEVICE_FS_UNSUPPORTED_STUB_SOURCE,
  normalizeDshKernelForWorkerd,
} from './module-map.js';
import type {
  AssembleWorkerdModuleMapParams,
  BuildTarget,
  CapabilityLayer,
  DeviceTargetManifest,
  WorkerdModuleEntry,
  WorkerdModuleMap,
  WorkerdModuleRole,
} from './module-map.js';
import {
  assembleShellAssets,
  hasExportedShellPngMarker,
  injectClientScript,
  injectServicesManifest,
  injectViewsManifest,
  insertAssembledMarker,
  insertExportedShellPngMarker,
  validateAssembledShellHtml,
  validateShellHtml,
} from './shell.js';
import type { PublicViewManifest, ShellSourceContext } from './shell.js';
import {
  assertHtmlWithinCspSurface,
  isServedHtmlArtifactRole,
  verifyAssembledHtmlIntegrity,
} from './html-integrity.js';
import {
  assertAssembledReleaseAudit,
  auditAssembledRelease,
  formatAssembledReleaseAuditViolation,
} from './release-audit.js';
export {
  assertAssembledReleaseAudit,
  auditAssembledRelease,
  formatAssembledReleaseAuditViolation,
};
export type {
  AssembledReleaseAuditReport,
  AssembledReleaseAuditViolation,
  AuditAssembledReleaseArgs,
} from './release-audit.js';
import {
  SIGNED_MANIFEST_ENVELOPE_KIND,
  createManifestSigningKeystore,
  rotateManifestSigningKey,
  signAssembledReleaseManifest,
  verifyAssembledReleaseManifestSignature,
} from './manifest-signing.js';
export {
  SIGNED_MANIFEST_ENVELOPE_KIND,
  createManifestSigningKeystore,
  rotateManifestSigningKey,
  signAssembledReleaseManifest,
  verifyAssembledReleaseManifestSignature,
};
export type {
  ManifestSignature,
  ManifestSignatureRefusalCode,
  ManifestSigningKeystore,
  SignedManifestEnvelope,
} from './manifest-signing.js';
import {
  DevArtifactProductionLeakError,
  gateProductionAssemblyArtifacts,
} from './dev-profile-guard.js';
export { DevArtifactProductionLeakError, gateProductionAssemblyArtifacts };
export type { AssemblyArtifactPlan } from './dev-profile-guard.js';
import {
  validateAssemblyDualNamespaces,
  validatePluginDirDualNamespaces,
} from './dual-namespace-guard.js';
export { validateAssemblyDualNamespaces, validatePluginDirDualNamespaces };
export { derivePluginManifestFromDualNamespacePackage } from '../contracts/dsh-dual-namespace.js';
export type {
  AssemblyDualNamespaceEntry,
  ValidatedAssemblyDualNamespaces,
} from './dual-namespace-guard.js';

export {
  assembleWorkerdModuleMap,
  CORDIS_SHIM_SOURCE,
  DEVICE_FS_UNSUPPORTED_STUB_SOURCE,
  normalizeDshKernelForWorkerd,
  resolvePluginExportDependencies,
  resolveSharedExternals,
};
export type {
  AppPublicPageDecl,
  AssembleWorkerdModuleMapParams,
  BuildTarget,
  CapabilityLayer,
  DeviceTargetManifest,
  ResolvePluginExportDepsArgs,
  ResolveSharedExternalsArgs,
  ResolvedPluginDependencies,
  WorkerdModuleEntry,
  WorkerdModuleMap,
  WorkerdModuleRole,
};

export interface BuildOptions {
  /** Path to the app declaration JSON (absolute, or relative to the cwd). */
  appJsonPath: string;
  /** Output directory, created if missing (absolute, or relative to the cwd). */
  workDir: string;
  /** plugin id -> directory containing that plugin's plugin.json or dual-namespace package.json. */
  pluginDirs: Record<string, string>;
  /** Pre-built, content-addressed exports available for assembly and dependencies. */
  publishedExports?: PublishedExportInput[];
  /** Distilled DSH kernel base artifact, required when `app.dshKernel` is declared. */
  dshKernelBase?: { pin: DshKernelPin; content: Buffer };
  /** Target host platform (`'workerd'` default, or `'device'` for native/Tauri builds). */
  target?: BuildTarget;
  /** Optional host-provided shared externals excluded from bundled JS plugin outputs. */
  sharedExternals?: readonly SharedExternalInput[];
  /** Optional host-provided shared external versions enforced fail-closed against `sharedExternals`. */
  hostProvidedExternals?: Readonly<Record<string, string>>;
  /**
   * Deployer-admitted origins (publish control plane `scope.allowedOrigins`
   * projection) the app's `domains` may declare besides loopback origins.
   * Absent: loopback-only, byte-identical to the legacy contract.
   */
  hostedOriginAllowlist?: readonly string[];
}

export interface BuildPackageExportOptions {
  /** Directory containing the plugin's plugin.json or dual-namespace package.json (absolute, or relative to the cwd). */
  pluginDir: string;
  /** Export name in plugin.json to build. */
  exportName: string;
  /** Pre-built dependencies available for `aiapp:dep/<packageId>/<exportName>` resolution. */
  publishedDeps?: PublishedExportInput[];
  /** Target host platform (`'workerd'` default, or `'device'`). */
  target?: BuildTarget;
  /**
   * Optional declared same-origin route paths (e.g. `"/"`, `"/detail"`, `"/guide/faq"`)
   * permitted on `<a href="...">` inside exported static HTML. Consumer `buildApp`
   * re-validates all links against the consumer app's own declared routes.
   */
  allowedNavigationPaths?: readonly string[];
  /** Optional host-provided shared externals excluded from bundled JS plugin outputs. */
  sharedExternals?: readonly SharedExternalInput[];
  /** Optional host-provided shared external versions enforced fail-closed against `sharedExternals`. */
  hostProvidedExternals?: Readonly<Record<string, string>>;
}

export interface LockedPackageExportResult {
  readonly exportItem: PublishedExportInput;
  readonly dependencyLock: PackageDependencyLock;
  readonly externalizedSpecifiers: readonly string[];
}

export interface BuildPluginForTargetOptions {
  /** Directory containing the plugin's plugin.json (absolute, or relative to the cwd). */
  pluginDir: string;
  /** Export name in plugin.json to build (e.g. `"host"`). */
  exportName: string;
  /** Target host platform (`'workerd'` or `'device'`). */
  target: BuildTarget;
  /** Pre-built dependencies available for `aiapp:dep/<packageId>/<exportName>` resolution. */
  publishedDeps?: PublishedExportInput[];
  /** Optional distilled DSH kernel base bytes (only used when `target === 'workerd'`). */
  dshKernelBytes?: Buffer;
  /** Optional host-provided shared externals excluded from bundled JS plugin outputs. */
  sharedExternals?: readonly SharedExternalInput[];
  /** Optional host-provided shared external versions enforced fail-closed against `sharedExternals`. */
  hostProvidedExternals?: Readonly<Record<string, string>>;
}

export interface TargetPluginBundle {
  target: BuildTarget;
  packageId: string;
  version: string;
  exportName: string;
  exportKind: ExportKind;
  bytes: Buffer;
  artifactDigest: Digest;
  byteSize: number;
  mediaType: string;
  /** Final workerd module map (only populated when `target === 'workerd'` and `exportKind === 'host'`). */
  moduleMap?: WorkerdModuleMap;
  /** True when `target === 'device'`: cloud-private host/map artifacts are excluded. */
  cloudHostExcluded: boolean;
}

export interface CompositionLockPublicPage {
  /** Normalized public route pathname, e.g. `"/guide/start"`. */
  path: string;
  /** Content digest (`sha256:<64-hex>`) of the `public-page:<path>` artifact bytes. */
  artifactDigest: Digest;
  /** Optional explicit role (`public-page:<path>`); omitted by default. */
  role?: `public-page:${string}`;
}

export type CompositionLockWithPublicPages = CompositionLock & {
  publicPages?: CompositionLockPublicPage[];
};

export interface BuildResult {
  releaseId: Digest;
  lock: CompositionLockWithPublicPages;
  /** The build-info trace written to workDir (trace only, outside the identity). */
  buildInfo: BuildInfo;
  workDir: string;
  /** Target platform built for (`'workerd'` by default). */
  target: BuildTarget;
  /** Build-time finalized workerd module map (for Z4 direct loading and Z1 graph digest). */
  moduleMap?: WorkerdModuleMap;
  /** Device-target manifest (only when `target === 'device'`; excludes cloud-private host/map). */
  deviceManifest?: DeviceTargetManifest;
}

const DIGEST_PREFIX = 'sha256:';
const KERNEL_NAME = 'aiapp-core';
const PUBLIC_DETAIL_KIND = 'public-detail' as const;
const PUBLIC_PAGE_ASSEMBLED_ROLE = 'public-page' as const;
/** Maximum number of author-selected public pages per app declaration (aligned with Z27). */
export const MAX_PUBLIC_PAGES = 4;
export const PUBLIC_PAGE_ROLE_PREFIX = 'public-page:' as const;
const PUBLIC_DETAIL_EXPORT_KIND: ExportKind = PUBLIC_DETAIL_KIND;
const PUBLIC_DETAIL_ROLE: ArtifactRole = PUBLIC_DETAIL_KIND;
const PUBLIC_PAGE_SEGMENT_RE = /^[a-z0-9-]+$/;
const RESERVED_PUBLIC_PAGE_EXACT = new Set(['/detail', '/sitemap.xml']);
const RESERVED_PUBLIC_PAGE_PREFIX_SEGMENTS = new Set(['assets', '_aiapp', 'host', 'service']);

function ownProp<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isPublicDetailKind(kind: ExportKind | string): boolean {
  return kind === PUBLIC_DETAIL_KIND;
}

/** Format the canonical artifact role for a normalized public page route path. */
export function publicPageArtifactRole(normalizedPath: string): ArtifactRole {
  return `${PUBLIC_PAGE_ROLE_PREFIX}${normalizedPath}`;
}

/**
 * Validate a canonical normalized public page route pathname (e.g. `"/guide/start"`),
 * aligned with Z27's strict contract grammar:
 * - Leading `/`, 1+ segments, each matching `/^[a-z0-9-]+$/`, length <= 200
 * - Rejects non-canonical forms (trailing `/`, `//`, `.`/`..`, uppercase,
 *   underscore, dots, query `?`, fragment `#`, `\`, `%`, whitespace/control chars)
 * - Rejects kernel-reserved routes (`/`, `/detail`, `/sitemap.xml`,
 *   `/assets/*`, `/_aiapp/*`, `/host/*`, `/service/*`).
 */
export function validatePublicPagePath(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ContractError(
      `${where}: path must be a non-empty string, got ${JSON.stringify(value)}`,
    );
  }
  if (value.length > 200) {
    throw new ContractError(`${where}: path must be at most 200 characters (got ${value.length})`);
  }
  if (!value.startsWith('/')) {
    throw new ContractError(`${where}: path must start with "/" (got ${JSON.stringify(value)})`);
  }
  if (value === '/') {
    throw new ContractError(`${where}: path "/" is reserved for the root index-html page`);
  }
  if (value.endsWith('/')) {
    throw new ContractError(
      `${where}: path must be in canonical normalized form without a trailing "/" (got ${JSON.stringify(value)})`,
    );
  }
  if (
    value.includes('\\') ||
    value.includes('\0') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('%') ||
    /[\x00-\x1f\x7f\s]/.test(value)
  ) {
    throw new ContractError(
      `${where}: path must be a normalized URL pathname without whitespace, control chars, "\\", "?", "#", or "%" (got ${JSON.stringify(value)})`,
    );
  }
  const segments = value.slice(1).split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new ContractError(
        `${where}: path must not contain empty segments ("//") (got ${JSON.stringify(value)})`,
      );
    }
    if (segment.startsWith('.')) {
      throw new ContractError(
        `${where}: path must not contain dot-prefixed segments such as ".", "..", or hidden paths (got ${JSON.stringify(value)})`,
      );
    }
  }
  const normalized = path.posix.normalize(value);
  if (normalized !== value) {
    throw new ContractError(
      `${where}: path is not in canonical normalized form (got ${JSON.stringify(value)}, expected ${JSON.stringify(normalized)})`,
    );
  }
  if (RESERVED_PUBLIC_PAGE_EXACT.has(value.toLowerCase())) {
    throw new ContractError(`${where}: path ${JSON.stringify(value)} is reserved by the kernel`);
  }
  const firstSegment = segments[0]!;
  if (RESERVED_PUBLIC_PAGE_PREFIX_SEGMENTS.has(firstSegment.toLowerCase())) {
    throw new ContractError(
      `${where}: path prefix "/${firstSegment}" in ${JSON.stringify(value)} is reserved by the kernel`,
    );
  }
  for (const segment of segments) {
    if (!PUBLIC_PAGE_SEGMENT_RE.test(segment)) {
      throw new ContractError(
        `${where}: path segment ${JSON.stringify(segment)} must match /^[a-z0-9-]+$/ (got ${JSON.stringify(value)})`,
      );
    }
  }
  return value;
}

/** One selected export with everything needed to build it. */
interface SelectedExport {
  ref: AppPluginRef;
  name: string;
  kind: ExportKind;
  interfaceVersion?: number;
  dependencies?: ExportDependencyDecl[];
  manifestSharedExternals?: readonly string[];
  exportSharedExternals?: readonly string[];
  pluginDir: string;
  entryAbs: string;
}

interface ResolvedAssembledExport {
  ref: AppAssembledExportRef;
  pub: PublishedExportInput;
}

interface ResolvedPlugin {
  ref: AppPluginRef;
  manifest: PluginManifest;
  pluginDir: string;
  exports: SelectedExport[];
}

interface Selection {
  shells: SelectedExport[];
  publicDetails: SelectedExport[];
  clients: SelectedExport[];
  hosts: SelectedExport[];
  views: SelectedExport[];
}

type ResolvedPublicPageTarget =
  | {
      source: 'local';
      path: string;
      pluginId: string;
      pluginVersion: string;
      exportName: string;
      exportKind: ExportKind;
      pluginDir: string;
      entryAbs: string;
      dependencies?: ExportDependencyDecl[];
    }
  | {
      source: 'assembled';
      path: string;
      pub: PublishedExportInput;
    };

interface BuiltPublicPage {
  path: string;
  role: ArtifactRole;
  packageId: string;
  version: string;
  exportName: string;
  exportKind: ExportKind;
  dependencies: ExportDependencyDecl[];
  bytes: Buffer;
  artifactDigest: Digest;
}

/** An artifact produced in memory, pre-digest. */
interface ProducedArtifact {
  role: ArtifactRole;
  bytes: Buffer;
  mediaType: string;
}

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');

/**
 * Build a single plugin export into a content-addressed, immutable
 * `PublishedExportInput` together with its verified `PackageDependencyLock`
 * and deduplicated host shared externals.
 */
export async function buildLockedPackageExport(
  opts: BuildPackageExportOptions,
): Promise<LockedPackageExportResult> {
  if (typeof opts !== 'object' || opts === null) {
    throw new ContractError('buildPackageExport: options must be an object');
  }
  if (typeof opts.pluginDir !== 'string' || opts.pluginDir.length === 0) {
    throw new ContractError('buildPackageExport: options.pluginDir must be a non-empty string');
  }
  if (typeof opts.exportName !== 'string' || opts.exportName.length === 0) {
    throw new ContractError('buildPackageExport: options.exportName must be a non-empty string');
  }
  if (opts.publishedDeps !== undefined && !Array.isArray(opts.publishedDeps)) {
    throw new ContractError('buildPackageExport: options.publishedDeps must be an array');
  }
  if (opts.sharedExternals !== undefined && !Array.isArray(opts.sharedExternals)) {
    throw new ContractError('buildPackageExport: options.sharedExternals must be an array');
  }
  if (
    opts.hostProvidedExternals !== undefined &&
    (typeof opts.hostProvidedExternals !== 'object' ||
      opts.hostProvidedExternals === null ||
      Array.isArray(opts.hostProvidedExternals))
  ) {
    throw new ContractError(
      'buildPackageExport: options.hostProvidedExternals must be a plain object mapping package specifiers to versions',
    );
  }
  let exportAllowedNavPaths: ReadonlySet<string> | undefined;
  if (opts.allowedNavigationPaths !== undefined) {
    if (!Array.isArray(opts.allowedNavigationPaths)) {
      throw new ContractError('buildPackageExport: options.allowedNavigationPaths must be an array');
    }
    const navSet = new Set<string>();
    for (const [index, rawNav] of opts.allowedNavigationPaths.entries()) {
      if (rawNav === '/' || rawNav === '/detail') {
        navSet.add(rawNav);
      } else {
        navSet.add(
          validatePublicPagePath(rawNav, `buildPackageExport.allowedNavigationPaths[${index}]`),
        );
      }
    }
    exportAllowedNavPaths = navSet;
  }

  const pluginDir = path.resolve(opts.pluginDir);
  const manifest = await readPluginManifest(pluginDir, 'buildPackageExport', {
    allowPackageAdapter: true,
  });
  const decl = ownProp(manifest.exports, opts.exportName);
  if (decl === undefined) {
    const declared = Object.keys(manifest.exports)
      .map((k) => `"${k}"`)
      .join(', ');
    throw new ContractError(
      `plugin "${manifest.id}" (version ${manifest.version}): export "${opts.exportName}" is not declared in plugin.json ` +
        `(declared exports: ${declared.length > 0 ? declared : 'none'})`,
    );
  }

  const entryAbs = path.resolve(pluginDir, decl.entry);
  const st = await stat(entryAbs).catch(() => undefined);
  if (st === undefined || !st.isFile()) {
    throw new ContractError(
      `plugin "${manifest.id}" (version ${manifest.version}): export "${opts.exportName}" entry does not exist ` +
        `(plugin.json entry: "${decl.entry}", resolved: ${pluginRelativePath(pluginDir, entryAbs)})`,
    );
  }

  const dependencies = decl.dependencies ? [...decl.dependencies] : [];
  const publishedMap = indexPublishedExports(opts.publishedDeps);
  const resolvedDeps =
    decl.kind === 'shell' || isPublicDetailKind(decl.kind)
      ? { locked: [], resolvedMap: new Map<string, PublishedExportInput>() }
      : resolvePluginExportDependencies({
          rootPackageId: manifest.id,
          rootVersion: manifest.version,
          rootExportName: opts.exportName,
          declaredDependencies: dependencies,
          publishedMap,
        });

  let bytes: Buffer;
  let mediaType: string;
  let resolvedExternals: SharedExternalEntry[] = [];
  const matchedExternalSet = new Set<string>();

  if (decl.kind === 'shell' || isPublicDetailKind(decl.kind)) {
    if (dependencies.length > 0) {
      throw new ContractError(
        `plugin "${manifest.id}" (version ${manifest.version}) export "${opts.exportName}": ` +
          `${decl.kind} exports cannot declare module dependencies`,
      );
    }
    await verifyEntryInsidePluginDir(
      pluginDir,
      entryAbs,
      `plugin "${manifest.id}" (version ${manifest.version}) export "${opts.exportName}"`,
    );
    const rawBytes = await readFile(entryAbs);
    const validationCtx = {
      pluginId: manifest.id,
      pluginVersion: manifest.version,
      exportName: opts.exportName,
      sourcePath: entryAbs,
      pluginDir,
    };
    const assembled = await assembleShellAssets(
      rawBytes.toString('utf8'),
      validationCtx,
      exportAllowedNavPaths !== undefined
        ? { allowedNavigationPaths: exportAllowedNavPaths }
        : undefined,
    );
    if (assembled.inlinedPngs.length > 0) {
      bytes = Buffer.from(
        insertExportedShellPngMarker(assembled.html, digestOf(rawBytes), assembled.inlinedPngs),
        'utf8',
      );
    } else if (assembled.inlinedStylesheets.length > 0) {
      bytes = Buffer.from(assembled.html, 'utf8');
    } else {
      bytes = rawBytes;
    }
    mediaType = 'text/html';
  } else {
    const target = opts.target ?? 'workerd';
    assertBuildTarget(target, 'buildPackageExport');
    resolvedExternals = resolveSharedExternals({
      manifestExternals: manifest.sharedExternals,
      exportExternals: decl.sharedExternals,
      buildExternals: opts.sharedExternals,
      hostProvidedExternals: opts.hostProvidedExternals,
      where: `plugin "${manifest.id}" (version ${manifest.version}) export "${opts.exportName}"`,
    });
    const ctx: BundleContext = {
      pluginId: manifest.id,
      pluginVersion: manifest.version,
      exportName: opts.exportName,
      entryAbs,
      dependencies,
      publishedDeps: resolvedDeps.resolvedMap,
      sharedExternals: resolvedExternals,
      onExternalMatched: (specifier) => {
        matchedExternalSet.add(specifier);
      },
      target,
    };
    const bundled =
      decl.kind === 'client'
        ? await bundleClient(pluginDir, ctx)
        : decl.kind === 'view'
          ? await bundleView(pluginDir, ctx)
          : decl.kind === 'host'
            ? await bundleHostForTarget(pluginDir, ctx, target)
            : await bundleLibrary(pluginDir, ctx);
    bytes = Buffer.from(bundled);
    mediaType = 'text/javascript';
  }

  const exportItem: PublishedExportInput = {
    sourceKind: 'local',
    packageId: manifest.id,
    version: manifest.version,
    exportName: opts.exportName,
    exportKind: decl.kind,
    interfaceVersion: decl.kind === 'host' ? (decl.interfaceVersion ?? 1) : null,
    artifactDigest: digestOf(bytes),
    mediaType,
    byteSize: bytes.byteLength,
    dependencies,
    bytes,
  };

  const dependencyLock = createPackageDependencyLock({
    schemaVersion: 1,
    packageId: parseManifestPackageId(manifest.id, 'plugin.json.id'),
    version: manifest.version,
    exportName: opts.exportName,
    exportKind: decl.kind,
    artifactDigest: exportItem.artifactDigest,
    byteSize: exportItem.byteSize,
    sharedExternals: resolvedExternals,
    dependencies: resolvedDeps.locked,
  });

  verifyPackageDependencyLockIntegrity({
    lock: dependencyLock,
    rootBytes: bytes,
    dependencyArtifacts: [...resolvedDeps.resolvedMap.values()],
  });

  const externalizedSpecifiers = [...matchedExternalSet].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  return {
    exportItem,
    dependencyLock,
    externalizedSpecifiers,
  };
}

/**
 * Build a single plugin export into a content-addressed, immutable
 * `PublishedExportInput` without touching any provider source directories.
 */
export async function buildPackageExport(
  opts: BuildPackageExportOptions,
): Promise<PublishedExportInput> {
  const locked = await buildLockedPackageExport(opts);
  return locked.exportItem;
}


/** Build an app release from an app declaration and local plugin sources. */
export async function buildApp(opts: BuildOptions): Promise<BuildResult> {
  assertBuildOptions(opts);
  const target: BuildTarget = opts.target ?? 'workerd';

  const appJsonAbs = path.resolve(opts.appJsonPath);
  const app = parseAppDeclaration(await readJsonFile(appJsonAbs, 'app declaration'), {
    hostedOriginAllowlist: opts.hostedOriginAllowlist,
  });
  const workDir = path.resolve(opts.workDir);
  const kernelVersion = await readKernelVersion();
  const publishedMap = indexPublishedExports(opts.publishedExports);

  // 1. Resolve plugins and assembledExports: mapping, manifest, selected exports, entry files.
  //    (Everything through step 5 runs before a single byte is written.)
  const dualNamespaces = await validatePluginDirDualNamespaces(opts.pluginDirs, 'buildApp');
  const plugins = await resolvePlugins(opts.pluginDirs, app, dualNamespaces.manifests);
  const selection = collectSelection(plugins);
  const assembled = resolveAssembledExports(app, app.assembledExports ?? [], publishedMap);
  enforceSlotConstraints(app, selection, plugins, assembled, app.publicPages);
  enforceRequiredServices(app, plugins);
  const resolvedPublicPages = await resolvePublicPageTargets(
    app,
    app.publicPages,
    plugins,
    assembled,
  );
  const hasPublicDetailSlot =
    selection.publicDetails.length > 0 ||
    assembled.some((a) => a.ref.asRole === PUBLIC_DETAIL_KIND);
  const allowedNavigationPaths: ReadonlySet<string> | undefined =
    resolvedPublicPages.length > 0 || hasPublicDetailSlot
      ? new Set<string>([
          '/',
          ...(hasPublicDetailSlot ? ['/detail'] : []),
          ...resolvedPublicPages.map((p) => p.path),
        ])
      : undefined;

  // 2. Shell: read raw bytes (or reuse assembled shell), enforce static HTML
  //    constraints, and inline any validated local static `.css` stylesheets
  //    and small local `.png` brand icons.
  const localShell = selection.shells[0];
  const assembledShell = assembled.find((a) => a.ref.asRole === 'shell');
  let shellBytes: Buffer;
  let shellAssembledInputText: string;
  let shellCtx: ShellSourceContext;
  if (localShell !== undefined) {
    shellBytes = await readFile(localShell.entryAbs);
    const shellText = Buffer.from(shellBytes).toString('utf8');
    const inlined = await assembleShellAssets(
      shellText,
      {
        pluginId: localShell.ref.id,
        pluginVersion: localShell.ref.version,
        exportName: localShell.name,
        sourcePath: localShell.entryAbs,
        pluginDir: localShell.pluginDir,
      },
      allowedNavigationPaths !== undefined ? { allowedNavigationPaths } : undefined,
    );
    shellAssembledInputText = inlined.html;
    shellCtx = {
      pluginId: localShell.ref.id,
      pluginVersion: localShell.ref.version,
      exportName: localShell.name,
      sourcePath: localShell.entryAbs,
    };
  } else if (assembledShell !== undefined) {
    shellBytes = assembledShell.pub.bytes;
    shellAssembledInputText = Buffer.from(shellBytes).toString('utf8');
    shellCtx = {
      pluginId: assembledShell.pub.packageId,
      pluginVersion: assembledShell.pub.version,
      exportName: assembledShell.pub.exportName,
      sourcePath: `published:${publishedExportKey(
        assembledShell.pub.packageId,
        assembledShell.pub.version,
        assembledShell.pub.exportName,
      )}`,
    };
    validateAssembledShellHtml(
      shellAssembledInputText,
      shellCtx,
      allowedNavigationPaths !== undefined ? { allowedNavigationPaths } : undefined,
    );
  } else {
    throw new ContractError(`app "${app.id}": internal error, shell slot empty after validation`);
  }

  // 2b. Optional public-detail: read raw bytes and enforce the exact same
  //     static HTML constraints as shell (no scripts, no inline event
  //     handlers, no external resources, relative resources must resolve to
  //     files inside the plugin directory). Registered as verbatim raw bytes:
  //     no script injection, no manifests, no assembled marker, and no
  //     template execution or variable expansion.
  const localPublicDetail = selection.publicDetails[0];
  const assembledPublicDetail = assembled.find((a) => a.ref.asRole === 'public-detail');
  let publicDetailBytes: Buffer | undefined;
  if (localPublicDetail !== undefined) {
    if (localPublicDetail.dependencies !== undefined && localPublicDetail.dependencies.length > 0) {
      throw new ContractError(
        `plugin "${localPublicDetail.ref.id}" (version ${localPublicDetail.ref.version}) ` +
          `export "${localPublicDetail.name}": public-detail exports cannot declare module dependencies`,
      );
    }
    publicDetailBytes = await readFile(localPublicDetail.entryAbs);
    await validateShellHtml(
      Buffer.from(publicDetailBytes).toString('utf8'),
      {
        pluginId: localPublicDetail.ref.id,
        pluginVersion: localPublicDetail.ref.version,
        exportName: localPublicDetail.name,
        sourcePath: localPublicDetail.entryAbs,
        pluginDir: localPublicDetail.pluginDir,
      },
      allowedNavigationPaths !== undefined ? { allowedNavigationPaths } : undefined,
    );
  } else if (assembledPublicDetail !== undefined) {
    if (assembledPublicDetail.pub.dependencies.length > 0) {
      throw new ContractError(
        `assembled "${assembledPublicDetail.pub.packageId}" (version ${assembledPublicDetail.pub.version}) ` +
          `export "${assembledPublicDetail.pub.exportName}": public-detail exports cannot declare module dependencies`,
      );
    }
    const detailHtml = Buffer.from(assembledPublicDetail.pub.bytes).toString('utf8');
    if (hasExportedShellPngMarker(detailHtml)) {
      throw new ContractError(
        `app "${app.id}": assembled public-detail export "${publishedExportKey(
          assembledPublicDetail.pub.packageId,
          assembledPublicDetail.pub.version,
          assembledPublicDetail.pub.exportName,
        )}" contains an exported-shell-png marker and cannot be used in the verbatim public-detail slot (use asRole "public-page" with app.publicPages instead)`,
      );
    }
    validateAssembledShellHtml(
      detailHtml,
      {
        pluginId: assembledPublicDetail.pub.packageId,
        pluginVersion: assembledPublicDetail.pub.version,
        exportName: assembledPublicDetail.pub.exportName,
        sourcePath: `published:${publishedExportKey(
          assembledPublicDetail.pub.packageId,
          assembledPublicDetail.pub.version,
          assembledPublicDetail.pub.exportName,
        )}`,
      },
      allowedNavigationPaths !== undefined ? { allowedNavigationPaths } : undefined,
    );
    publicDetailBytes = assembledPublicDetail.pub.bytes;
  }

  // 2c. Optional author-selected publicPages: validate every selected static HTML
  //     page with the same static HTML constraints as shell (with Z18 CSS and Z23
  //     PNG inlining enabled for local sources, and full assembled validation for
  //     closed-source `buildPackageExport` exports). Never injects kernel scripts,
  //     manifests, or assembled markers; unselected exports emit zero placeholders.
  const builtPublicPages: BuiltPublicPage[] = [];
  for (const page of resolvedPublicPages) {
    if (page.source === 'local') {
      const rawBytes = await readFile(page.entryAbs);
      const assembledPage = await assembleShellAssets(
        Buffer.from(rawBytes).toString('utf8'),
        {
          pluginId: page.pluginId,
          pluginVersion: page.pluginVersion,
          exportName: page.exportName,
          sourcePath: page.entryAbs,
          pluginDir: page.pluginDir,
        },
        allowedNavigationPaths !== undefined ? { allowedNavigationPaths } : undefined,
      );
      const bytes =
        assembledPage.inlinedStylesheets.length > 0 || assembledPage.inlinedPngs.length > 0
          ? Buffer.from(assembledPage.html, 'utf8')
          : rawBytes;
      const artifactDigest = digestOf(bytes);
      builtPublicPages.push({
        path: page.path,
        role: publicPageArtifactRole(page.path),
        packageId: page.pluginId,
        version: page.pluginVersion,
        exportName: page.exportName,
        exportKind: page.exportKind,
        dependencies: page.dependencies ?? [],
        bytes,
        artifactDigest,
      });
    } else {
      const htmlText = Buffer.from(page.pub.bytes).toString('utf8');
      validateAssembledShellHtml(
        htmlText,
        {
          pluginId: page.pub.packageId,
          pluginVersion: page.pub.version,
          exportName: page.pub.exportName,
          sourcePath: `published:${publishedExportKey(
            page.pub.packageId,
            page.pub.version,
            page.pub.exportName,
          )}`,
        },
        allowedNavigationPaths !== undefined ? { allowedNavigationPaths } : undefined,
      );
      builtPublicPages.push({
        path: page.path,
        role: publicPageArtifactRole(page.path),
        packageId: page.pub.packageId,
        version: page.pub.version,
        exportName: page.pub.exportName,
        exportKind: page.pub.exportKind,
        dependencies: page.pub.dependencies,
        bytes: page.pub.bytes,
        artifactDigest: page.pub.artifactDigest,
      });
    }
  }

  for (const selected of [...selection.clients, ...selection.hosts, ...selection.views]) {
    if (selected.dependencies !== undefined && selected.dependencies.length > 0) {
      resolvePluginExportDependencies({
        rootPackageId: selected.ref.id,
        rootVersion: selected.ref.version,
        rootExportName: selected.name,
        declaredDependencies: selected.dependencies,
        publishedMap,
      });
    }
  }
  for (const item of assembled) {
    if (item.pub.dependencies.length > 0) {
      resolvePluginExportDependencies({
        rootPackageId: item.pub.packageId,
        rootVersion: item.pub.version,
        rootExportName: item.pub.exportName,
        declaredDependencies: item.pub.dependencies,
        publishedMap,
      });
    }
  }

  // 3. Client, host, and view bundles.
  const bundleExternalOpts = {
    sharedExternals: opts.sharedExternals,
    hostProvidedExternals: opts.hostProvidedExternals,
  };
  const client = selection.clients[0];
  const clientBytes =
    client === undefined
      ? undefined
      : await bundleFor(client, publishedMap, target, bundleExternalOpts);
  const localHost = selection.hosts[0];
  const assembledHost = assembled.find((a) => a.ref.asRole === 'host');
  const hostBytes =
    localHost !== undefined
      ? await bundleFor(localHost, publishedMap, target, bundleExternalOpts)
      : assembledHost !== undefined
        ? assembledHost.pub.bytes
        : undefined;

  interface BundledView {
    id: string;
    label: string;
    pluginId: string;
    pluginVersion: string;
    exportName: string;
    dependencies: ExportDependencyDecl[];
    bytes: Buffer;
    digest: Digest;
    hex: string;
  }
  const bundledViews: BundledView[] = [];
  if (app.views !== undefined) {
    const assembledViews = assembled.filter((a) => a.ref.asRole === 'view');
    for (const item of app.views.items) {
      const selected = selection.views.find(
        (v) => v.ref.id === item.plugin && v.name === item.export,
      );
      if (selected !== undefined) {
        const bytes = await bundleFor(selected, publishedMap, target, bundleExternalOpts);
        const digest = digestOf(bytes);
        bundledViews.push({
          id: item.id,
          label: item.label,
          pluginId: selected.ref.id,
          pluginVersion: selected.ref.version,
          exportName: selected.name,
          dependencies: selected.dependencies ?? [],
          bytes,
          digest,
          hex: hexOf(digest),
        });
        continue;
      }
      const assembledView = assembledViews.find(
        (a) => a.pub.packageId === item.plugin && a.pub.exportName === item.export,
      );
      if (assembledView !== undefined) {
        const bytes = assembledView.pub.bytes;
        const digest = assembledView.pub.artifactDigest;
        bundledViews.push({
          id: item.id,
          label: item.label,
          pluginId: assembledView.pub.packageId,
          pluginVersion: assembledView.pub.version,
          exportName: assembledView.pub.exportName,
          dependencies: assembledView.pub.dependencies,
          bytes,
          digest,
          hex: hexOf(digest),
        });
        continue;
      }
      throw new ContractError(
        `app "${app.id}": internal error, view "${item.id}" export missing after validation`,
      );
    }
  }

  // 4. index.html: the assembled artifact. It is always the shell with the
  //    deterministic assembled-marker comment after the doctype — naming the
  //    shell-source digest, so the two artifacts can never share bytes — plus
  //    the public views manifest (when app.views is declared), the public
  //    services manifest (when app.serviceRefs is non-empty), and the client
  //    module script before </body> when a client is selected.
  const shellDigest = digestOf(shellBytes);
  const assembledMarker = `<!-- aiapp-core assembled from shell ${shellDigest} (kernel ${kernelVersion}) -->`;
  let assembledHtml = insertAssembledMarker(shellAssembledInputText, assembledMarker);
  if (app.views !== undefined) {
    const publicManifest: PublicViewManifest = {
      default: app.views.default,
      items: bundledViews.map((v) => ({
        id: v.id,
        label: v.label,
        url: `/assets/${v.hex}.js`,
      })),
    };
    assembledHtml = injectViewsManifest(assembledHtml, publicManifest, shellCtx);
  }
  if (app.serviceRefs !== undefined && app.serviceRefs.length > 0) {
    assembledHtml = injectServicesManifest(assembledHtml, app.serviceRefs, shellCtx);
  }
  let indexHtmlBytes: Buffer;
  if (client !== undefined && clientBytes !== undefined) {
    indexHtmlBytes = Buffer.from(
      injectClientScript(assembledHtml, hexOf(digestOf(clientBytes)), {
        pluginId: client.ref.id,
        pluginVersion: client.ref.version,
        exportName: client.name,
        sourcePath: client.entryAbs,
      }),
      'utf8',
    );
  } else {
    indexHtmlBytes = Buffer.from(assembledHtml, 'utf8');
  }

  // 5. Digest the artifacts, assemble the lock, compute the release id.
  //    On `device` target, closed-source cloud host artifacts and dsh-kernel-base
  //    are never emitted into browser/device static artifacts.
  const produced: ProducedArtifact[] = [
    { role: 'shell-source', bytes: shellBytes, mediaType: 'text/html' },
    { role: 'index-html', bytes: indexHtmlBytes, mediaType: 'text/html' },
  ];
  if (publicDetailBytes !== undefined) {
    produced.push({
      role: PUBLIC_DETAIL_ROLE,
      bytes: publicDetailBytes,
      mediaType: 'text/html',
    });
  }
  for (const page of builtPublicPages) {
    produced.push({
      role: page.role,
      bytes: page.bytes,
      mediaType: 'text/html',
    });
  }
  if (clientBytes !== undefined) {
    produced.push({ role: 'client-script', bytes: clientBytes, mediaType: 'text/javascript' });
  }
  if (target === 'workerd' && hostBytes !== undefined) {
    produced.push({ role: 'host-module', bytes: hostBytes, mediaType: 'text/javascript' });
  }
  for (const v of bundledViews) {
    produced.push({
      role: `view-module:${v.id}`,
      bytes: v.bytes,
      mediaType: 'text/javascript',
    });
  }
  let lockedDshKernel: DshKernelPin | undefined;
  if (app.dshKernel !== undefined && target === 'workerd') {
    // Integration seam (R7 main session): when no explicit dshKernelBase was provided,
    // default to the vendor'd upstream distilled artifact for the pinned version. The
    // runtime loader performs (and reports) the deterministic workerd pre-adaptation.
    const dshKernelBase = opts.dshKernelBase ?? loadDefaultDshKernelBase(app.dshKernel);
    lockedDshKernel = verifyDshKernelBase(app.id, app.dshKernel, dshKernelBase);
    produced.push({
      role: 'dsh-kernel-base',
      bytes: dshKernelBase.content,
      mediaType: 'text/javascript; charset=utf-8',
    });
  }
  // 5b. Artifact-bound integrity gates: every assembled HTML artifact must
  //     stay within the served CSP surface and bind each external script
  //     reference to the exact referenced artifact bytes via SRI integrity.
  const jsBytesByHex = new Map<string, Uint8Array>();
  for (const p of produced) {
    if (p.mediaType !== 'text/javascript') continue;
    jsBytesByHex.set(hexOf(digestOf(p.bytes)), p.bytes);
  }
  for (const p of produced) {
    if (p.mediaType !== 'text/html') continue;
    if (!isServedHtmlArtifactRole(String(p.role))) continue;
    const htmlText = p.bytes.toString('utf8');
    const where = `artifacts[${String(p.role)}]`;
    assertHtmlWithinCspSurface({ html: htmlText, where });
    verifyAssembledHtmlIntegrity({
      html: htmlText,
      resolveRef: (url) => {
        const match = /^\/assets\/([0-9a-f]{64})\.js$/.exec(url);
        const bytes = match === null ? undefined : jsBytesByHex.get(match[1] ?? '');
        return bytes === undefined ? undefined : { bytes };
      },
      where,
    });
  }

  const withDigest = produced.map((p) => {
    const digest = digestOf(p.bytes);
    const record: ArtifactRecord = {
      role: p.role,
      digest,
      mediaType: p.mediaType,
      byteSize: p.bytes.byteLength,
    };
    return { record, bytes: p.bytes, hex: hexOf(digest) };
  });

  const hostInterfaceVersion =
    target === 'device'
      ? null
      : localHost !== undefined
        ? (localHost.interfaceVersion ?? 1)
        : assembledHost !== undefined
          ? (assembledHost.pub.interfaceVersion ?? 1)
          : null;
  if (
    hostInterfaceVersion !== null &&
    (!Number.isSafeInteger(hostInterfaceVersion) || hostInterfaceVersion < 1)
  ) {
    throw new ContractError(
      `app "${app.id}": hostInterfaceVersion must be a positive safe integer (>= 1), got ${String(hostInterfaceVersion)}`,
    );
  }
  const lockViews: CompositionLockViews | undefined =
    app.views === undefined
      ? undefined
      : {
          default: app.views.default,
          items: bundledViews.map(
            (v): CompositionLockViewItem => ({
              id: v.id,
              label: v.label,
              pluginId: v.pluginId,
              pluginVersion: v.pluginVersion,
              exportName: v.exportName,
              role: `view-module:${v.id}`,
              digest: v.digest,
            }),
          ),
        };
  const exportDeps = collectExportDeps({
    localShell,
    assembledShell,
    shellDigest,
    localPublicDetail,
    assembledPublicDetail,
    publicDetailDigest: publicDetailBytes === undefined ? undefined : digestOf(publicDetailBytes),
    builtPublicPages,
    client,
    clientDigest: clientBytes === undefined ? undefined : digestOf(clientBytes),
    localHost,
    assembledHost,
    hostDigest: hostBytes === undefined ? undefined : digestOf(hostBytes),
    bundledViews,
    publishedMap,
  });
  const lockPublicPages: CompositionLockPublicPage[] | undefined =
    builtPublicPages.length === 0
      ? undefined
      : builtPublicPages.map((page) => ({
          path: page.path,
          artifactDigest: page.artifactDigest,
        }));
  const lock: CompositionLockWithPublicPages = {
    schemaVersion: 1,
    kernel: { name: KERNEL_NAME, version: kernelVersion },
    app: {
      id: app.id,
      environment: app.environment,
      domains: [...app.domains],
      ...(app.render !== undefined ? { render: app.render } : {}),
      ...(app.executionTarget !== undefined ? { executionTarget: app.executionTarget } : {}),
      ...(app.allowedEgress !== undefined ? { allowedEgress: [...app.allowedEgress] } : {}),
    },
    plugins: plugins.map((p) => ({
      id: p.ref.id,
      version: p.ref.version,
      source: { kind: 'local' as const },
      selectedExports: [...p.ref.exports],
      ...(p.manifest.trustTier !== undefined ? { trustTier: p.manifest.trustTier } : {}),
    })),
    hostInterfaceVersion,
    artifacts: withDigest.map((p) => p.record),
    ...(lockPublicPages !== undefined ? { publicPages: lockPublicPages } : {}),
    ...(lockViews !== undefined ? { views: lockViews } : {}),
    ...(app.serviceRefs !== undefined && app.serviceRefs.length > 0
      ? {
          serviceRefs: app.serviceRefs.map((s) => ({
            ...s,
            ...(s.scopes !== undefined ? { scopes: [...s.scopes] } : {}),
          })),
        }
      : {}),
    exportDeps,
    ...(lockedDshKernel !== undefined ? { dshKernel: lockedDshKernel } : {}),
  };
  // Invariant: never emit a lock the contract layer itself would reject.
  parseCompositionLock(lock, { hostedOriginAllowlist: opts.hostedOriginAllowlist });
  const releaseId = digestOfJson(lock);

  // Build-info trace: where the inputs physically lived during THIS build,
  // plus the bundler version that produced the artifacts (traceable source
  // identity, outside the content-derived release identity).
  // Trace only — never part of the lock, never part of any digest.
  const buildInfo: BuildInfo = {
    schemaVersion: 1,
    builtAt: new Date().toISOString(),
    pluginDirs: Object.fromEntries(plugins.map((p) => [p.ref.id, p.pluginDir])),
    kernelVersion,
    esbuildVersion,
  };
  // Invariant: never emit a trace the contract layer itself would reject.
  parseBuildInfo(buildInfo);

  // 6. Write artifacts (content-addressed), then the build-info trace, then
  //    lock.json as the commit point; finally re-read and re-hash every file
  //    against the lock.
  const artifactsDir = path.join(workDir, 'artifacts');
  try {
    await mkdir(artifactsDir, { recursive: true });
  } catch (error) {
    throw new ContractError(
      `cannot create workDir ${workDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  for (const p of withDigest) {
    await writeFile(path.join(artifactsDir, p.hex), p.bytes);
  }
  await writeFile(
    path.join(workDir, 'build-info.json'),
    `${stableJsonStringify(buildInfo)}\n`,
    'utf8',
  );
  await verifyWrittenArtifacts(artifactsDir, lock.artifacts);
  await pruneUndeclaredArtifacts(artifactsDir, lock.artifacts);
  await writeFile(path.join(workDir, 'lock.json'), `${stableJsonStringify(lock)}\n`, 'utf8');

  const moduleMap =
    target === 'workerd' && hostBytes !== undefined
      ? assembleWorkerdModuleMap({
          hostBytes,
          ...(opts.dshKernelBase !== undefined
            ? { dshKernelBytes: opts.dshKernelBase.content }
            : {}),
        })
      : undefined;

  const deviceManifest: DeviceTargetManifest | undefined =
    target === 'device'
      ? {
          schemaVersion: 1,
          target: 'device',
          appId: app.id,
          cloudHostExcluded: true,
          browserArtifactRoles: lock.artifacts.map((a) => a.role),
          ...(localHost !== undefined && hostBytes !== undefined
            ? {
                deviceHost: {
                  pluginId: localHost.ref.id,
                  pluginVersion: localHost.ref.version,
                  exportName: localHost.name,
                  digest: digestOf(hostBytes),
                  byteSize: hostBytes.byteLength,
                  externalCapabilities: extractDeviceExternalCapabilities(hostBytes),
                },
              }
            : {}),
        }
      : undefined;

  return {
    releaseId,
    lock,
    buildInfo,
    workDir,
    target,
    ...(moduleMap !== undefined ? { moduleMap } : {}),
    ...(deviceManifest !== undefined ? { deviceManifest } : {}),
  };
}

/** Re-read every written artifact and re-hash it against the locked record. */
async function verifyWrittenArtifacts(
  artifactsDir: string,
  artifacts: ArtifactRecord[],
): Promise<void> {
  for (const artifact of artifacts) {
    const file = path.join(artifactsDir, hexOf(artifact.digest));
    const bytes = await readFile(file).catch(() => undefined);
    if (bytes === undefined) {
      throw new ContractError(
        `post-write verification failed: artifact for role ${artifact.role} is missing at ${file}`,
      );
    }
    const recomputed = digestOf(bytes);
    if (recomputed !== artifact.digest) {
      throw new ContractError(
        `post-write verification failed: role ${artifact.role} at ${file} hashes to ${recomputed} ` +
          `but the lock records ${artifact.digest}`,
      );
    }
    if (bytes.byteLength !== artifact.byteSize) {
      throw new ContractError(
        `post-write verification failed: role ${artifact.role} at ${file} has ${bytes.byteLength} bytes ` +
          `but the lock records ${artifact.byteSize}`,
      );
    }
  }
}

const HEX_FILE_NAME_RE = /^[0-9a-f]{64}$/;

/**
 * Converge the content-addressed artifact tree before the lock.json commit
 * point. The store is shared across registered releases, so an undeclared
 * hex-named file that self-hashes may belong to another live release and is
 * KEPT. Everything that can never be a valid content-addressed artifact —
 * stray non-hex names, non-regular entries, hex-named files whose bytes do
 * not hash to their name — is removed, so re-entry converges with no
 * duplicate artifacts and no non-hex residue while other releases stay
 * servable.
 */
async function pruneUndeclaredArtifacts(
  artifactsDir: string,
  artifacts: ArtifactRecord[],
): Promise<void> {
  const declared = new Set(artifacts.map((artifact) => hexOf(artifact.digest)));
  const entries = await readdir(artifactsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (declared.has(entry.name)) continue;
    if (entry.isFile() && HEX_FILE_NAME_RE.test(entry.name)) {
      const bytes = await readFile(path.join(artifactsDir, entry.name)).catch(() => undefined);
      if (bytes !== undefined && sha256Hex(bytes) === entry.name) continue;
    }
    await rm(path.join(artifactsDir, entry.name), { recursive: true, force: true });
  }
}

async function bundleFor(
  selected: SelectedExport,
  publishedDeps: ReadonlyMap<string, PublishedExportInput>,
  target: BuildTarget,
  externalOpts?: {
    readonly sharedExternals?: readonly SharedExternalInput[];
    readonly hostProvidedExternals?: Readonly<Record<string, string>>;
  },
): Promise<Buffer> {
  const sharedExternals = resolveSharedExternals({
    manifestExternals: selected.manifestSharedExternals,
    exportExternals: selected.exportSharedExternals,
    buildExternals: externalOpts?.sharedExternals,
    hostProvidedExternals: externalOpts?.hostProvidedExternals,
    where: `plugin "${selected.ref.id}" (version ${selected.ref.version}) export "${selected.name}"`,
  });
  const ctx: BundleContext = {
    pluginId: selected.ref.id,
    pluginVersion: selected.ref.version,
    exportName: selected.name,
    entryAbs: selected.entryAbs,
    ...(selected.dependencies !== undefined ? { dependencies: selected.dependencies } : {}),
    publishedDeps,
    ...(sharedExternals.length > 0 ? { sharedExternals } : {}),
    target,
  };
  const bytes =
    selected.kind === 'client'
      ? await bundleClient(selected.pluginDir, ctx)
      : selected.kind === 'view'
        ? await bundleView(selected.pluginDir, ctx)
        : await bundleHostForTarget(selected.pluginDir, ctx, target);
  return Buffer.from(bytes);
}

function extractDeviceExternalCapabilities(hostBytes: Buffer): string[] {
  const text = hostBytes.toString('utf8');
  const caps: string[] = [];
  if (text.includes('aiapp:device/fs')) {
    caps.push('aiapp:device/fs');
  }
  if (text.includes('node:fs/promises')) {
    caps.push('node:fs/promises');
  }
  return caps;
}

async function resolvePlugins(
  pluginDirs: Record<string, string>,
  app: AppDeclaration,
  dualNamespaceManifests: ReadonlyMap<string, PluginManifest>,
): Promise<ResolvedPlugin[]> {
  const resolved: ResolvedPlugin[] = [];
  for (const ref of app.plugins) {
    const dirSpec = ownProp(pluginDirs, ref.id);
    if (typeof dirSpec !== 'string' || dirSpec.length === 0) {
      throw new ContractError(
        `plugin "${ref.id}" (version ${ref.version}): no source directory mapping in pluginDirs ` +
          `(expected pluginDirs["${ref.id}"] to point at the directory containing its plugin.json)`,
      );
    }
    const pluginDir = path.resolve(dirSpec);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const dualNamespaceManifest = dualNamespaceManifests.get(ref.id);
    const manifest = await readPluginManifest(
      pluginDir,
      `plugin "${ref.id}" (version ${ref.version})`,
      {
        ...(dualNamespaceManifest !== undefined ? { manifest: dualNamespaceManifest } : {}),
        allowPackageAdapter: false,
      },
    );
    if (manifest.id !== ref.id) {
      throw new ContractError(
        redactHostPaths(
          `plugin id mismatch: app.json selects "${ref.id}" (version ${ref.version}) ` +
            `but ${manifestPath} declares id "${manifest.id}"`,
        ),
      );
    }
    if (manifest.version !== ref.version) {
      throw new ContractError(
        redactHostPaths(
          `plugin version mismatch: app.json selects "${ref.id}" version ${ref.version} ` +
            `but ${manifestPath} declares version "${manifest.version}"`,
        ),
      );
    }

    const exports: SelectedExport[] = [];
    for (const name of ref.exports) {
      const decl = ownProp(manifest.exports, name);
      if (decl === undefined) {
        const declared = Object.keys(manifest.exports)
          .map((key) => `"${key}"`)
          .join(', ');
        throw new ContractError(
          `plugin "${ref.id}" (version ${ref.version}): app.json selects export "${name}" ` +
            `but plugin.json does not declare it (declared exports: ${declared.length > 0 ? declared : 'none'})`,
        );
      }
      if (decl.kind === 'library') {
        throw new ContractError(
          `plugin "${ref.id}" (version ${ref.version}): export "${name}" has kind "library" and cannot be selected directly in app.json plugins`,
        );
      }
      const entryAbs = path.resolve(pluginDir, decl.entry);
      const st = await stat(entryAbs).catch(() => undefined);
      if (st === undefined || !st.isFile()) {
        throw new ContractError(
          `plugin "${ref.id}" (version ${ref.version}): export "${name}" entry does not exist ` +
            `(plugin.json entry: "${decl.entry}", resolved: ${pluginRelativePath(pluginDir, entryAbs)})`,
        );
      }
      await verifyEntryInsidePluginDir(
        pluginDir,
        entryAbs,
        `plugin "${ref.id}" (version ${ref.version}): export "${name}"`,
      );
      exports.push({
        ref,
        name,
        kind: decl.kind,
        ...(decl.interfaceVersion !== undefined ? { interfaceVersion: decl.interfaceVersion } : {}),
        ...(decl.dependencies !== undefined ? { dependencies: decl.dependencies } : {}),
        ...(manifest.sharedExternals !== undefined
          ? { manifestSharedExternals: manifest.sharedExternals }
          : {}),
        ...(decl.sharedExternals !== undefined
          ? { exportSharedExternals: decl.sharedExternals }
          : {}),
        pluginDir,
        entryAbs,
      });
    }
    resolved.push({ ref, manifest, pluginDir, exports });
  }
  return resolved;
}

function collectSelection(plugins: ResolvedPlugin[]): Selection {
  const selection: Selection = {
    shells: [],
    publicDetails: [],
    clients: [],
    hosts: [],
    views: [],
  };
  for (const plugin of plugins) {
    for (const selected of plugin.exports) {
      if (selected.kind === 'shell') {
        selection.shells.push(selected);
      } else if (isPublicDetailKind(selected.kind)) {
        selection.publicDetails.push(selected);
      } else if (selected.kind === 'client') {
        selection.clients.push(selected);
      } else if (selected.kind === 'host') {
        selection.hosts.push(selected);
      } else if (selected.kind === 'view') {
        selection.views.push(selected);
      } else {
        throw new ContractError(
          `plugin "${selected.ref.id}" (version ${selected.ref.version}): export "${selected.name}" has unsupported kind "${String(selected.kind)}" for app assembly`,
        );
      }
    }
  }
  return selection;
}

function isAssembledExportKindCompatible(
  asRole: AppAssembledExportRef['asRole'],
  exportKind: ExportKind | string,
): boolean {
  if (asRole === PUBLIC_PAGE_ASSEMBLED_ROLE || asRole === PUBLIC_DETAIL_KIND) {
    return isPublicDetailKind(exportKind);
  }
  return exportKind === asRole;
}

function resolveAssembledExports(
  app: AppDeclaration,
  assembledExports: readonly AppAssembledExportRef[],
  publishedMap: ReadonlyMap<string, PublishedExportInput>,
): ResolvedAssembledExport[] {
  const result: ResolvedAssembledExport[] = [];
  const seenRoleKeys = new Set<string>();
  for (const ref of assembledExports) {
    const key = publishedExportKey(ref.packageId, ref.version, ref.exportName);
    const roleKey = `${ref.asRole}\0${key}`;
    if (seenRoleKeys.has(roleKey)) {
      throw new ContractError(
        `app "${app.id}": duplicate assembledExport "${key}" with asRole "${ref.asRole}"`,
      );
    }
    seenRoleKeys.add(roleKey);
    const pub = publishedMap.get(key);
    if (pub === undefined) {
      const availableVersions = [...publishedMap.values()]
        .filter((item) => item.packageId === ref.packageId && item.exportName === ref.exportName)
        .map((item) => item.version)
        .sort();
      const versionHint =
        availableVersions.length > 0
          ? `; available published versions for ${ref.packageId}#${ref.exportName}: ${availableVersions.join(', ')}`
          : '';
      throw new ContractError(
        `app "${app.id}": assembledExport "${key}" not found in publishedExports ` +
          `(assembledExports must resolve from published immutable artifacts, never source directories${versionHint})`,
      );
    }
    verifyPublishedExport(pub);
    if (ref.artifactDigest !== undefined && pub.artifactDigest !== ref.artifactDigest) {
      throw new ContractError(
        `app "${app.id}": assembledExport "${key}": artifactDigest mismatch: expected ${ref.artifactDigest}, got ${pub.artifactDigest}`,
      );
    }
    if (!isAssembledExportKindCompatible(ref.asRole, pub.exportKind)) {
      const expected =
        ref.asRole === PUBLIC_PAGE_ASSEMBLED_ROLE ? '"public-detail"' : `"${ref.asRole}"`;
      throw new ContractError(
        `app "${app.id}": assembledExport "${key}" has exportKind "${pub.exportKind}" but asRole is "${ref.asRole}" (expected ${expected})`,
      );
    }
    if (ref.asRole === 'host') {
      requireMaterializedHostInterfaceVersion(app.id, key, pub.interfaceVersion);
    }
    result.push({ ref, pub });
  }
  return result;
}

/**
 * A published host export must carry its materialized interface version (the
 * build layer records the manifest's `interfaceVersion`, defaulting to 1, at
 * publish time). Assembling from a published artifact whose interface version
 * is missing or malformed must fail closed instead of silently recording 1.
 */
function requireMaterializedHostInterfaceVersion(
  appId: string,
  exportKey: string,
  interfaceVersion: unknown,
): number {
  if (
    typeof interfaceVersion !== 'number' ||
    !Number.isSafeInteger(interfaceVersion) ||
    interfaceVersion < 1
  ) {
    throw new ContractError(
      `app "${appId}": assembledExport "${exportKey}" with asRole "host" must carry a positive safe integer ` +
        `interfaceVersion, got ${JSON.stringify(interfaceVersion)} (a published host export never silently defaults to 1)`,
    );
  }
  return interfaceVersion;
}

function pluginRelativePath(pluginDir: string, absPath: string): string {
  return path.relative(pluginDir, absPath).split(path.sep).join('/');
}

async function verifyEntryInsidePluginDir(
  pluginDir: string,
  entryAbs: string,
  label: string,
): Promise<void> {
  const baseReal = await realpath(pluginDir).catch(() => pluginDir);
  const entryReal = await realpath(entryAbs).catch(() => undefined);
  if (entryReal === undefined) {
    throw new ContractError(`${label}: entry cannot be resolved on disk (${pluginRelativePath(pluginDir, entryAbs)})`);
  }
  const rel = path.relative(baseReal, entryReal);
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new ContractError(
      `${label}: entry resolves through a symlink outside the plugin directory (${redactHostPaths(entryReal)})`,
    );
  }
}

async function resolvePublicPageTargets(
  app: AppDeclaration,
  publicPageDecls: readonly AppPublicPageDecl[] | undefined,
  plugins: readonly ResolvedPlugin[],
  assembled: readonly ResolvedAssembledExport[],
): Promise<ResolvedPublicPageTarget[]> {
  const assembledPublicPages = assembled.filter((a) => a.ref.asRole === PUBLIC_PAGE_ASSEMBLED_ROLE);
  const assembledEligible = assembled.filter(
    (a) => a.ref.asRole === PUBLIC_PAGE_ASSEMBLED_ROLE || a.ref.asRole === PUBLIC_DETAIL_KIND,
  );

  if (publicPageDecls === undefined || publicPageDecls.length === 0) {
    return [];
  }

  const referencedAssembledPublicPages = new Set<string>();
  const targets: ResolvedPublicPageTarget[] = [];

  for (const decl of publicPageDecls) {
    const localMatches: { plugin: ResolvedPlugin; entry: NonNullable<PluginManifest['exports'][string]> }[] = [];
    for (const plugin of plugins) {
      if (Object.hasOwn(plugin.manifest.exports, decl.exportName)) {
        localMatches.push({ plugin, entry: plugin.manifest.exports[decl.exportName]! });
      }
    }

    const assembledMatches = assembledEligible.filter(
      (a) => a.pub.exportName === decl.exportName,
    );

    if (localMatches.length > 0 && assembledMatches.length > 0) {
      const localDesc = localMatches
        .map((m) => `local plugin "${m.plugin.ref.id}" (version ${m.plugin.ref.version})`)
        .join(', ');
      const asmDesc = assembledMatches
        .map((a) => `assembled "${a.pub.packageId}" (version ${a.pub.version}) asRole "${a.ref.asRole}"`)
        .join(', ');
      throw new ContractError(
        `app "${app.id}" publicPage "${decl.path}": exportName "${decl.exportName}" is ambiguous between local plugins (${localDesc}) and assembledExports (${asmDesc})`,
      );
    }

    if (localMatches.length === 0 && assembledMatches.length === 0) {
      const otherAssembled = assembled.find((a) => a.pub.exportName === decl.exportName);
      if (otherAssembled !== undefined) {
        throw new ContractError(
          `app "${app.id}" publicPage "${decl.path}": assembledExport "${publishedExportKey(
            otherAssembled.pub.packageId,
            otherAssembled.pub.version,
            otherAssembled.pub.exportName,
          )}" has asRole "${otherAssembled.ref.asRole}", expected "public-page" or "public-detail"`,
        );
      }
      throw new ContractError(
        `app "${app.id}" publicPage "${decl.path}": exportName "${decl.exportName}" was not found in any declared plugin manifest or assembledExports`,
      );
    }

    if (localMatches.length > 1) {
      const desc = localMatches
        .map((m) => `"${m.plugin.ref.id}" (version ${m.plugin.ref.version})`)
        .join(', ');
      throw new ContractError(
        `app "${app.id}" publicPage "${decl.path}": exportName "${decl.exportName}" is ambiguous across multiple plugins (${desc})`,
      );
    }

    if (assembledMatches.length > 1) {
      const desc = assembledMatches
        .map((a) => `"${a.pub.packageId}" (version ${a.pub.version}, asRole "${a.ref.asRole}")`)
        .join(', ');
      throw new ContractError(
        `app "${app.id}" publicPage "${decl.path}": exportName "${decl.exportName}" is ambiguous across multiple assembledExports (${desc})`,
      );
    }

    if (localMatches.length === 1) {
      const { plugin, entry } = localMatches[0]!;
      if (!isPublicDetailKind(entry.kind)) {
        throw new ContractError(
          `app "${app.id}" publicPage "${decl.path}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) ` +
            `export "${decl.exportName}" has kind "${entry.kind}", expected "public-detail"`,
        );
      }
      if (entry.dependencies !== undefined && entry.dependencies.length > 0) {
        throw new ContractError(
          `plugin "${plugin.ref.id}" (version ${plugin.ref.version}) export "${decl.exportName}": ` +
            `${entry.kind} exports cannot declare module dependencies`,
        );
      }
      const entryAbs = path.resolve(plugin.pluginDir, entry.entry);
      const st = await stat(entryAbs).catch(() => undefined);
      if (st === undefined || !st.isFile()) {
        throw new ContractError(
          `plugin "${plugin.ref.id}" (version ${plugin.ref.version}): publicPage "${decl.path}" export "${decl.exportName}" entry does not exist ` +
            `(plugin.json entry: "${entry.entry}", resolved: ${pluginRelativePath(plugin.pluginDir, entryAbs)})`,
        );
      }
      await verifyEntryInsidePluginDir(
        plugin.pluginDir,
        entryAbs,
        `plugin "${plugin.ref.id}" (version ${plugin.ref.version}) export "${decl.exportName}"`,
      );
      targets.push({
        source: 'local',
        path: decl.path,
        pluginId: plugin.ref.id,
        pluginVersion: plugin.ref.version,
        exportName: decl.exportName,
        exportKind: entry.kind,
        pluginDir: plugin.pluginDir,
        entryAbs,
        ...(entry.dependencies !== undefined ? { dependencies: entry.dependencies } : {}),
      });
    } else {
      const matched = assembledMatches[0]!;
      if (!isPublicDetailKind(matched.pub.exportKind)) {
        throw new ContractError(
          `app "${app.id}" publicPage "${decl.path}": assembledExport "${publishedExportKey(
            matched.pub.packageId,
            matched.pub.version,
            matched.pub.exportName,
          )}" has exportKind "${matched.pub.exportKind}", expected "public-detail"`,
        );
      }
      if (matched.pub.dependencies.length > 0) {
        throw new ContractError(
          `assembled "${matched.pub.packageId}" (version ${matched.pub.version}) export "${matched.pub.exportName}": ` +
            `${matched.pub.exportKind} exports cannot declare module dependencies`,
        );
      }
      referencedAssembledPublicPages.add(
        `${matched.pub.packageId}\0${matched.pub.version}\0${matched.pub.exportName}`,
      );
      targets.push({
        source: 'assembled',
        path: decl.path,
        pub: matched.pub,
      });
    }
  }

  for (const a of assembledPublicPages) {
    const key = `${a.pub.packageId}\0${a.pub.version}\0${a.pub.exportName}`;
    if (!referencedAssembledPublicPages.has(key)) {
      throw new ContractError(
        `app "${app.id}": assembled public-page export "${a.pub.exportName}" of package "${a.pub.packageId}" ` +
          `(version ${a.pub.version}) is not referenced by any entry in app.publicPages`,
      );
    }
  }

  return targets;
}

function collectExportDeps(params: {
  localShell: SelectedExport | undefined;
  assembledShell: ResolvedAssembledExport | undefined;
  shellDigest: Digest;
  localPublicDetail: SelectedExport | undefined;
  assembledPublicDetail: ResolvedAssembledExport | undefined;
  publicDetailDigest: Digest | undefined;
  builtPublicPages: readonly BuiltPublicPage[];
  client: SelectedExport | undefined;
  clientDigest: Digest | undefined;
  localHost: SelectedExport | undefined;
  assembledHost: ResolvedAssembledExport | undefined;
  hostDigest: Digest | undefined;
  bundledViews: {
    pluginId: string;
    pluginVersion: string;
    exportName: string;
    dependencies: ExportDependencyDecl[];
    digest: Digest;
  }[];
  publishedMap: ReadonlyMap<string, PublishedExportInput>;
}): CompositionLockExportDep[] {
  const deps: CompositionLockExportDep[] = [];
  const byKey = new Map<string, CompositionLockExportDep>();
  const walked = new Set<string>();

  const record = (dep: CompositionLockExportDep): void => {
    const key = `${dep.scope}\0${publishedExportKey(dep.packageId, dep.version, dep.exportName)}`;
    const existing = byKey.get(key);
    if (existing !== undefined) {
      if (dep.direct && !existing.direct) {
        existing.direct = true;
      }
      return;
    }
    byKey.set(key, dep);
    deps.push(dep);
  };

  const walkTransitive = (
    dependencies: ExportDependencyDecl[] | undefined,
    scope: 'static' | 'host',
  ): void => {
    for (const d of dependencies ?? []) {
      const idKey = publishedExportKey(d.packageId, d.version, d.exportName);
      const pub = params.publishedMap.get(idKey);
      if (pub === undefined) {
        throw new ContractError(`missing published dependency "${idKey}" while resolving exportDeps`);
      }
      verifyPublishedExport(pub);
      record({
        sourceKind: 'local',
        packageId: pub.packageId,
        version: pub.version,
        exportName: pub.exportName,
        exportKind: pub.exportKind,
        scope,
        artifactDigest: pub.artifactDigest,
        direct: false,
      });
      const visitKey = `${scope}\0${idKey}`;
      if (!walked.has(visitKey)) {
        walked.add(visitKey);
        walkTransitive(pub.dependencies, scope);
      }
    }
  };

  if (params.localShell !== undefined) {
    record({
      sourceKind: 'local',
      packageId: params.localShell.ref.id,
      version: params.localShell.ref.version,
      exportName: params.localShell.name,
      exportKind: 'shell',
      scope: 'static',
      artifactDigest: params.shellDigest,
      direct: true,
    });
    walkTransitive(params.localShell.dependencies, 'static');
  } else if (params.assembledShell !== undefined) {
    const { pub } = params.assembledShell;
    record({
      sourceKind: 'local',
      packageId: pub.packageId,
      version: pub.version,
      exportName: pub.exportName,
      exportKind: pub.exportKind,
      scope: 'static',
      artifactDigest: pub.artifactDigest,
      direct: true,
    });
    walkTransitive(pub.dependencies, 'static');
  }

  if (params.localPublicDetail !== undefined && params.publicDetailDigest !== undefined) {
    record({
      sourceKind: 'local',
      packageId: params.localPublicDetail.ref.id,
      version: params.localPublicDetail.ref.version,
      exportName: params.localPublicDetail.name,
      exportKind: PUBLIC_DETAIL_EXPORT_KIND,
      scope: 'static',
      artifactDigest: params.publicDetailDigest,
      direct: true,
    });
    walkTransitive(params.localPublicDetail.dependencies, 'static');
  } else if (params.assembledPublicDetail !== undefined && params.publicDetailDigest !== undefined) {
    const { pub } = params.assembledPublicDetail;
    record({
      sourceKind: 'local',
      packageId: pub.packageId,
      version: pub.version,
      exportName: pub.exportName,
      exportKind: pub.exportKind,
      scope: 'static',
      artifactDigest: params.publicDetailDigest,
      direct: true,
    });
    walkTransitive(pub.dependencies, 'static');
  }

  for (const page of params.builtPublicPages) {
    record({
      sourceKind: 'local',
      packageId: page.packageId,
      version: page.version,
      exportName: page.exportName,
      exportKind: page.exportKind,
      scope: 'static',
      artifactDigest: page.artifactDigest,
      direct: true,
    });
    walkTransitive(page.dependencies, 'static');
  }

  if (params.client !== undefined && params.clientDigest !== undefined) {
    record({
      sourceKind: 'local',
      packageId: params.client.ref.id,
      version: params.client.ref.version,
      exportName: params.client.name,
      exportKind: 'client',
      scope: 'static',
      artifactDigest: params.clientDigest,
      direct: true,
    });
    walkTransitive(params.client.dependencies, 'static');
  }

  for (const v of params.bundledViews) {
    record({
      sourceKind: 'local',
      packageId: v.pluginId,
      version: v.pluginVersion,
      exportName: v.exportName,
      exportKind: 'view',
      scope: 'static',
      artifactDigest: v.digest,
      direct: true,
    });
    walkTransitive(v.dependencies, 'static');
  }

  if (params.localHost !== undefined && params.hostDigest !== undefined) {
    record({
      sourceKind: 'local',
      packageId: params.localHost.ref.id,
      version: params.localHost.ref.version,
      exportName: params.localHost.name,
      exportKind: 'host',
      scope: 'host',
      artifactDigest: params.hostDigest,
      direct: true,
    });
    walkTransitive(params.localHost.dependencies, 'host');
  } else if (params.assembledHost !== undefined) {
    const { pub } = params.assembledHost;
    record({
      sourceKind: 'local',
      packageId: pub.packageId,
      version: pub.version,
      exportName: pub.exportName,
      exportKind: pub.exportKind,
      scope: 'host',
      artifactDigest: pub.artifactDigest,
      direct: true,
    });
    walkTransitive(pub.dependencies, 'host');
  }

  return deps;
}

function enforceRequiredServices(app: AppDeclaration, plugins: ResolvedPlugin[]): void {
  const boundAliases = new Set((app.serviceRefs ?? []).map((ref) => ref.alias));
  for (const alias of app.requiredServices ?? []) {
    if (!boundAliases.has(alias)) {
      throw new ContractError(
        `app "${app.id}": required service ${JSON.stringify(alias)} declared in app.json.requiredServices is not bound in app.json.serviceRefs`,
      );
    }
  }
  for (const plugin of plugins) {
    for (const alias of plugin.manifest.requiredServices ?? []) {
      if (!boundAliases.has(alias)) {
        throw new ContractError(
          `app "${app.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) requires service ${JSON.stringify(alias)}, which is not bound in app.json.serviceRefs`,
        );
      }
    }
    for (const exportName of plugin.ref.exports) {
      const decl = plugin.manifest.exports[exportName];
      for (const alias of decl?.requiredServices ?? []) {
        if (!boundAliases.has(alias)) {
          throw new ContractError(
            `app "${app.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) export "${exportName}" requires service ${JSON.stringify(alias)}, which is not bound in app.json.serviceRefs`,
          );
        }
      }
    }
  }
}

/**
 * Slot constraints. Each artifact role appears at most once in a lock, and the
 * runtime serves index/client/host by role lookup, so the composition may
 * select at most one export of each kind across all plugins (and assembledExports).
 * Shell is additionally required (it is the base of the assembled index.html).
 *
 * When `kind === 'view'` exports are selected/assembled, `app.views` must be declared
 * to resolve the default root view and switchable view list; when `app.views` is
 * declared, exactly one `client` export is required and `app.views.items` must
 * match the selected/assembled `view` exports 1-to-1 (by plugin + export).
 */
function enforceSlotConstraints(
  app: AppDeclaration,
  selection: Selection,
  plugins: ResolvedPlugin[],
  assembled: ResolvedAssembledExport[],
  publicPages: readonly AppPublicPageDecl[] | undefined,
): void {
  const assembledShells = assembled.filter((a) => a.ref.asRole === 'shell');
  const assembledPublicDetails = assembled.filter((a) => a.ref.asRole === PUBLIC_DETAIL_KIND);
  const assembledPublicPages = assembled.filter((a) => a.ref.asRole === PUBLIC_PAGE_ASSEMBLED_ROLE);
  const assembledHosts = assembled.filter((a) => a.ref.asRole === 'host');
  const assembledViews = assembled.filter((a) => a.ref.asRole === 'view');

  const totalShells = selection.shells.length + assembledShells.length;
  if (totalShells === 0) {
    throw new ContractError(
      `app "${app.id}": no selected or assembled export has kind "shell" — the shell slot is required for static assembly ` +
        `(select a shell export in app.json)`,
    );
  }
  if (totalShells > 1) {
    const desc = [
      ...selection.shells.map(
        (s) => `plugin "${s.ref.id}" (version ${s.ref.version}) export "${s.name}" -> ${redactHostPaths(s.entryAbs)}`,
      ),
      ...assembledShells.map(
        (a) =>
          `assembled "${a.pub.packageId}" (version ${a.pub.version}) export "${a.pub.exportName}"`,
      ),
    ].join('; ');
    throw new ContractError(
      `shell slot conflict in app "${app.id}": ${totalShells} exports have kind "shell" ` +
        `but each slot takes exactly one — make an explicit choice in app.json. Selected: ${desc}`,
    );
  }
  const totalPublicDetails = selection.publicDetails.length + assembledPublicDetails.length;
  if (totalPublicDetails > 1) {
    const desc = [
      ...selection.publicDetails.map(
        (d) => `plugin "${d.ref.id}" (version ${d.ref.version}) export "${d.name}" -> ${redactHostPaths(d.entryAbs)}`,
      ),
      ...assembledPublicDetails.map(
        (a) =>
          `assembled "${a.pub.packageId}" (version ${a.pub.version}) export "${a.pub.exportName}"`,
      ),
    ].join('; ');
    throw new ContractError(
      `public-detail slot conflict in app "${app.id}": ${totalPublicDetails} exports have kind "public-detail" ` +
        `but each slot takes at most one — make an explicit choice in app.json. Selected: ${desc}`,
    );
  }
  if (assembledPublicPages.length > 0 && (publicPages === undefined || publicPages.length === 0)) {
    const list = assembledPublicPages
      .map(
        (a) =>
          `assembled "${a.pub.packageId}" (version ${a.pub.version}) export "${a.pub.exportName}"`,
      )
      .join('; ');
    throw new ContractError(
      `public-page selection conflict in app "${app.id}": ${assembledPublicPages.length} assembled export(s) have asRole "public-page" ` +
        `but app.json does not declare non-empty "publicPages": ${list}`,
    );
  }
  if (selection.clients.length > 1) {
    throw new ContractError(slotConflictMessage(app.id, 'client', selection.clients));
  }
  const totalHosts = selection.hosts.length + assembledHosts.length;
  if (totalHosts > 1) {
    const desc = [
      ...selection.hosts.map(
        (h) => `plugin "${h.ref.id}" (version ${h.ref.version}) export "${h.name}" -> ${redactHostPaths(h.entryAbs)}`,
      ),
      ...assembledHosts.map(
        (a) =>
          `assembled "${a.pub.packageId}" (version ${a.pub.version}) export "${a.pub.exportName}"`,
      ),
    ].join('; ');
    throw new ContractError(
      `host slot conflict in app "${app.id}": ${totalHosts} exports have kind "host" ` +
        `but each slot takes at most one — make an explicit choice in app.json. Selected: ${desc}`,
    );
  }

  const declaredHostInterfaceVersion = app.kernelTarget?.abi.hostInterfaceVersion;
  if (declaredHostInterfaceVersion !== undefined) {
    const selectedHosts = [
      ...selection.hosts.map((h) => ({
        origin: `plugin "${h.ref.id}" (version ${h.ref.version}) export "${h.name}"`,
        interfaceVersion: h.interfaceVersion ?? 1,
      })),
      ...assembledHosts.map((a) => ({
        origin: `assembled export "${publishedExportKey(a.pub.packageId, a.pub.version, a.pub.exportName)}"`,
        interfaceVersion: requireMaterializedHostInterfaceVersion(
          app.id,
          publishedExportKey(a.pub.packageId, a.pub.version, a.pub.exportName),
          a.pub.interfaceVersion,
        ),
      })),
    ];
    if (declaredHostInterfaceVersion === null && selectedHosts.length > 0) {
      throw new ContractError(
        `app "${app.id}": kernelTarget.abi.hostInterfaceVersion declares null (no host export) ` +
          `but the app selects a host export: ${selectedHosts.map((h) => h.origin).join('; ')}`,
      );
    }
    if (typeof declaredHostInterfaceVersion === 'number') {
      if (selectedHosts.length === 0) {
        throw new ContractError(
          `app "${app.id}": kernelTarget.abi.hostInterfaceVersion declares ${declaredHostInterfaceVersion} ` +
            `but no host export is selected (the lock would record hostInterfaceVersion null)`,
        );
      }
      for (const host of selectedHosts) {
        if (host.interfaceVersion !== declaredHostInterfaceVersion) {
          throw new ContractError(
            `app "${app.id}": export interface version drift: ${host.origin} resolves to interfaceVersion ` +
              `${host.interfaceVersion} but app.json kernelTarget.abi.hostInterfaceVersion is ` +
              `${declaredHostInterfaceVersion} (exact match required, never assemble with drift)`,
          );
        }
      }
    }
  }

  const totalViews = selection.views.length + assembledViews.length;
  if (totalViews > 0 && app.views === undefined) {
    const list = [
      ...selection.views.map(
        (v) => `plugin "${v.ref.id}" (version ${v.ref.version}) export "${v.name}"`,
      ),
      ...assembledViews.map(
        (a) =>
          `assembled "${a.pub.packageId}" (version ${a.pub.version}) export "${a.pub.exportName}"`,
      ),
    ].join('; ');
    throw new ContractError(
      `view slot conflict in app "${app.id}": ${totalViews} selected/assembled export(s) have kind "view" ` +
        `but app.json does not declare "views" (unresolved multi-view composition): ${list}`,
    );
  }

  if (app.views !== undefined) {
    if (selection.clients.length !== 1) {
      throw new ContractError(
        `app "${app.id}" declares "views" and therefore requires exactly 1 selected "client" export ` +
          `(got ${selection.clients.length})`,
      );
    }

    const pluginById = new Map(plugins.map((p) => [p.ref.id, p]));
    const referencedViews = new Set<string>();

    for (const item of app.views.items) {
      const plugin = pluginById.get(item.plugin);
      const selected = plugin?.exports.find((e) => e.name === item.export);
      const assembledView = assembledViews.find(
        (a) => a.pub.packageId === item.plugin && a.pub.exportName === item.export,
      );

      if (selected !== undefined && assembledView !== undefined) {
        throw new ContractError(
          `app "${app.id}" view "${item.id}": duplicate view "${item.plugin}" export "${item.export}" in both plugins and assembledExports`,
        );
      }
      if (selected !== undefined) {
        if (selected.kind !== 'view') {
          throw new ContractError(
            `app "${app.id}" view "${item.id}": plugin "${item.plugin}" (version ${plugin!.ref.version}) ` +
              `export "${item.export}" has kind "${selected.kind}", expected "view"`,
          );
        }
        referencedViews.add(`${item.plugin}\0${item.export}`);
        continue;
      }
      if (assembledView !== undefined) {
        if (assembledView.ref.viewId !== undefined && assembledView.ref.viewId !== item.id) {
          throw new ContractError(
            `app "${app.id}" view "${item.id}": assembledExport viewId "${assembledView.ref.viewId}" does not match`,
          );
        }
        if (
          assembledView.ref.viewLabel !== undefined &&
          assembledView.ref.viewLabel !== item.label
        ) {
          throw new ContractError(
            `app "${app.id}" view "${item.id}": assembledExport viewLabel "${assembledView.ref.viewLabel}" does not match "${item.label}"`,
          );
        }
        referencedViews.add(`${item.plugin}\0${item.export}`);
        continue;
      }

      if (plugin !== undefined) {
        const decl = ownProp(plugin.manifest.exports, item.export);
        if (decl !== undefined) {
          throw new ContractError(
            `app "${app.id}" view "${item.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) ` +
              `declares export "${item.export}" (kind "${decl.kind}"), but it is not selected in app.json`,
          );
        }
        throw new ContractError(
          `app "${app.id}" view "${item.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) ` +
            `does not declare export "${item.export}"`,
        );
      }
      throw new ContractError(
        `app "${app.id}" view "${item.id}": references plugin "${item.plugin}" export "${item.export}", ` +
          `which is not declared in app.json plugins or assembledExports`,
      );
    }

    for (const selected of selection.views) {
      if (!referencedViews.has(`${selected.ref.id}\0${selected.name}`)) {
        throw new ContractError(
          `app "${app.id}": selected view export "${selected.name}" of plugin "${selected.ref.id}" ` +
            `(version ${selected.ref.version}) is not referenced by any entry in app.views.items`,
        );
      }
    }
    for (const a of assembledViews) {
      if (!referencedViews.has(`${a.pub.packageId}\0${a.pub.exportName}`)) {
        throw new ContractError(
          `app "${app.id}": assembled view export "${a.pub.exportName}" of package "${a.pub.packageId}" ` +
            `(version ${a.pub.version}) is not referenced by any entry in app.views.items`,
        );
      }
    }
  }
}

function slotConflictMessage(appId: string, kind: ExportKind, selected: SelectedExport[]): string {
  const list = selected
    .map((s) => `plugin "${s.ref.id}" (version ${s.ref.version}) export "${s.name}" -> ${redactHostPaths(s.entryAbs)}`)
    .join('; ');
  return (
    `${kind} slot conflict in app "${appId}": ${selected.length} selected exports have kind "${kind}" ` +
    `but each slot takes exactly one — make an explicit choice in app.json. Selected: ${list}`
  );
}

function assertBuildTarget(target: unknown, caller: string): asserts target is BuildTarget {
  if (target !== 'workerd' && target !== 'device') {
    throw new ContractError(
      `${caller}: target must be "workerd" or "device", got ${JSON.stringify(target)}`,
    );
  }
}

function assertBuildOptions(opts: BuildOptions): void {
  if (typeof opts !== 'object' || opts === null) {
    throw new ContractError('buildApp: options must be an object');
  }
  if (opts.target !== undefined) {
    assertBuildTarget(opts.target, 'buildApp');
  }
  if (typeof opts.appJsonPath !== 'string' || opts.appJsonPath.length === 0) {
    throw new ContractError('buildApp: options.appJsonPath must be a non-empty string');
  }
  if (typeof opts.workDir !== 'string' || opts.workDir.length === 0) {
    throw new ContractError('buildApp: options.workDir must be a non-empty string');
  }
  if (typeof opts.pluginDirs !== 'object' || opts.pluginDirs === null || Array.isArray(opts.pluginDirs)) {
    throw new ContractError(
      'buildApp: options.pluginDirs must be an object mapping plugin id to plugin directory',
    );
  }
  if (opts.publishedExports !== undefined && !Array.isArray(opts.publishedExports)) {
    throw new ContractError('buildApp: options.publishedExports must be an array');
  }
  if (opts.sharedExternals !== undefined && !Array.isArray(opts.sharedExternals)) {
    throw new ContractError('buildApp: options.sharedExternals must be an array');
  }
  if (
    opts.hostProvidedExternals !== undefined &&
    (typeof opts.hostProvidedExternals !== 'object' ||
      opts.hostProvidedExternals === null ||
      Array.isArray(opts.hostProvidedExternals))
  ) {
    throw new ContractError(
      'buildApp: options.hostProvidedExternals must be a plain object mapping package specifiers to versions',
    );
  }
  if (opts.dshKernelBase !== undefined) {
    if (typeof opts.dshKernelBase !== 'object' || opts.dshKernelBase === null) {
      throw new ContractError('buildApp: options.dshKernelBase must be an object');
    }
    if (typeof opts.dshKernelBase.pin !== 'object' || opts.dshKernelBase.pin === null) {
      throw new ContractError('buildApp: options.dshKernelBase.pin must be an object');
    }
    if (!Buffer.isBuffer(opts.dshKernelBase.content)) {
      throw new ContractError('buildApp: options.dshKernelBase.content must be a Buffer');
    }
  }
}

function loadDefaultDshKernelBase(expected: DshKernelPin): { pin: DshKernelPin; content: Buffer } {
  const base = path.join(REPO_ROOT, 'vendor', 'dsh-kernel', expected.version, 'base.mjs');
  let content: Buffer;
  try {
    content = readFileSync(base);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ContractError(
      `buildApp: no options.dshKernelBase provided and the default vendored kernel at ${base} is unreadable: ${reason}`,
    );
  }
  return { pin: expected, content };
}

function verifyDshKernelBase(
  appId: string,
  expected: DshKernelPin,
  provided: { pin: DshKernelPin; content: Buffer } | undefined,
): DshKernelPin {
  if (provided === undefined) {
    throw new ContractError(
      `app "${appId}": app.json declares dshKernel (${expected.upstreamTag}) but options.dshKernelBase was not provided`,
    );
  }
  const { pin, content } = provided;
  if (
    pin.upstreamTag !== expected.upstreamTag ||
    pin.version !== expected.version ||
    pin.commit !== expected.commit ||
    pin.pluginInterfaceVersion !== expected.pluginInterfaceVersion ||
    pin.runtimeArtifactSha256 !== expected.runtimeArtifactSha256
  ) {
    throw new ContractError(
      `app "${appId}": options.dshKernelBase.pin does not match app.json dshKernel pin`,
    );
  }
  if (
    expected.sdkSha256 !== undefined &&
    pin.sdkSha256 !== undefined &&
    pin.sdkSha256 !== expected.sdkSha256
  ) {
    throw new ContractError(
      `app "${appId}": options.dshKernelBase.pin.sdkSha256 (${pin.sdkSha256}) does not match app.json (${expected.sdkSha256})`,
    );
  }
  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === expected.runtimeArtifactSha256) {
    throw new ContractError(
      `app "${appId}": dshKernelBase.pin.sdkSha256 cannot equal runtimeArtifactSha256`,
    );
  }
  const actualDigest = digestOf(content);
  if (actualDigest !== expected.runtimeArtifactSha256) {
    throw new ContractError(
      `app "${appId}": dshKernelBase content digest (${actualDigest}) does not match app.dshKernel.runtimeArtifactSha256 (${expected.runtimeArtifactSha256})`,
    );
  }
  return { ...expected };
}

async function readJsonFile(file: string, what: string): Promise<unknown> {
  const text = await readFileOrContractError(file, `cannot read ${what}`);
  return parseJsonText(text, file, what);
}

interface PluginManifestFallback {
  readonly manifest?: PluginManifest;
  readonly allowPackageAdapter: boolean;
}

async function readPluginManifest(
  pluginDir: string,
  where: string,
  fallback: PluginManifestFallback,
): Promise<PluginManifest> {
  const manifestPath = path.join(pluginDir, 'plugin.json');
  let manifestText: string;
  try {
    manifestText = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if (!isEnoent(error)) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ContractError(redactHostPaths(`${where}: cannot read plugin manifest at ${manifestPath}: ${reason}`));
    }
    if (fallback.manifest !== undefined) return fallback.manifest;
    if (!fallback.allowPackageAdapter) {
      throw new ContractError(redactHostPaths(`${where}: cannot read plugin manifest at ${manifestPath}`));
    }
    const validated = await validatePluginDirDualNamespaces(
      { 'dual-namespace-adapter': pluginDir },
      `${where}.dualNamespace`,
    );
    const derived = validated.manifests.get('dual-namespace-adapter');
    if (derived === undefined) {
      throw new ContractError(
        redactHostPaths(`${where}: package.json does not declare explicit dsh.exports or aiapp.exports`),
      );
    }
    return derived;
  }
  return parsePluginManifest(
    parseJsonText(manifestText, manifestPath, `plugin manifest for ${where}`),
  );
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && Reflect.get(error, 'code') === 'ENOENT';
}

async function readFileOrContractError(file: string, intro: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ContractError(redactHostPaths(`${intro} at ${file}: ${reason}`));
  }
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

/**
 * Kernel version: the version field of the repository root package.json,
 * located relative to this module's own file so the value never depends on
 * the process cwd.
 */
async function readKernelVersion(): Promise<string> {
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  const pkg = await readJsonFile(pkgPath, 'kernel package.json').catch(() => undefined);
  const version = isPlainRecord(pkg) ? pkg['version'] : undefined;
  if (typeof version !== 'string' || version.length === 0) {
    throw new ContractError(`cannot determine kernel version: ${pkgPath} has no version field`);
  }
  return version;
}

function hexOf(digest: Digest): string {
  return digest.slice(DIGEST_PREFIX.length);
}
