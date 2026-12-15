/**
 * Validators for the three on-disk contract documents.
 *
 * All three functions accept unknown input (e.g. freshly JSON.parse'd data),
 * validate it strictly, and return the typed shape. They never mutate or
 * silently repair the input; any violation throws a ContractError whose
 * message names the field path and the offending value.
 */
import { ContractError } from './errors.js';
import { negotiateManifestSchemaVersion } from './compat.js';
import {
  classifyCompositionLock,
  parseAppKernelTargetDecl,
  parseKernelIdentity,
} from './kernel.js';
import {
  normalizeSharedExternalSpecifier,
  parseManifestPackageId,
} from './plugin-manifest.js';
import { assertExactVersionMatch } from './versioning.js';
import {
  COMMIT_SHA1_DESCRIPTION,
  COMMIT_SHA1_PATTERN,
  DIGEST_DESCRIPTION,
  DIGEST_PATTERN,
  ID_PATTERN,
  MAX_ALLOWED_EGRESS,
  MAX_PUBLIC_PAGES,
  MAX_REQUIRED_SERVICES,
  PUBLIC_PAGE_RESERVED_PATHS,
  PUBLIC_PAGE_RESERVED_PREFIXES,
  PUBLIC_PAGE_ROLE_PREFIX,
  SERVICE_ALIAS_PATTERN,
  VERSION_PATTERN,
  VIEW_ID_PATTERN,
  expectAdmittedOriginList,
  expectAllowedEgressList,
  expectArray,
  expectBoolean,
  expectComposableTrustTier,
  expectExecutionTarget,
  expectKnownFields,
  expectNonEmptyString,
  expectNonNegativeInt,
  expectObject,
  expectPattern,
  expectPositiveSafeInt,
  expectPublicPagePath,
  expectRenderMode,
  expectRequiredServicesList,
  expectSafePluginEntry,
  expectServiceSideEffect,
  expectUniqueStringList,
  fmt,
  isCanonicalRelativePath,
  isValidPublicPagePath,
  resolveOriginAdmission,
} from './validate.js';
import type { ServiceBillingPolicy } from './billing.js';
import type {
  AppAssembledExportRef,
  AppDeclaration,
  AppPluginRef,
  AppPublicPageDecl,
  AppServiceRef,
  AppViewDecl,
  AppViewsDecl,
  ArtifactRecord,
  BuildInfo,
  CompositionLock,
  CompositionLockExportDep,
  CompositionLockPublicPage,
  CompositionLockViewItem,
  CompositionLockViews,
  Digest,
  DshKernelPin,
  ExportDependencyDecl,
  ExportKind,
  KernelIdentityValidationOptions,
  ParsedCompositionLockWithClassification,
  PluginExportDecl,
  PluginManifest,
  SelectedPublicDetailExport,
  SelectedPublicPageExport,
  ServiceSideEffect,
} from './types.js';

export {
  MAX_ALLOWED_EGRESS,
  MAX_PUBLIC_PAGES,
  MAX_REQUIRED_SERVICES,
  PUBLIC_PAGE_RESERVED_PATHS,
  PUBLIC_PAGE_RESERVED_PREFIXES,
  PUBLIC_PAGE_ROLE_PREFIX,
  SERVICE_ALIAS_PATTERN,
  isValidPublicPagePath,
};

const ID_DESCRIPTION = 'an id matching /^[a-z][a-z0-9-]*$/ (lowercase letters, digits, hyphens; starts with a letter)';
const VIEW_ID_DESCRIPTION =
  'a view id matching /^[a-z0-9][a-z0-9_-]*$/ (lowercase letters, digits, underscores, hyphens; starts with a letter or digit)';
const VERSION_DESCRIPTION = 'a semver version like "1.2.3" with optional "-prerelease"';
const VIEW_ROLE_PREFIX = 'view-module:';
const KERNEL_MODULE_ROLE_PREFIX = 'kernel-module:';

const PLUGIN_MANIFEST_ROOT_FIELDS: readonly string[] = [
  'schemaVersion',
  'id',
  'version',
  'exports',
  'sharedExternals',
  'requiredServices',
  'allowedEgress',
  'trustTier',
];
const PLUGIN_EXPORT_DECL_FIELDS: readonly string[] = [
  'kind',
  'entry',
  'interfaceVersion',
  'sideEffect',
  'dependencies',
  'sharedExternals',
  'requiredServices',
  'allowedEgress',
];
const APP_DECLARATION_ROOT_FIELDS: readonly string[] = [
  'schemaVersion',
  'id',
  'name',
  'environment',
  'domains',
  'render',
  'executionTarget',
  'allowedEgress',
  'requiredServices',
  'plugins',
  'views',
  'publicPages',
  'assembledExports',
  'serviceRefs',
  'dshKernel',
  'kernelTarget',
];

/**
 * Parse and validate a canonical author-chosen public page path (e.g.
 * `"/guide/start"`). Throws `ContractError` on reserved built-in paths,
 * illegal segments, or non-canonical forms; never silently rewrites input.
 */
export function parsePublicPagePath(value: unknown, where = 'publicPage.path'): string {
  return expectPublicPagePath(value, where);
}

/**
 * Build the deterministic `CompositionLock.artifacts` role string
 * (`public-page:<normalized-path>`) for a validated public page path.
 */
export function publicPageArtifactRole(pagePath: string): `public-page:${string}` {
  const validated = expectPublicPagePath(pagePath, 'publicPage.path');
  return `${PUBLIC_PAGE_ROLE_PREFIX}${validated}`;
}

function isExportKind(value: unknown): value is ExportKind {
  return (
    value === 'shell' ||
    value === 'public-detail' ||
    value === 'client' ||
    value === 'host' ||
    value === 'view' ||
    value === 'library'
  );
}

function isArtifactRole(value: unknown): value is ArtifactRecord['role'] {
  if (
    value === 'shell-source' ||
    value === 'index-html' ||
    value === 'public-detail' ||
    value === 'client-script' ||
    value === 'host-module' ||
    value === 'dsh-kernel-base' ||
    value === 'dsh-kernel-upstream'
  ) {
    return true;
  }
  if (typeof value === 'string' && value.startsWith(PUBLIC_PAGE_ROLE_PREFIX)) {
    return isValidPublicPagePath(value.slice(PUBLIC_PAGE_ROLE_PREFIX.length));
  }
  if (typeof value === 'string' && value.startsWith(VIEW_ROLE_PREFIX)) {
    return VIEW_ID_PATTERN.test(value.slice(VIEW_ROLE_PREFIX.length));
  }
  if (typeof value === 'string' && value.startsWith(KERNEL_MODULE_ROLE_PREFIX)) {
    return isCanonicalRelativePath(value.slice(KERNEL_MODULE_ROLE_PREFIX.length), {
      forbidDevLocks: true,
    });
  }
  return false;
}

function expectSchemaVersion(
  value: unknown,
  where: 'plugin.json' | 'app.json' | 'composition-lock' | 'build-info',
): void {
  negotiateManifestSchemaVersion(where, value, where);
}

function parseManifestSharedExternals(input: unknown, where: string): string[] {
  const arr = expectArray(input, where);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [index, raw] of arr.entries()) {
    const spec = normalizeSharedExternalSpecifier(raw, `${where}[${index}]`);
    if (seen.has(spec)) {
      throw new ContractError(
        `${where}[${index}]: duplicate sharedExternal specifier ${JSON.stringify(spec)} (entries must be unique)`,
      );
    }
    seen.add(spec);
    out.push(spec);
  }
  return out;
}

