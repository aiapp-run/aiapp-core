/**
 * Dual-namespace package.json contract: `package.json#dsh` (DSH runtime) +
 * `package.json#aiapp` (`phase: 'build'` build/edge delivery capabilities).
 *
 * Enforces the strict boundary that a `phase: 'build'` plugin (e.g. static
 * HTML skeleton compiler, `publicPages`, `devProfile`, `env.LOADER`) must
 * never declare or enter DSH runtime `dsh.bundle.patch` / `cordis.patch.yml`.
 */
import { ContractError } from './errors.js';
import {
  normalizeSharedExternalSpecifier,
  parseManifestPackageId,
} from './plugin-manifest.js';
import { parsePluginManifest } from './parse.js';
import type { ExecutionTarget, PluginExportDecl, PluginManifest, RenderMode } from './types.js';
import {
  expectAllowedEgressList,
  expectArray,
  expectBoolean,
  expectCanonicalRelativePath,
  expectExecutionTarget,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectRenderMode,
  expectRequiredServicesList,
  expectSafePluginEntry,
  expectUniqueStringList,
  expectPattern,
  fmt,
  VERSION_PATTERN,
} from './validate.js';

export interface DshBundleManifest {
  platforms?: string[];
  patch: string | string[];
  listedByDefault?: boolean;
}

export interface DshProfileManifest {
  bundles?: string[];
}

export interface DshClientManifest {
  platform: string;
  inject?: string[];
  immediately?: boolean;
  external?: string[];
}

export interface DshPackageNamespace {
  manifestVersion?: 1;
  bundle?: DshBundleManifest;
  profile?: DshProfileManifest;
  client?: DshClientManifest;
  /** Explicit runtime exports used to derive the canonical PluginManifest. */
  exports?: Record<string, PluginExportDecl>;
  /** Package-wide host-provided runtime module specifiers. */
  sharedExternals?: string[];
}

export const AIAPP_BUILD_CAPABILITIES = [
  'staticHtml',
  'publicPages',
  'devProfile',
  'envLoader',
] as const;

export type AiappBuildCapability = (typeof AIAPP_BUILD_CAPABILITIES)[number];

const AIAPP_BUILD_CAPABILITY_SET: ReadonlySet<string> = new Set(AIAPP_BUILD_CAPABILITIES);

export interface AiappBuildNamespace {
  phase: 'build';
  kind?: string;
  render?: RenderMode;
  executionTarget?: ExecutionTarget;
  allowedEgress?: string[];
  requiredServices?: string[];
  staticHtml?: boolean;
  publicPages?: boolean;
  devProfile?: boolean;
  envLoader?: boolean;
  capabilities?: AiappBuildCapability[];
  /** Explicit static HTML exports used to derive the canonical PluginManifest. */
  exports?: Record<string, PluginExportDecl>;
}

export type DshDualNamespaceKind = 'dsh-runtime' | 'aiapp-build' | 'dual-namespace';

export interface ParsedDualNamespacePackage {
  name: string;
  version: string;
  kind: DshDualNamespaceKind;
  dsh?: DshPackageNamespace;
  aiapp?: AiappBuildNamespace;
  manifest?: PluginManifest;
}

const DSH_IDENTIFIER_FORBIDDEN_RE = /[\s\x00-\x1f\x7f]/;

function expectSafePackageIdentifier(value: unknown, where: string): string {
  const s = expectNonEmptyString(value, where);
  if (DSH_IDENTIFIER_FORBIDDEN_RE.test(s)) {
    throw new ContractError(
      `${where}: identifier must not contain whitespace or control characters (got ${JSON.stringify(s)})`,
    );
  }
  return s;
}

function expectRelativePackagePath(value: unknown, where: string): string {
  const s = expectNonEmptyString(value, where);
  return s.startsWith('./')
    ? expectSafePluginEntry(s, where)
    : expectCanonicalRelativePath(s, where);
}

function parseNamespaceExports(raw: unknown, where: string): Record<string, PluginExportDecl> {
  try {
    return parsePluginManifest({
      schemaVersion: 1,
      id: 'dual-namespace-export-validation',
      version: '1.0.0',
      exports: raw,
    }).exports;
  } catch (error) {
    if (error instanceof ContractError) throw new ContractError(`${where}: ${error.message}`);
    throw error;
  }
}

function parseNamespaceSharedExternals(raw: unknown, where: string): string[] {
  const values = expectArray(raw, where);
  const seen = new Set<string>();
  const externals: string[] = [];
  for (const [index, value] of values.entries()) {
    const specifier = normalizeSharedExternalSpecifier(value, `${where}[${index}]`);
    if (seen.has(specifier)) {
      throw new ContractError(`${where}[${index}]: duplicate sharedExternal specifier ${JSON.stringify(specifier)}`);
    }
    seen.add(specifier);
    externals.push(specifier);
  }
  return externals;
}