/** Parse and validate a `plugin.json` document. */
export function parsePluginManifest(input: unknown): PluginManifest {
  const root = expectObject(input, 'plugin.json');
  expectKnownFields(root, 'plugin.json', PLUGIN_MANIFEST_ROOT_FIELDS);
  expectSchemaVersion(root.schemaVersion, 'plugin.json');
  const id = parseManifestPackageId(root.id, 'plugin.json.id');
  const version = expectPattern(root.version, 'plugin.json.version', VERSION_PATTERN, VERSION_DESCRIPTION);
  const manifestSharedExternals =
    root.sharedExternals === undefined
      ? undefined
      : parseManifestSharedExternals(root.sharedExternals, 'plugin.json.sharedExternals');
  const manifestRequiredServices =
    root.requiredServices === undefined
      ? undefined
      : expectRequiredServicesList(root.requiredServices, 'plugin.json.requiredServices');
  const manifestAllowedEgress =
    root.allowedEgress === undefined
      ? undefined
      : expectAllowedEgressList(root.allowedEgress, 'plugin.json.allowedEgress');
  const manifestTrustTier =
    root.trustTier === undefined
      ? undefined
      : expectComposableTrustTier(root.trustTier, 'plugin.json.trustTier');

  const exportsRaw = expectObject(root.exports, 'plugin.json.exports');
  const names = Object.getOwnPropertyNames(exportsRaw);
  if (names.length === 0) {
    throw new ContractError('plugin.json.exports: must be a non-empty object');
  }
  const exports: Record<string, PluginExportDecl> = {};
  for (const name of names) {
    if (name.length === 0) {
      throw new ContractError('plugin.json.exports: export names must be non-empty strings');
    }
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
      throw new ContractError(`plugin.json.exports: forbidden export name ${JSON.stringify(name)}`);
    }
    const where = `plugin.json.exports["${name}"]`;
    const declRaw = expectObject(exportsRaw[name], where);
    expectKnownFields(declRaw, where, PLUGIN_EXPORT_DECL_FIELDS);
    if (!isExportKind(declRaw.kind)) {
      throw new ContractError(
        `${where}.kind: expected one of "shell" | "public-detail" | "client" | "host" | "view" | "library", got ${fmt(declRaw.kind)}`,
      );
    }
    const entry = expectSafePluginEntry(declRaw.entry, `${where}.entry`);
    let interfaceVersion: number | undefined;
    if (declRaw.interfaceVersion !== undefined) {
      if (declRaw.kind !== 'host') {
        throw new ContractError(
          `${where}.interfaceVersion: only allowed when kind is "host", got kind ${fmt(declRaw.kind)}`,
        );
      }
      interfaceVersion = expectPositiveSafeInt(declRaw.interfaceVersion, `${where}.interfaceVersion`);
    }
    let sideEffect: ServiceSideEffect | undefined;
    if (declRaw.sideEffect !== undefined) {
      if (declRaw.kind !== 'host') {
        throw new ContractError(
          `${where}.sideEffect: only allowed when kind is "host", got kind ${fmt(declRaw.kind)}`,
        );
      }
      sideEffect = expectServiceSideEffect(declRaw.sideEffect, `${where}.sideEffect`);
    }
    const dependencies =
      declRaw.dependencies === undefined
        ? undefined
        : parseExportDependencies(declRaw.dependencies, `${where}.dependencies`);
    let sharedExternals: string[] | undefined;
    if (declRaw.sharedExternals !== undefined) {
      if (declRaw.kind === 'shell' || declRaw.kind === 'public-detail') {
        throw new ContractError(
          `${where}.sharedExternals: static HTML export kind ${fmt(declRaw.kind)} cannot declare sharedExternals`,
        );
      }
      sharedExternals = parseManifestSharedExternals(
        declRaw.sharedExternals,
        `${where}.sharedExternals`,
      );
    }
    let requiredServices: string[] | undefined;
    if (declRaw.requiredServices !== undefined) {
      if (declRaw.kind === 'shell' || declRaw.kind === 'public-detail') {
        throw new ContractError(
          `${where}.requiredServices: static HTML export kind ${fmt(declRaw.kind)} cannot declare requiredServices`,
        );
      }
      requiredServices = expectRequiredServicesList(
        declRaw.requiredServices,
        `${where}.requiredServices`,
      );
    }
    let allowedEgress: string[] | undefined;
    if (declRaw.allowedEgress !== undefined) {
      if (declRaw.kind === 'shell' || declRaw.kind === 'public-detail') {
        throw new ContractError(
          `${where}.allowedEgress: static HTML export kind ${fmt(declRaw.kind)} cannot declare allowedEgress`,
        );
      }
      allowedEgress = expectAllowedEgressList(
        declRaw.allowedEgress,
        `${where}.allowedEgress`,
      );
    }
    exports[name] = {
      kind: declRaw.kind,
      entry,
      ...(interfaceVersion !== undefined ? { interfaceVersion } : {}),
      ...(sideEffect !== undefined ? { sideEffect } : {}),
      ...(dependencies !== undefined ? { dependencies } : {}),
      ...(sharedExternals !== undefined ? { sharedExternals } : {}),
      ...(requiredServices !== undefined ? { requiredServices } : {}),
      ...(allowedEgress !== undefined ? { allowedEgress } : {}),
    };
  }
  return {
    schemaVersion: 1,
    id,
    version,
    exports,
    ...(manifestSharedExternals !== undefined ? { sharedExternals: manifestSharedExternals } : {}),
    ...(manifestRequiredServices !== undefined ? { requiredServices: manifestRequiredServices } : {}),
    ...(manifestAllowedEgress !== undefined ? { allowedEgress: manifestAllowedEgress } : {}),
    ...(manifestTrustTier !== undefined ? { trustTier: manifestTrustTier } : {}),
  };
}

/** Parse and validate an `app.json` document. */
export function parseAppDeclaration(
  input: unknown,
  options?: KernelIdentityValidationOptions,
): AppDeclaration {
  const root = expectObject(input, 'app.json');
  expectKnownFields(root, 'app.json', APP_DECLARATION_ROOT_FIELDS);
  expectSchemaVersion(root.schemaVersion, 'app.json');
  const id = expectPattern(root.id, 'app.json.id', ID_PATTERN, ID_DESCRIPTION);
  const name = expectNonEmptyString(root.name, 'app.json.name');
  if (root.environment !== 'local') {
    throw new ContractError(`app.json.environment: expected "local", got ${fmt(root.environment)}`);
  }
  const domains = expectAdmittedOriginList(
    root.domains,
    'app.json.domains',
    resolveOriginAdmission(options),
  );

  const assembledExports =
    root.assembledExports === undefined
      ? undefined
      : parseAssembledExports(root.assembledExports, 'app.json.assembledExports');
  const serviceRefs =
    root.serviceRefs === undefined
      ? undefined
      : parseServiceRefs(root.serviceRefs, 'app.json.serviceRefs');
  const render =
    root.render === undefined ? undefined : expectRenderMode(root.render, 'app.json.render');
  const executionTarget =
    root.executionTarget === undefined
      ? undefined
      : expectExecutionTarget(root.executionTarget, 'app.json.executionTarget');
  const allowedEgress =
    root.allowedEgress === undefined
      ? undefined
      : expectAllowedEgressList(root.allowedEgress, 'app.json.allowedEgress');
  const requiredServices =
    root.requiredServices === undefined
      ? undefined
      : expectRequiredServicesList(root.requiredServices, 'app.json.requiredServices');

  if (requiredServices !== undefined && requiredServices.length > 0) {
    const boundAliases = new Set((serviceRefs ?? []).map((ref) => ref.alias));
    for (const alias of requiredServices) {
      if (!boundAliases.has(alias)) {
        throw new ContractError(
          `app.json.requiredServices: required service ${JSON.stringify(alias)} is not bound in app.json.serviceRefs`,
        );
      }
    }
  }

  const pluginsRaw = expectArray(root.plugins, 'app.json.plugins');
  const hasAssembledShell = assembledExports?.some((e) => e.asRole === 'shell') ?? false;
  if (pluginsRaw.length === 0 && !hasAssembledShell) {
    throw new ContractError(
      'app.json.plugins: must be a non-empty array (unless app.json.assembledExports provides a "shell")',
    );
  }
  const seenIds = new Set<string>();
  const plugins: AppPluginRef[] = pluginsRaw.map((raw, index) => {
    const where = `app.json.plugins[${index}]`;
    const refRaw = expectObject(raw, where);
    const refId = parseManifestPackageId(refRaw.id, `${where}.id`);
    if (seenIds.has(refId)) {
      throw new ContractError(
        `${where}.id: duplicate plugin id ${JSON.stringify(refId)} (plugin ids must be unique)`,
      );
    }
    seenIds.add(refId);
    const refVersion = expectPattern(refRaw.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const refExports = expectUniqueStringList(refRaw.exports, `${where}.exports`);
    return { id: refId, version: refVersion, exports: refExports };
  });

  const views = root.views === undefined ? undefined : parseAppViews(root.views, 'app.json.views');
  const publicPages =
    root.publicPages === undefined
      ? undefined
      : parseAppPublicPages(root.publicPages, 'app.json.publicPages');
  const dshKernel =
    root.dshKernel === undefined
      ? undefined
      : parseDshKernelPin(root.dshKernel, 'app.json.dshKernel', options);
  const kernelTarget =
    root.kernelTarget === undefined
      ? undefined
      : parseAppKernelTargetDecl(root.kernelTarget, options, 'app.json.kernelTarget');

  if (dshKernel !== undefined && kernelTarget !== undefined) {
    if (dshKernel.upstreamTag !== kernelTarget.upstream.tag) {
      throw new ContractError(
        `app.json: dshKernel.upstreamTag (${dshKernel.upstreamTag}) does not match kernelTarget.upstream.tag (${kernelTarget.upstream.tag})`,
      );
    }
    if (dshKernel.version !== kernelTarget.upstream.version) {
      throw new ContractError(
        `app.json: dshKernel.version (${dshKernel.version}) does not match kernelTarget.upstream.version (${kernelTarget.upstream.version})`,
      );
    }
    if (dshKernel.commit !== kernelTarget.upstream.commit) {
      throw new ContractError(
        `app.json: dshKernel.commit (${dshKernel.commit}) does not match kernelTarget.upstream.commit (${kernelTarget.upstream.commit})`,
      );
    }
    if (dshKernel.pluginInterfaceVersion !== kernelTarget.abi.pluginInterfaceVersion) {
      throw new ContractError(
        `app.json: dshKernel.pluginInterfaceVersion (${dshKernel.pluginInterfaceVersion}) does not match kernelTarget.abi.pluginInterfaceVersion (${kernelTarget.abi.pluginInterfaceVersion})`,
      );
    }
    if (
      kernelTarget.executionTarget.kernelArtifactSha256 !== undefined &&
      dshKernel.runtimeArtifactSha256 !== kernelTarget.executionTarget.kernelArtifactSha256
    ) {
      throw new ContractError(
        `app.json: dshKernel.runtimeArtifactSha256 (${dshKernel.runtimeArtifactSha256}) does not match kernelTarget.executionTarget.kernelArtifactSha256 (${kernelTarget.executionTarget.kernelArtifactSha256})`,
      );
    }
    if (
      dshKernel.sdkSha256 !== undefined &&
      kernelTarget.sdk !== undefined &&
      dshKernel.sdkSha256 !== kernelTarget.sdk.digest
    ) {
      throw new ContractError(
        `app.json: dshKernel.sdkSha256 (${dshKernel.sdkSha256}) does not match kernelTarget.sdk.digest (${kernelTarget.sdk.digest})`,
      );
    }
  }

  return {
    schemaVersion: 1,
    id,
    name,
    environment: 'local',
    domains,
    ...(render !== undefined ? { render } : {}),
    ...(executionTarget !== undefined ? { executionTarget } : {}),
    ...(allowedEgress !== undefined ? { allowedEgress } : {}),
    ...(requiredServices !== undefined ? { requiredServices } : {}),
    plugins,
    ...(views !== undefined ? { views } : {}),
    ...(publicPages !== undefined ? { publicPages } : {}),
    ...(assembledExports !== undefined ? { assembledExports } : {}),
    ...(serviceRefs !== undefined ? { serviceRefs } : {}),
    ...(dshKernel !== undefined ? { dshKernel } : {}),
    ...(kernelTarget !== undefined ? { kernelTarget } : {}),
  };
}

function indexPluginManifests(
  appId: string,
  manifests:
    | ReadonlyMap<string, PluginManifest>
    | Readonly<Record<string, PluginManifest>>
    | readonly PluginManifest[],
): Map<string, PluginManifest> {
  const byId = new Map<string, PluginManifest>();
  if (manifests instanceof Map) {
    for (const [id, manifest] of manifests.entries()) {
      byId.set(id, manifest);
    }
  } else if (Array.isArray(manifests)) {
    for (const manifest of manifests) {
      if (byId.has(manifest.id)) {
        throw new ContractError(
          `app "${appId}": duplicate plugin manifest id ${JSON.stringify(manifest.id)}`,
        );
      }
      byId.set(manifest.id, manifest);
    }
  } else {
    for (const [id, manifest] of Object.entries(manifests)) {
      byId.set(id, manifest);
    }
  }
  return byId;
}

/**
 * Resolve and enforce the single-slot `'public-detail'` selection contract
 * across an `AppDeclaration` and its referenced `PluginManifest`s.
 *
 * Rules:
 * - Public detail is selected through `app.plugins[].exports` (no new top-level
 *   field on `app.json`).
 * - At most one selected export across the entire app may have
 *   `kind === 'public-detail'` (0 is valid; >= 2 throws `ContractError`,
 *   mirroring the single-slot `'shell'` rule).
 * - Each referenced plugin's manifest must exist with an exact version match
 *   and declare every selected export name.
 *
 * Returns the single selected `public-detail` export, or `null` when none is
 * selected.
 */
export function resolvePublicDetailSelection(
  app: AppDeclaration,
  manifests:
    | ReadonlyMap<string, PluginManifest>
    | Readonly<Record<string, PluginManifest>>
    | readonly PluginManifest[],
): SelectedPublicDetailExport | null {
  const byId = indexPluginManifests(app.id, manifests);

  const selected: SelectedPublicDetailExport[] = [];
  for (const ref of app.plugins) {
    const manifest = byId.get(ref.id);
    if (manifest === undefined) {
      throw new ContractError(
        `app "${app.id}": missing plugin manifest for "${ref.id}" (version ${ref.version})`,
      );
    }
    assertExactVersionMatch(ref.version, manifest.version, `app "${app.id}" plugin "${ref.id}"`);
    for (const exportName of ref.exports) {
      if (!Object.hasOwn(manifest.exports, exportName)) {
        throw new ContractError(
          `app "${app.id}": plugin "${ref.id}" (version ${ref.version}) does not declare export "${exportName}"`,
        );
      }
      const decl = manifest.exports[exportName]!;
      if (decl.kind === 'public-detail') {
        selected.push({
          pluginId: ref.id,
          pluginVersion: ref.version,
          exportName,
          entry: decl.entry,
        });
      }
    }
  }

  if (selected.length > 1) {
    const desc = selected
      .map(
        (s) =>
          `plugin "${s.pluginId}" (version ${s.pluginVersion}) export "${s.exportName}" -> ${s.entry}`,
      )
      .join('; ');
    throw new ContractError(
      `public-detail slot conflict in app "${app.id}": ${selected.length} exports have kind "public-detail" ` +
        `but each slot takes at most one — make an explicit choice in app.json. Selected: ${desc}`,
    );
  }

  return selected[0] ?? null;
}

/**
 * Resolve and validate `AppDeclaration.publicPages` against the app's
 * referenced `PluginManifest`s.
 *
 * Rules:
 * - Returns `[]` when `app.publicPages` is absent or empty.
 * - Enforces all declaration invariants (`MAX_PUBLIC_PAGES`, canonical
 *   non-reserved paths, 1-to-1 unique `path` and `exportName`).
 * - Every plugin listed in `app.plugins` must have a matching manifest with an
 *   exact version match.
 * - Each `exportName` must resolve unambiguously to a declared export with
 *   `kind === 'public-detail'` (reusing the existing static public page export
 *   kind) on one of the plugins listed in `app.plugins`. Unselected plugins not
 *   listed in `app.plugins` are never searched.
 * - Coexists independently with `resolvePublicDetailSelection`: an export may
 *   be selected both as `/detail` (via `app.plugins[].exports`) and as an
 *   author-chosen path in `app.publicPages`, in which case each is assembled
 *   under its own artifact role (`'public-detail'` vs `'public-page:<path>'`).
 */
export function resolvePublicPages(
  app: AppDeclaration,
  manifests:
    | ReadonlyMap<string, PluginManifest>
    | Readonly<Record<string, PluginManifest>>
    | readonly PluginManifest[],
): SelectedPublicPageExport[] {
  const byId = indexPluginManifests(app.id, manifests);
  if (app.publicPages === undefined || app.publicPages.length === 0) {
    return [];
  }
  const declared = parseAppPublicPages(app.publicPages, `app "${app.id}".publicPages`);

  const resolvedPlugins: Array<{ ref: AppPluginRef; manifest: PluginManifest }> = [];
  for (const ref of app.plugins) {
    const manifest = byId.get(ref.id);
    if (manifest === undefined) {
      throw new ContractError(
        `app "${app.id}": missing plugin manifest for "${ref.id}" (version ${ref.version})`,
      );
    }
    if (manifest.id !== ref.id) {
      throw new ContractError(
        `app "${app.id}": plugin manifest id mismatch for "${ref.id}" (got manifest id ${JSON.stringify(manifest.id)})`,
      );
    }
    assertExactVersionMatch(ref.version, manifest.version, `app "${app.id}" plugin "${ref.id}"`);
    resolvedPlugins.push({ ref, manifest });
  }

  return declared.map((page, index) => {
    const where = `app "${app.id}".publicPages[${index}] (${JSON.stringify(page.path)})`;
    const matches = resolvedPlugins.filter(({ manifest }) =>
      Object.hasOwn(manifest.exports, page.exportName),
    );
    if (matches.length === 0) {
      throw new ContractError(
        `${where}: export ${JSON.stringify(page.exportName)} is not declared by any plugin in app.plugins`,
      );
    }
    if (matches.length > 1) {
      const desc = matches
        .map(({ ref }) => `plugin "${ref.id}" (version ${ref.version})`)
        .join(', ');
      throw new ContractError(
        `${where}: export ${JSON.stringify(page.exportName)} is ambiguously declared by multiple plugins in app.plugins (${desc})`,
      );
    }
    const { ref, manifest } = matches[0]!;
    const decl = manifest.exports[page.exportName]!;
    if (decl.kind !== 'public-detail') {
      throw new ContractError(
        `${where}: plugin "${ref.id}" (version ${ref.version}) export ${JSON.stringify(page.exportName)} has kind ${JSON.stringify(decl.kind)}, expected "public-detail" (static public page export)`,
      );
    }
    return {
      path: page.path,
      role: `${PUBLIC_PAGE_ROLE_PREFIX}${page.path}`,
      pluginId: ref.id,
      pluginVersion: ref.version,
      exportName: page.exportName,
      entry: decl.entry,
    };
  });
}

function parseAppPublicPages(input: unknown, where: string): AppPublicPageDecl[] {
  const arr = expectArray(input, where);
  if (arr.length > MAX_PUBLIC_PAGES) {
    throw new ContractError(
      `${where}: at most ${MAX_PUBLIC_PAGES} publicPages may be declared per app (got ${arr.length})`,
    );
  }
  const seenPaths = new Set<string>();
  const seenExportNames = new Set<string>();
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const pagePath = expectPublicPagePath(obj.path, `${itemWhere}.path`);
    if (seenPaths.has(pagePath)) {
      throw new ContractError(
        `${itemWhere}.path: duplicate publicPages path ${JSON.stringify(pagePath)} (paths must be unique)`,
      );
    }
    seenPaths.add(pagePath);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    if (seenExportNames.has(exportName)) {
      throw new ContractError(
        `${itemWhere}.exportName: duplicate publicPages exportName ${JSON.stringify(exportName)} (path and exportName must be 1-to-1)`,
      );
    }
    seenExportNames.add(exportName);
    return { path: pagePath, exportName };
  });
}