function parseDshBundle(raw: unknown, where: string): DshBundleManifest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, ['platforms', 'patch', 'listedByDefault']);

  if (obj['patch'] === undefined) {
    throw new ContractError(`${where}.patch: required field missing`);
  }

  let patch: string | string[];
  if (typeof obj['patch'] === 'string') {
    patch = expectRelativePackagePath(obj['patch'], `${where}.patch`);
  } else if (Array.isArray(obj['patch'])) {
    const arr = expectArray(obj['patch'], `${where}.patch`);
    if (arr.length === 0) {
      throw new ContractError(`${where}.patch: must be a non-empty array of patch paths`);
    }
    const seen = new Set<string>();
    patch = arr.map((item, idx) => {
      const normalized = expectRelativePackagePath(item, `${where}.patch[${idx}]`);
      if (seen.has(normalized)) {
        throw new ContractError(
          `${where}.patch[${idx}]: duplicate patch path ${JSON.stringify(normalized)}`,
        );
      }
      seen.add(normalized);
      return normalized;
    });
  } else {
    throw new ContractError(`${where}.patch: expected string or string[], got ${fmt(obj['patch'])}`);
  }

  const out: DshBundleManifest = { patch };
  if (obj['platforms'] !== undefined) {
    out.platforms = expectUniqueStringList(obj['platforms'], `${where}.platforms`);
  }
  if (obj['listedByDefault'] !== undefined) {
    out.listedByDefault = expectBoolean(obj['listedByDefault'], `${where}.listedByDefault`);
  }
  return out;
}

function parseDshProfile(raw: unknown, where: string): DshProfileManifest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, ['bundles']);

  const out: DshProfileManifest = {};
  if (obj['bundles'] !== undefined) {
    const arr = expectArray(obj['bundles'], `${where}.bundles`);
    const seen = new Set<string>();
    const bundles: string[] = [];
    for (const [idx, item] of arr.entries()) {
      const name = expectSafePackageIdentifier(item, `${where}.bundles[${idx}]`);
      if (seen.has(name)) {
        throw new ContractError(`${where}.bundles[${idx}]: duplicate bundle ${JSON.stringify(name)}`);
      }
      seen.add(name);
      bundles.push(name);
    }
    out.bundles = bundles;
  }
  return out;
}

function parseDshClient(raw: unknown, where: string): DshClientManifest {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, ['platform', 'inject', 'immediately', 'external']);

  const platform = expectNonEmptyString(obj['platform'], `${where}.platform`);
  const out: DshClientManifest = { platform };

  if (obj['inject'] !== undefined) {
    out.inject = expectUniqueStringList(obj['inject'], `${where}.inject`);
  }
  if (obj['immediately'] !== undefined) {
    out.immediately = expectBoolean(obj['immediately'], `${where}.immediately`);
  }
  if (obj['external'] !== undefined) {
    out.external = expectUniqueStringList(obj['external'], `${where}.external`);
  }
  return out;
}

/** Parses and validates `package.json#dsh`. */
export function parseDshPackageNamespace(raw: unknown, where = 'package.json.dsh'): DshPackageNamespace {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, [
    'manifestVersion',
    'bundle',
    'profile',
    'client',
    'exports',
    'sharedExternals',
  ]);

  const out: DshPackageNamespace = {};
  if (obj['manifestVersion'] !== undefined) {
    if (obj['manifestVersion'] !== 1) {
      throw new ContractError(`${where}.manifestVersion: expected 1, got ${fmt(obj['manifestVersion'])}`);
    }
    out.manifestVersion = 1;
  }
  if (obj['bundle'] !== undefined) {
    out.bundle = parseDshBundle(obj['bundle'], `${where}.bundle`);
  }
  if (obj['profile'] !== undefined) {
    out.profile = parseDshProfile(obj['profile'], `${where}.profile`);
  }
  if (obj['client'] !== undefined) {
    out.client = parseDshClient(obj['client'], `${where}.client`);
  }
  if (obj['exports'] !== undefined) {
    const exports = parseNamespaceExports(obj['exports'], `${where}.exports`);
    for (const [name, decl] of Object.entries(exports)) {
      if (decl.kind === 'shell' || decl.kind === 'public-detail') {
        throw new ContractError(
          `${where}.exports[${JSON.stringify(name)}].kind: DSH exports must be runtime exports`,
        );
      }
    }
    out.exports = exports;
  }
  if (obj['sharedExternals'] !== undefined) {
    out.sharedExternals = parseNamespaceSharedExternals(
      obj['sharedExternals'],
      `${where}.sharedExternals`,
    );
  }
  return out;
}