function parseAppViews(input: unknown, where: string): AppViewsDecl {
  const raw = expectObject(input, where);
  const itemsRaw = expectArray(raw.items, `${where}.items`);
  if (itemsRaw.length === 0) {
    throw new ContractError(`${where}.items: must be a non-empty array`);
  }
  const seenIds = new Set<string>();
  const items: AppViewDecl[] = itemsRaw.map((itemRaw, index) => {
    const itemWhere = `${where}.items[${index}]`;
    const obj = expectObject(itemRaw, itemWhere);
    const id = expectPattern(obj.id, `${itemWhere}.id`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
    if (seenIds.has(id)) {
      throw new ContractError(`${itemWhere}.id: duplicate view id ${JSON.stringify(id)} (view ids must be unique)`);
    }
    seenIds.add(id);
    const label = expectNonEmptyString(obj.label, `${itemWhere}.label`);
    const plugin = parseManifestPackageId(obj.plugin, `${itemWhere}.plugin`);
    const exp = expectNonEmptyString(obj.export, `${itemWhere}.export`);
    return { id, label, plugin, export: exp };
  });
  const defaultId = expectPattern(raw.default, `${where}.default`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
  if (!seenIds.has(defaultId)) {
    throw new ContractError(
      `${where}.default: ${JSON.stringify(defaultId)} does not match any id in ${where}.items`,
    );
  }
  return { default: defaultId, items };
}

/**
 * Parse and validate a composition lock document.
 *
 * Backward-compatible migration:
 * - Legacy v0 locks (no `dshKernel`, no `kernelIdentity`) parse cleanly and are
 *   classified as `legacy-v0-no-dsh` (`historicalOnly: true`).
 * - Legacy R6 locks (`dshKernel` without `kernelIdentity`) parse cleanly and
 *   are classified as `legacy-r6-dsh-pin` (`historicalOnly: true`).
 * - R7 `kernel-v1` locks (`kernelIdentity` present) enforce three-layer digest
 *   separation, artifact consistency, and `moduleGraphDigest` verification, and
 *   are classified as `kernel-v1` (`historicalOnly: false`).
 */
export function parseCompositionLock(
  input: unknown,
  options?: KernelIdentityValidationOptions,
): CompositionLock {
  const root = expectObject(input, 'composition-lock');
  expectSchemaVersion(root.schemaVersion, 'composition-lock');

  const kernelRaw = expectObject(root.kernel, 'composition-lock.kernel');
  if (kernelRaw.name !== 'aiapp-core') {
    throw new ContractError(
      `composition-lock.kernel.name: expected "aiapp-core", got ${fmt(kernelRaw.name)}`,
    );
  }
  const kernelVersion = expectPattern(
    kernelRaw.version,
    'composition-lock.kernel.version',
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );

  const appRaw = expectObject(root.app, 'composition-lock.app');
  const appId = expectPattern(appRaw.id, 'composition-lock.app.id', ID_PATTERN, ID_DESCRIPTION);
  if (appRaw.environment !== 'local') {
    throw new ContractError(`composition-lock.app.environment: expected "local", got ${fmt(appRaw.environment)}`);
  }
  const domains = expectAdmittedOriginList(
    appRaw.domains,
    'composition-lock.app.domains',
    resolveOriginAdmission(options),
  );
  const appRender =
    appRaw.render === undefined ? undefined : expectRenderMode(appRaw.render, 'composition-lock.app.render');
  const appExecutionTarget =
    appRaw.executionTarget === undefined
      ? undefined
      : expectExecutionTarget(appRaw.executionTarget, 'composition-lock.app.executionTarget');
  const appAllowedEgress =
    appRaw.allowedEgress === undefined
      ? undefined
      : expectAllowedEgressList(appRaw.allowedEgress, 'composition-lock.app.allowedEgress');

  const pluginsRaw = expectArray(root.plugins, 'composition-lock.plugins');
  const seenPluginIds = new Set<string>();
  const plugins = pluginsRaw.map((raw, index) => {
    const where = `composition-lock.plugins[${index}]`;
    const pluginRaw = expectObject(raw, where);
    const pluginId = parseManifestPackageId(pluginRaw.id, `${where}.id`);
    if (seenPluginIds.has(pluginId)) {
      throw new ContractError(
        `${where}.id: duplicate plugin id ${JSON.stringify(pluginId)} (plugin ids must be unique)`,
      );
    }
    seenPluginIds.add(pluginId);
    const pluginVersion = expectPattern(pluginRaw.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const sourceRaw = expectObject(pluginRaw.source, `${where}.source`);
    if (sourceRaw.kind !== 'local') {
      throw new ContractError(`${where}.source.kind: expected "local", got ${fmt(sourceRaw.kind)}`);
    }
    // Source records only the kind: the release identity must stay portable,
    // so no machine-local path is read or echoed here (a legacy "path" field,
    // if present, is loosely ignored, never carried into the parsed lock).
    const selectedExports = expectUniqueStringList(pluginRaw.selectedExports, `${where}.selectedExports`);
    const trustTier =
      pluginRaw.trustTier === undefined
        ? undefined
        : expectComposableTrustTier(pluginRaw.trustTier, `${where}.trustTier`);
    return {
      id: pluginId,
      version: pluginVersion,
      source: { kind: 'local' as const },
      selectedExports,
      ...(trustTier !== undefined ? { trustTier } : {}),
    };
  });

  const hostInterfaceVersion =
    root.hostInterfaceVersion === null
      ? null
      : expectPositiveSafeInt(root.hostInterfaceVersion, 'composition-lock.hostInterfaceVersion');

  const artifactsRaw = expectArray(root.artifacts, 'composition-lock.artifacts');
  const seenRoles = new Set<string>();
  const artifacts: ArtifactRecord[] = artifactsRaw.map((raw, index) => {
    const where = `composition-lock.artifacts[${index}]`;
    const artifactRaw = expectObject(raw, where);
    if (!isArtifactRole(artifactRaw.role)) {
      throw new ContractError(
        `${where}.role: expected one of "shell-source" | "index-html" | "public-detail" | "public-page:<path>" | "client-script" | "host-module" | "dsh-kernel-base" | "dsh-kernel-upstream" | "kernel-module:<name>" | "view-module:<id>", got ${fmt(artifactRaw.role)}`,
      );
    }
    const role = artifactRaw.role;
    if (seenRoles.has(role)) {
      throw new ContractError(
        `${where}.role: duplicate role ${JSON.stringify(role)} (each role may appear at most once)`,
      );
    }
    seenRoles.add(role);
    const digest = expectPattern(
      artifactRaw.digest,
      `${where}.digest`,
      DIGEST_PATTERN,
      DIGEST_DESCRIPTION,
    );
    const mediaType = expectNonEmptyString(artifactRaw.mediaType, `${where}.mediaType`);
    if (role.startsWith(PUBLIC_PAGE_ROLE_PREFIX) && mediaType !== 'text/html') {
      throw new ContractError(
        `${where}.mediaType: public-page artifact role ${JSON.stringify(role)} requires mediaType "text/html", got ${fmt(mediaType)}`,
      );
    }
    const byteSize = expectNonNegativeInt(artifactRaw.byteSize, `${where}.byteSize`);
    return { role, digest, mediaType, byteSize };
  });

  const views =
    root.views === undefined
      ? undefined
      : parseLockViews(root.views, 'composition-lock.views', artifacts);
  const publicPages =
    root.publicPages === undefined
      ? undefined
      : parseLockPublicPages(root.publicPages, 'composition-lock.publicPages', artifacts);
  const publicPageArtifacts = artifacts.filter((a) => a.role.startsWith(PUBLIC_PAGE_ROLE_PREFIX));
  if (publicPages === undefined && publicPageArtifacts.length > 0) {
    throw new ContractError(
      `composition-lock: artifacts contains "${publicPageArtifacts[0]!.role}" but lock.publicPages is missing`,
    );
  }
  const serviceRefs =
    root.serviceRefs === undefined
      ? undefined
      : parseServiceRefs(root.serviceRefs, 'composition-lock.serviceRefs');
  const exportDeps =
    root.exportDeps === undefined
      ? undefined
      : parseLockExportDeps(root.exportDeps, 'composition-lock.exportDeps');
  const dshKernel =
    root.dshKernel === undefined
      ? undefined
      : parseDshKernelPin(root.dshKernel, 'composition-lock.dshKernel', options);
  const kernelIdentity =
    root.kernelIdentity === undefined
      ? undefined
      : parseKernelIdentity(root.kernelIdentity, options, 'composition-lock.kernelIdentity');

  const dshKernelArtifact = artifacts.find((a) => a.role === 'dsh-kernel-base');
  const dshUpstreamArtifact = artifacts.find((a) => a.role === 'dsh-kernel-upstream');
  const hostModuleArtifact = artifacts.find((a) => a.role === 'host-module');
  const kernelModuleArtifacts = artifacts.filter((a) => a.role.startsWith(KERNEL_MODULE_ROLE_PREFIX));

  if (kernelIdentity !== undefined) {
    if (hostInterfaceVersion === null) {
      throw new ContractError(
        'composition-lock: shell-only release (hostInterfaceVersion === null) must not declare kernelIdentity',
      );
    }
    if (
      kernelIdentity.abi.hostInterfaceVersion !== undefined &&
      kernelIdentity.abi.hostInterfaceVersion !== null &&
      kernelIdentity.abi.hostInterfaceVersion !== hostInterfaceVersion
    ) {
      throw new ContractError(
        `composition-lock: kernelIdentity.abi.hostInterfaceVersion (${kernelIdentity.abi.hostInterfaceVersion}) does not match lock.hostInterfaceVersion (${hostInterfaceVersion})`,
      );
    }

    const kernelBaseModule = kernelIdentity.finalModules.find((m) => m.role === 'kernel-base')!;
    const kernelBaseModuleArtifact = artifacts.find(
      (a) => a.role === `${KERNEL_MODULE_ROLE_PREFIX}${kernelBaseModule.name}`,
    );
    if (dshKernelArtifact === undefined && kernelBaseModuleArtifact === undefined) {
      throw new ContractError(
        `composition-lock: kernelIdentity is declared but artifacts is missing both "dsh-kernel-base" and "${KERNEL_MODULE_ROLE_PREFIX}${kernelBaseModule.name}"`,
      );
    }
    if (dshKernelArtifact !== undefined) {
      if (dshKernelArtifact.digest !== kernelIdentity.executionTarget.kernelArtifactSha256) {
        throw new ContractError(
          `composition-lock: "dsh-kernel-base" artifact digest (${dshKernelArtifact.digest}) does not match kernelIdentity.executionTarget.kernelArtifactSha256 (${kernelIdentity.executionTarget.kernelArtifactSha256})`,
        );
      }
      if (dshKernelArtifact.byteSize !== kernelIdentity.executionTarget.kernelByteSize) {
        throw new ContractError(
          `composition-lock: "dsh-kernel-base" artifact byteSize (${dshKernelArtifact.byteSize}) does not match kernelIdentity.executionTarget.kernelByteSize (${kernelIdentity.executionTarget.kernelByteSize})`,
        );
      }
    }
    if (dshUpstreamArtifact !== undefined) {
      if (dshUpstreamArtifact.digest !== kernelIdentity.upstream.distilledArtifactSha256) {
        throw new ContractError(
          `composition-lock: "dsh-kernel-upstream" artifact digest (${dshUpstreamArtifact.digest}) does not match kernelIdentity.upstream.distilledArtifactSha256 (${kernelIdentity.upstream.distilledArtifactSha256})`,
        );
      }
      if (dshUpstreamArtifact.byteSize !== kernelIdentity.upstream.distilledByteSize) {
        throw new ContractError(
          `composition-lock: "dsh-kernel-upstream" artifact byteSize (${dshUpstreamArtifact.byteSize}) does not match kernelIdentity.upstream.distilledByteSize (${kernelIdentity.upstream.distilledByteSize})`,
        );
      }
    }

    const finalModulesByName = new Map(kernelIdentity.finalModules.map((m) => [m.name, m]));
    for (const artifact of kernelModuleArtifacts) {
      const modName = artifact.role.slice(KERNEL_MODULE_ROLE_PREFIX.length);
      const declared = finalModulesByName.get(modName);
      if (declared === undefined) {
        throw new ContractError(
          `composition-lock: artifact role "${artifact.role}" does not match any entry in kernelIdentity.finalModules`,
        );
      }
      if (artifact.digest !== declared.sha256) {
        throw new ContractError(
          `composition-lock: artifact "${artifact.role}" digest (${artifact.digest}) does not match kernelIdentity.finalModules["${modName}"].sha256 (${declared.sha256})`,
        );
      }
      if (artifact.byteSize !== declared.byteSize) {
        throw new ContractError(
          `composition-lock: artifact "${artifact.role}" byteSize (${artifact.byteSize}) does not match kernelIdentity.finalModules["${modName}"].byteSize (${declared.byteSize})`,
        );
      }
    }

    const pluginHostModule = kernelIdentity.finalModules.find((m) => m.role === 'plugin-host');
    if (hostModuleArtifact !== undefined) {
      if (pluginHostModule === undefined) {
        throw new ContractError(
          'composition-lock: artifacts contains "host-module" but kernelIdentity.finalModules is missing a "plugin-host" module',
        );
      }
      if (pluginHostModule.sha256 !== hostModuleArtifact.digest) {
        throw new ContractError(
          `composition-lock: "host-module" artifact digest (${hostModuleArtifact.digest}) does not match kernelIdentity.finalModules plugin-host "${pluginHostModule.name}" sha256 (${pluginHostModule.sha256})`,
        );
      }
      if (pluginHostModule.byteSize !== hostModuleArtifact.byteSize) {
        throw new ContractError(
          `composition-lock: "host-module" artifact byteSize (${hostModuleArtifact.byteSize}) does not match kernelIdentity.finalModules plugin-host "${pluginHostModule.name}" byteSize (${pluginHostModule.byteSize})`,
        );
      }
    } else if (pluginHostModule !== undefined) {
      const pluginHostModuleArtifact = artifacts.find(
        (a) => a.role === `${KERNEL_MODULE_ROLE_PREFIX}${pluginHostModule.name}`,
      );
      if (pluginHostModuleArtifact === undefined) {
        throw new ContractError(
          `composition-lock: kernelIdentity.finalModules declares plugin-host "${pluginHostModule.name}" but artifacts is missing both "host-module" and "${KERNEL_MODULE_ROLE_PREFIX}${pluginHostModule.name}"`,
        );
      }
    }

    if (dshKernel !== undefined) {
      if (dshKernelArtifact === undefined) {
        throw new ContractError(
          'composition-lock: dshKernel is declared but artifacts is missing role "dsh-kernel-base"',
        );
      }
      if (dshKernel.upstreamTag !== kernelIdentity.upstream.tag) {
        throw new ContractError(
          `composition-lock: dshKernel.upstreamTag (${dshKernel.upstreamTag}) does not match kernelIdentity.upstream.tag (${kernelIdentity.upstream.tag})`,
        );
      }
      if (dshKernel.version !== kernelIdentity.upstream.version) {
        throw new ContractError(
          `composition-lock: dshKernel.version (${dshKernel.version}) does not match kernelIdentity.upstream.version (${kernelIdentity.upstream.version})`,
        );
      }
      if (dshKernel.commit !== kernelIdentity.upstream.commit) {
        throw new ContractError(
          `composition-lock: dshKernel.commit (${dshKernel.commit}) does not match kernelIdentity.upstream.commit (${kernelIdentity.upstream.commit})`,
        );
      }
      if (dshKernel.pluginInterfaceVersion !== kernelIdentity.abi.pluginInterfaceVersion) {
        throw new ContractError(
          `composition-lock: dshKernel.pluginInterfaceVersion (${dshKernel.pluginInterfaceVersion}) does not match kernelIdentity.abi.pluginInterfaceVersion (${kernelIdentity.abi.pluginInterfaceVersion})`,
        );
      }
      if (dshKernel.runtimeArtifactSha256 !== kernelIdentity.executionTarget.kernelArtifactSha256) {
        throw new ContractError(
          `composition-lock: dshKernel.runtimeArtifactSha256 (${dshKernel.runtimeArtifactSha256}) does not match kernelIdentity.executionTarget.kernelArtifactSha256 (${kernelIdentity.executionTarget.kernelArtifactSha256})`,
        );
      }
      if (dshKernel.sdkSha256 !== undefined) {
        if (kernelIdentity.sdk !== undefined && dshKernel.sdkSha256 !== kernelIdentity.sdk.digest) {
          throw new ContractError(
            `composition-lock: dshKernel.sdkSha256 (${dshKernel.sdkSha256}) does not match kernelIdentity.sdk.digest (${kernelIdentity.sdk.digest})`,
          );
        }
        if (
          dshKernel.sdkSha256 === kernelIdentity.upstream.distilledArtifactSha256 ||
          dshKernel.sdkSha256 === kernelIdentity.executionTarget.moduleGraphDigest ||
          kernelIdentity.finalModules.some((m) => m.sha256 === dshKernel.sdkSha256)
        ) {
          throw new ContractError(
            `composition-lock: dshKernel.sdkSha256 (${dshKernel.sdkSha256}) must not match any kernelIdentity execution or upstream artifact digest`,
          );
        }
      }
    }
  } else {
    if (dshUpstreamArtifact !== undefined) {
      throw new ContractError(
        'composition-lock: artifacts contains role "dsh-kernel-upstream" but lock.kernelIdentity is missing',
      );
    }
    if (kernelModuleArtifacts.length > 0) {
      throw new ContractError(
        `composition-lock: artifacts contains "${kernelModuleArtifacts[0]!.role}" but lock.kernelIdentity is missing`,
      );
    }
    if (dshKernel !== undefined) {
      if (dshKernelArtifact === undefined) {
        throw new ContractError(
          'composition-lock: dshKernel is declared but artifacts is missing role "dsh-kernel-base"',
        );
      }
      if (dshKernelArtifact.digest !== dshKernel.runtimeArtifactSha256) {
        throw new ContractError(
          `composition-lock: "dsh-kernel-base" artifact digest (${dshKernelArtifact.digest}) does not match dshKernel.runtimeArtifactSha256 (${dshKernel.runtimeArtifactSha256})`,
        );
      }
    } else if (dshKernelArtifact !== undefined) {
      throw new ContractError(
        'composition-lock: artifacts contains role "dsh-kernel-base" but lock.dshKernel and lock.kernelIdentity are both missing',
      );
    }
  }

  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: kernelVersion },
    app: {
      id: appId,
      environment: 'local',
      domains,
      ...(appRender !== undefined ? { render: appRender } : {}),
      ...(appExecutionTarget !== undefined ? { executionTarget: appExecutionTarget } : {}),
      ...(appAllowedEgress !== undefined ? { allowedEgress: appAllowedEgress } : {}),
    },
    plugins,
    hostInterfaceVersion,
    artifacts,
    ...(views !== undefined ? { views } : {}),
    ...(publicPages !== undefined ? { publicPages } : {}),
    ...(serviceRefs !== undefined ? { serviceRefs } : {}),
    ...(exportDeps !== undefined ? { exportDeps } : {}),
    ...(dshKernel !== undefined ? { dshKernel } : {}),
    ...(kernelIdentity !== undefined ? { kernelIdentity } : {}),
  };
}

/**
 * Parse a composition lock and immediately classify its contract migration tier
 * (`legacy-v0-no-dsh` | `legacy-r6-dsh-pin` | `kernel-v1`) so callers can
 * distinguish historical contracts from `kernel-v1` without ad-hoc checks.
 */
export function parseCompositionLockWithMigration(
  input: unknown,
  options?: KernelIdentityValidationOptions,
): ParsedCompositionLockWithClassification {
  const lock = parseCompositionLock(input, options);
  return {
    lock,
    classification: classifyCompositionLock(lock),
  };
}

function parseDshKernelPin(
  input: unknown,
  where: string,
  options?: KernelIdentityValidationOptions,
): DshKernelPin {
  const obj = expectObject(input, where);
  const upstreamTag = expectNonEmptyString(obj.upstreamTag, `${where}.upstreamTag`);
  const version = expectPattern(obj.version, `${where}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
  const commit = expectPattern(
    obj.commit,
    `${where}.commit`,
    COMMIT_SHA1_PATTERN,
    COMMIT_SHA1_DESCRIPTION,
  );
  const pluginInterfaceVersion = expectPositiveSafeInt(
    obj.pluginInterfaceVersion,
    `${where}.pluginInterfaceVersion`,
  );
  const runtimeArtifactSha256 = expectPattern(
    obj.runtimeArtifactSha256,
    `${where}.runtimeArtifactSha256`,
    DIGEST_PATTERN,
    DIGEST_DESCRIPTION,
  );

  let sdkSha256: Digest | undefined;
  if (obj.sdkSha256 !== undefined) {
    sdkSha256 = expectPattern(
      obj.sdkSha256,
      `${where}.sdkSha256`,
      DIGEST_PATTERN,
      DIGEST_DESCRIPTION,
    );
    if (sdkSha256 === runtimeArtifactSha256) {
      throw new ContractError(
        `${where}.sdkSha256: SDK digest must not equal runtimeArtifactSha256 (SDK digest cannot substitute for the runtime artifact)`,
      );
    }
  }
  if (options?.knownSdkDigests !== undefined) {
    for (const [index, knownSdk] of options.knownSdkDigests.entries()) {
      const validSdk = expectPattern(
        knownSdk,
        `${where}(options.knownSdkDigests[${index}])`,
        DIGEST_PATTERN,
        DIGEST_DESCRIPTION,
      );
      if (runtimeArtifactSha256 === validSdk) {
        throw new ContractError(
          `${where}.runtimeArtifactSha256: digest ${runtimeArtifactSha256} is a known SDK digest and cannot substitute for the runtime artifact`,
        );
      }
    }
  }

  return {
    upstreamTag,
    version,
    commit,
    pluginInterfaceVersion,
    runtimeArtifactSha256,
    ...(sdkSha256 !== undefined ? { sdkSha256 } : {}),
  };
}

function parseExportDependencies(input: unknown, where: string): ExportDependencyDecl[] {
  const arr = expectArray(input, where);
  const seen = new Set<string>();
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const packageId = parseManifestPackageId(obj.packageId, `${itemWhere}.packageId`);
    const version = expectPattern(obj.version, `${itemWhere}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    const artifactDigest =
      obj.artifactDigest === undefined
        ? undefined
        : expectPattern(
            obj.artifactDigest,
            `${itemWhere}.artifactDigest`,
            DIGEST_PATTERN,
            DIGEST_DESCRIPTION,
          );
    const key = `${packageId}\0${exportName}`;
    if (seen.has(key)) {
      throw new ContractError(
        `${itemWhere}: duplicate dependency "${packageId}/${exportName}" (packageId + exportName must be unique per export)`,
      );
    }
    seen.add(key);
    return {
      packageId,
      version,
      exportName,
      ...(artifactDigest !== undefined ? { artifactDigest } : {}),
    };
  });
}

function parseAssembledExports(input: unknown, where: string): AppAssembledExportRef[] {
  const arr = expectArray(input, where);
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const packageId = parseManifestPackageId(obj.packageId, `${itemWhere}.packageId`);
    const version = expectPattern(obj.version, `${itemWhere}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    if (
      obj.asRole !== 'shell' &&
      obj.asRole !== 'view' &&
      obj.asRole !== 'host' &&
      obj.asRole !== 'public-detail' &&
      obj.asRole !== 'public-page'
    ) {
      throw new ContractError(
        `${itemWhere}.asRole: expected "shell" | "view" | "host" | "public-detail" | "public-page", got ${fmt(obj.asRole)}`,
      );
    }
    const asRole = obj.asRole;
    const artifactDigest =
      obj.artifactDigest === undefined
        ? undefined
        : expectPattern(
            obj.artifactDigest,
            `${itemWhere}.artifactDigest`,
            DIGEST_PATTERN,
            DIGEST_DESCRIPTION,
          );
    let viewId: string | undefined;
    let viewLabel: string | undefined;
    if (obj.viewId !== undefined) {
      if (asRole !== 'view') {
        throw new ContractError(`${itemWhere}.viewId: only allowed when asRole is "view"`);
      }
      viewId = expectPattern(obj.viewId, `${itemWhere}.viewId`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
    }
    if (obj.viewLabel !== undefined) {
      if (asRole !== 'view') {
        throw new ContractError(`${itemWhere}.viewLabel: only allowed when asRole is "view"`);
      }
      viewLabel = expectNonEmptyString(obj.viewLabel, `${itemWhere}.viewLabel`);
    }
    return {
      packageId,
      version,
      exportName,
      asRole,
      ...(artifactDigest !== undefined ? { artifactDigest } : {}),
      ...(viewId !== undefined ? { viewId } : {}),
      ...(viewLabel !== undefined ? { viewLabel } : {}),
    };
  });
}

const SERVICE_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;

function parseServiceRefScopes(input: unknown, where: string): string[] {
  const arr = expectArray(input, where);
  const seen = new Set<string>();
  return arr.map((item, idx) => {
    const scope = expectPattern(item, `${where}[${idx}]`, SERVICE_SCOPE_PATTERN, 'a valid service scope');
    if (seen.has(scope)) {
      throw new ContractError(`${where}[${idx}]: duplicate scope ${JSON.stringify(scope)}`);
    }
    seen.add(scope);
    return scope;
  });
}

function parseServiceRefs(input: unknown, where: string): AppServiceRef[] {
  const arr = expectArray(input, where);
  const seenAliases = new Set<string>();
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    const alias = expectNonEmptyString(obj.alias, `${itemWhere}.alias`);
    if (seenAliases.has(alias)) {
      throw new ContractError(
        `${itemWhere}.alias: duplicate serviceRef alias ${JSON.stringify(alias)} (aliases must be unique)`,
      );
    }
    seenAliases.add(alias);
    const providerAppId = expectPattern(
      obj.providerAppId,
      `${itemWhere}.providerAppId`,
      ID_PATTERN,
      ID_DESCRIPTION,
    );
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    const interfaceVersion = expectPositiveSafeInt(obj.interfaceVersion, `${itemWhere}.interfaceVersion`);
    const scopes = obj.scopes === undefined ? undefined : parseServiceRefScopes(obj.scopes, `${itemWhere}.scopes`);
    const sideEffect =
      obj.sideEffect === undefined ? undefined : expectServiceSideEffect(obj.sideEffect, `${itemWhere}.sideEffect`);
    let billingPolicy: ServiceBillingPolicy | undefined;
    if (obj.billingPolicy !== undefined) {
      if (obj.billingPolicy !== 'caller_pays' && obj.billingPolicy !== 'app_sponsor_pool') {
        throw new ContractError(
          `${itemWhere}.billingPolicy: expected "caller_pays" or "app_sponsor_pool", got ${fmt(obj.billingPolicy)}`,
        );
      }
      billingPolicy = obj.billingPolicy;
    }
    return {
      alias,
      providerAppId,
      exportName,
      interfaceVersion,
      ...(scopes !== undefined ? { scopes } : {}),
      ...(sideEffect !== undefined ? { sideEffect } : {}),
      ...(billingPolicy !== undefined ? { billingPolicy } : {}),
    };
  });
}

function parseLockExportDeps(input: unknown, where: string): CompositionLockExportDep[] {
  const arr = expectArray(input, where);
  return arr.map((raw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(raw, itemWhere);
    if (obj.sourceKind !== 'local') {
      throw new ContractError(`${itemWhere}.sourceKind: expected "local", got ${fmt(obj.sourceKind)}`);
    }
    const packageId = parseManifestPackageId(obj.packageId, `${itemWhere}.packageId`);
    const version = expectPattern(obj.version, `${itemWhere}.version`, VERSION_PATTERN, VERSION_DESCRIPTION);
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    if (!isExportKind(obj.exportKind)) {
      throw new ContractError(
        `${itemWhere}.exportKind: expected one of "shell" | "public-detail" | "client" | "host" | "view" | "library", got ${fmt(obj.exportKind)}`,
      );
    }
    if (obj.scope !== 'static' && obj.scope !== 'host') {
      throw new ContractError(`${itemWhere}.scope: expected "static" | "host", got ${fmt(obj.scope)}`);
    }
    const artifactDigest = expectPattern(
      obj.artifactDigest,
      `${itemWhere}.artifactDigest`,
      DIGEST_PATTERN,
      DIGEST_DESCRIPTION,
    );
    const direct = expectBoolean(obj.direct, `${itemWhere}.direct`);
    return {
      sourceKind: 'local',
      packageId,
      version,
      exportName,
      exportKind: obj.exportKind,
      scope: obj.scope,
      artifactDigest,
      direct,
    };
  });
}

function parseLockViews(
  input: unknown,
  where: string,
  artifacts: ArtifactRecord[],
): CompositionLockViews {
  const raw = expectObject(input, where);
  const itemsRaw = expectArray(raw.items, `${where}.items`);
  if (itemsRaw.length === 0) {
    throw new ContractError(`${where}.items: must be a non-empty array`);
  }
  const artifactDigests = new Set(artifacts.map((a) => a.digest));
  const seenIds = new Set<string>();
  const items: CompositionLockViewItem[] = itemsRaw.map((itemRaw, index) => {
    const itemWhere = `${where}.items[${index}]`;
    const obj = expectObject(itemRaw, itemWhere);
    const id = expectPattern(obj.id, `${itemWhere}.id`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
    if (seenIds.has(id)) {
      throw new ContractError(`${itemWhere}.id: duplicate view id ${JSON.stringify(id)} (view ids must be unique)`);
    }
    seenIds.add(id);
    const label = expectNonEmptyString(obj.label, `${itemWhere}.label`);
    const pluginId = parseManifestPackageId(obj.pluginId, `${itemWhere}.pluginId`);
    const pluginVersion = expectPattern(
      obj.pluginVersion,
      `${itemWhere}.pluginVersion`,
      VERSION_PATTERN,
      VERSION_DESCRIPTION,
    );
    const exportName = expectNonEmptyString(obj.exportName, `${itemWhere}.exportName`);
    const expectedRole: `view-module:${string}` = `${VIEW_ROLE_PREFIX}${id}`;
    const role = expectNonEmptyString(obj.role, `${itemWhere}.role`);
    if (role !== expectedRole) {
      throw new ContractError(
        `${itemWhere}.role: expected ${JSON.stringify(expectedRole)}, got ${fmt(obj.role)}`,
      );
    }
    const digest = expectPattern(
      obj.digest,
      `${itemWhere}.digest`,
      DIGEST_PATTERN,
      'a digest "sha256:" followed by 64 lowercase hex characters',
    );
    if (!artifactDigests.has(digest)) {
      throw new ContractError(
        `${itemWhere}.digest: digest ${JSON.stringify(digest)} does not exist in composition-lock.artifacts`,
      );
    }
    return {
      id,
      label,
      pluginId,
      pluginVersion,
      exportName,
      role: expectedRole,
      digest,
    };
  });
  const defaultId = expectPattern(raw.default, `${where}.default`, VIEW_ID_PATTERN, VIEW_ID_DESCRIPTION);
  if (!seenIds.has(defaultId)) {
    throw new ContractError(
      `${where}.default: ${JSON.stringify(defaultId)} does not match any id in ${where}.items`,
    );
  }
  return { default: defaultId, items };
}

function parseLockPublicPages(
  input: unknown,
  where: string,
  artifacts: ArtifactRecord[],
): CompositionLockPublicPage[] {
  const arr = expectArray(input, where);
  if (arr.length === 0) {
    throw new ContractError(
      `${where}: must be a non-empty array when declared (omit publicPages when no public pages are published)`,
    );
  }
  if (arr.length > MAX_PUBLIC_PAGES) {
    throw new ContractError(
      `${where}: at most ${MAX_PUBLIC_PAGES} publicPages may be locked per app (got ${arr.length})`,
    );
  }
  const artifactsByRole = new Map<string, ArtifactRecord>(artifacts.map((a) => [a.role, a]));
  const seenPaths = new Set<string>();
  const matchedRoles = new Set<string>();
  const items: CompositionLockPublicPage[] = arr.map((itemRaw, index) => {
    const itemWhere = `${where}[${index}]`;
    const obj = expectObject(itemRaw, itemWhere);
    const pagePath = expectPublicPagePath(obj.path, `${itemWhere}.path`);
    if (seenPaths.has(pagePath)) {
      throw new ContractError(
        `${itemWhere}.path: duplicate publicPages path ${JSON.stringify(pagePath)} (paths must be unique)`,
      );
    }
    seenPaths.add(pagePath);
    const artifactDigest = expectPattern(
      obj.artifactDigest,
      `${itemWhere}.artifactDigest`,
      DIGEST_PATTERN,
      DIGEST_DESCRIPTION,
    );
    const expectedRole: `public-page:${string}` = `${PUBLIC_PAGE_ROLE_PREFIX}${pagePath}`;
    let explicitRole: `public-page:${string}` | undefined;
    if (obj.role !== undefined) {
      const roleStr = expectNonEmptyString(obj.role, `${itemWhere}.role`);
      if (roleStr !== expectedRole) {
        throw new ContractError(
          `${itemWhere}.role: expected ${JSON.stringify(expectedRole)}, got ${fmt(obj.role)}`,
        );
      }
      explicitRole = expectedRole;
    }
    const artifact = artifactsByRole.get(expectedRole);
    if (artifact === undefined) {
      throw new ContractError(
        `${itemWhere}: missing artifact with role ${JSON.stringify(expectedRole)} in composition-lock.artifacts`,
      );
    }
    if (artifact.digest !== artifactDigest) {
      throw new ContractError(
        `${itemWhere}.artifactDigest: digest (${artifactDigest}) does not match artifact ${JSON.stringify(expectedRole)} digest (${artifact.digest})`,
      );
    }
    if (artifact.mediaType !== 'text/html') {
      throw new ContractError(
        `${itemWhere}: artifact ${JSON.stringify(expectedRole)} requires mediaType "text/html", got ${fmt(artifact.mediaType)}`,
      );
    }
    matchedRoles.add(expectedRole);
    return {
      path: pagePath,
      artifactDigest,
      ...(explicitRole !== undefined ? { role: explicitRole } : {}),
    };
  });

  for (const artifact of artifacts) {
    if (artifact.role.startsWith(PUBLIC_PAGE_ROLE_PREFIX) && !matchedRoles.has(artifact.role)) {
      throw new ContractError(
        `composition-lock: artifact role ${JSON.stringify(artifact.role)} has no matching entry in ${where}`,
      );
    }
  }

  return items;
}

/**
 * Parse and validate a `build-info.json` trace document. This is provenance
 * metadata only: it is never part of the composition lock and never
 * participates in any digest. Unknown extra fields are ignored; the fields
 * below must all be present and well-formed.
 */
export function parseBuildInfo(input: unknown): BuildInfo {
  const root = expectObject(input, 'build-info');
  expectSchemaVersion(root.schemaVersion, 'build-info');
  const builtAt = expectNonEmptyString(root.builtAt, 'build-info.builtAt');
  const pluginDirsRaw = expectObject(root.pluginDirs, 'build-info.pluginDirs');
  const pluginDirs: Record<string, string> = {};
  for (const id of Object.getOwnPropertyNames(pluginDirsRaw)) {
    if (id.length === 0) {
      throw new ContractError('build-info.pluginDirs: plugin ids must be non-empty strings');
    }
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') {
      throw new ContractError(`build-info.pluginDirs: forbidden plugin id ${JSON.stringify(id)}`);
    }
    pluginDirs[id] = expectNonEmptyString(pluginDirsRaw[id], `build-info.pluginDirs["${id}"]`);
  }
  const kernelVersion = expectPattern(
    root.kernelVersion,
    'build-info.kernelVersion',
    VERSION_PATTERN,
    VERSION_DESCRIPTION,
  );
  const esbuildVersion = expectNonEmptyString(root.esbuildVersion, 'build-info.esbuildVersion');
  return { schemaVersion: 1, builtAt, pluginDirs, kernelVersion, esbuildVersion };
}