function isAiappBuildCapability(value: string): value is AiappBuildCapability {
  return AIAPP_BUILD_CAPABILITY_SET.has(value);
}

/** Parses and validates `package.json#aiapp` (`phase: 'build'`). */
export function parseAiappBuildNamespace(raw: unknown, where = 'package.json.aiapp'): AiappBuildNamespace {
  const obj = expectObject(raw, where);
  expectKnownFields(obj, where, [
    'phase',
    'kind',
    'render',
    'executionTarget',
    'allowedEgress',
    'requiredServices',
    'staticHtml',
    'publicPages',
    'devProfile',
    'envLoader',
    'capabilities',
    'exports',
  ]);

  if (obj['phase'] !== 'build') {
    throw new ContractError(`${where}.phase: expected "build", got ${fmt(obj['phase'])}`);
  }

  const out: AiappBuildNamespace = { phase: 'build' };
  if (obj['kind'] !== undefined) {
    out.kind = expectNonEmptyString(obj['kind'], `${where}.kind`);
  }
  if (obj['render'] !== undefined) {
    out.render = expectRenderMode(obj['render'], `${where}.render`);
  }
  if (obj['executionTarget'] !== undefined) {
    out.executionTarget = expectExecutionTarget(obj['executionTarget'], `${where}.executionTarget`);
  }
  if (obj['allowedEgress'] !== undefined) {
    out.allowedEgress = expectAllowedEgressList(obj['allowedEgress'], `${where}.allowedEgress`);
  }
  if (obj['requiredServices'] !== undefined) {
    out.requiredServices = expectRequiredServicesList(
      obj['requiredServices'],
      `${where}.requiredServices`,
    );
  }
  if (obj['staticHtml'] !== undefined) {
    out.staticHtml = expectBoolean(obj['staticHtml'], `${where}.staticHtml`);
  }
  if (obj['publicPages'] !== undefined) {
    out.publicPages = expectBoolean(obj['publicPages'], `${where}.publicPages`);
  }
  if (obj['devProfile'] !== undefined) {
    out.devProfile = expectBoolean(obj['devProfile'], `${where}.devProfile`);
  }
  if (obj['envLoader'] !== undefined) {
    out.envLoader = expectBoolean(obj['envLoader'], `${where}.envLoader`);
  }
  if (obj['capabilities'] !== undefined) {
    const rawCaps = expectUniqueStringList(obj['capabilities'], `${where}.capabilities`);
    const caps: AiappBuildCapability[] = [];
    for (const [idx, cap] of rawCaps.entries()) {
      if (!isAiappBuildCapability(cap)) {
        throw new ContractError(
          `${where}.capabilities[${idx}]: unknown capability ${JSON.stringify(cap)} ` +
            `(allowed: ${AIAPP_BUILD_CAPABILITIES.join(', ')})`,
        );
      }
      caps.push(cap);
    }
    out.capabilities = caps;
  }
  if (obj['exports'] !== undefined) {
    const exports = parseNamespaceExports(obj['exports'], `${where}.exports`);
    for (const [name, decl] of Object.entries(exports)) {
      if (decl.kind !== 'shell' && decl.kind !== 'public-detail') {
        throw new ContractError(
          `${where}.exports[${JSON.stringify(name)}].kind: aiapp build exports must be static HTML`,
        );
      }
      if (decl.kind === 'shell' && out.staticHtml !== true) {
        throw new ContractError(
          `${where}.exports[${JSON.stringify(name)}]: shell export requires staticHtml: true`,
        );
      }
      if (decl.kind === 'public-detail' && out.publicPages !== true) {
        throw new ContractError(
          `${where}.exports[${JSON.stringify(name)}]: public-detail export requires publicPages: true`,
        );
      }
    }
    out.exports = exports;
  }
  return out;
}

/**
 * Refuses any `phase: 'build'` plugin that declares `dsh.bundle` (including
 * `dsh.bundle.patch` / `cordis.patch.yml`) so build-time compilers cannot enter
 * the DSH runtime bundle loader.
 */
export function assertNoBuildPluginInDshRuntime(
  pkg: Pick<ParsedDualNamespacePackage, 'name' | 'dsh' | 'aiapp'>,
  where = 'package.json',
): void {
  if (pkg.aiapp?.phase === 'build' && (pkg.dsh?.bundle !== undefined || pkg.dsh?.profile !== undefined)) {
    throw new ContractError(
      `${where}: package ${JSON.stringify(pkg.name)} with aiapp.phase="build" must not declare dsh.bundle or dsh.profile or enter DSH runtime cordis.patch.yml`,
    );
  }
}

/**
 * Refuses any DSH runtime profile bundle list entry that references a
 * `phase: 'build'` package.
 */
export function assertDshProfileExcludesBuildPlugins(
  profilePkg: Pick<ParsedDualNamespacePackage, 'name' | 'dsh'>,
  catalogByName: ReadonlyMap<string, ParsedDualNamespacePackage>,
  where = 'package.json.dsh.profile.bundles',
): void {
  const bundles = profilePkg.dsh?.profile?.bundles;
  if (!bundles) return;
  for (const [idx, bundleName] of bundles.entries()) {
    const target = catalogByName.get(bundleName);
    if (target?.aiapp?.phase === 'build') {
      throw new ContractError(
        `${where}[${idx}]: DSH runtime profile ${JSON.stringify(profilePkg.name)} must not include build-phase package ${JSON.stringify(bundleName)}`,
      );
    }
  }
}

/**
 * Parses a package.json document carrying `dsh`, `aiapp`, or both namespaces,
 * enforcing prototype-pollution and build-vs-runtime isolation invariants.
 */
export function parseDshDualNamespacePackage(
  raw: unknown,
  where = 'package.json',
): ParsedDualNamespacePackage {
  const obj = expectObject(raw, where);
  const name = expectSafePackageIdentifier(obj['name'], `${where}.name`);
  const version = expectNonEmptyString(obj['version'], `${where}.version`);

  const hasDsh = obj['dsh'] !== undefined;
  const hasAiapp = obj['aiapp'] !== undefined;
  if (!hasDsh && !hasAiapp) {
    throw new ContractError(`${where}: expected at least one of "dsh" or "aiapp" namespaces`);
  }

  const dsh = hasDsh ? parseDshPackageNamespace(obj['dsh'], `${where}.dsh`) : undefined;
  const aiapp = hasAiapp ? parseAiappBuildNamespace(obj['aiapp'], `${where}.aiapp`) : undefined;

  const kind: DshDualNamespaceKind =
    dsh && aiapp ? 'dual-namespace' : dsh ? 'dsh-runtime' : 'aiapp-build';

  const parsed: ParsedDualNamespacePackage = { name, version, kind };
  if (dsh !== undefined) parsed.dsh = dsh;
  if (aiapp !== undefined) parsed.aiapp = aiapp;

  const namespaceExports = [dsh?.exports, aiapp?.exports].filter(
    (exports): exports is Record<string, PluginExportDecl> => exports !== undefined,
  );
  if (namespaceExports.length > 0) {
    const exports: Record<string, PluginExportDecl> = {};
    for (const namespace of namespaceExports) {
      for (const [exportName, declaration] of Object.entries(namespace)) {
        if (Object.hasOwn(exports, exportName)) {
          throw new ContractError(
            `${where}: duplicate export name ${JSON.stringify(exportName)} across namespaces`,
          );
        }
        exports[exportName] = declaration;
      }
    }

    if (dsh?.client?.external !== undefined && dsh.client.external.length > 0) {
      const clientDeclaration = exports['client'];
      if (clientDeclaration === undefined || clientDeclaration.kind !== 'client') {
        throw new ContractError(`${where}.dsh.client.external requires a dsh.exports.client client export`);
      }
      const clientSharedExternals = new Set([
        ...(clientDeclaration.sharedExternals ?? []),
        ...parseNamespaceSharedExternals(dsh.client.external, `${where}.dsh.client.external`),
      ]);
      exports['client'] = {
        ...clientDeclaration,
        sharedExternals: [...clientSharedExternals],
      };
    }

    const orderedExports: Record<string, PluginExportDecl> = {};
    for (const [exportName, declaration] of Object.entries(exports).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )) {
      orderedExports[exportName] = declaration;
    }

    parsed.manifest = {
      schemaVersion: 1,
      id: parseManifestPackageId(name, `${where}.name`),
      version: expectPattern(
        version,
        `${where}.version`,
        VERSION_PATTERN,
        'a semver version like "1.2.3" with optional "-prerelease"',
      ),
      exports: orderedExports,
      ...(dsh?.sharedExternals !== undefined ? { sharedExternals: dsh.sharedExternals } : {}),
      ...(aiapp?.requiredServices !== undefined ? { requiredServices: aiapp.requiredServices } : {}),
      ...(aiapp?.allowedEgress !== undefined ? { allowedEgress: aiapp.allowedEgress } : {}),
    };
  }

  assertNoBuildPluginInDshRuntime(parsed, where);
  return parsed;
}

/** Derives a validated canonical PluginManifest from explicit namespace exports. */
export function derivePluginManifestFromDualNamespacePackage(
  raw: unknown,
  where = 'package.json',
): PluginManifest {
  const parsed = parseDshDualNamespacePackage(raw, where);
  if (parsed.manifest === undefined) {
    throw new ContractError(`${where}: dsh.exports or aiapp.exports is required for manifest derivation`);
  }
  return parsed.manifest;
}
