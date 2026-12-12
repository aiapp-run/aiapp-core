// Pure export-impact classifier (Z172).
//
// Strictly pure: performs zero filesystem, database, clock, or environment I/O.
// Transforms raw read-only catalog facts (structurally compatible with Z171's
// ok-state snapshot) into a deterministically ordered export-impact report
// aligned with Z17-LANES.md.

import { forbiddenJsonKeyOf, parseSafeJson } from '../../contracts/safe-json.js';

// Input Types (structurally compatible with Z171 ok-state raw facts)

export interface ExportImpactQuery {
  readonly sourceKind?: string;
  readonly packageId: string;
  /** Supports either `version` (CLI/contract) or `packageVersion` (SQL/Z171). */
  readonly version?: string;
  readonly packageVersion?: string;
  readonly exportName: string;
}

export interface ExportDependencyDeclInput {
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
}

export interface ExportRegistrationInput {
  readonly sourceKind: string;
  readonly packageId: string;
  /** Supports either `version` or `packageVersion`. */
  readonly version?: string;
  readonly packageVersion?: string;
  readonly exportName: string;
  readonly exportKind: string;
  readonly interfaceVersion?: number | null;
  readonly artifactDigest: string;
  readonly mediaType?: string;
  readonly byteSize?: number;
  readonly dependenciesJson?: string;
  readonly dependencies?: readonly ExportDependencyDeclInput[] | null;
  readonly providerAppId?: string | null;
  readonly revoked: boolean | number;
  readonly createdAt?: string;
}

export interface ReleaseExportDepInput {
  readonly releaseId: string;
  readonly sourceKind?: string;
  readonly packageId: string;
  /** Supports either `version` or `packageVersion`. */
  readonly version?: string;
  readonly packageVersion?: string;
  readonly exportName: string;
  readonly exportKind?: string;
  readonly scope?: string | null;
  readonly artifactDigest?: string;
  readonly direct: boolean | number;
}

export interface ParsedLockExportDepInput {
  readonly sourceKind?: string;
  readonly packageId: string;
  readonly version?: string;
  readonly packageVersion?: string;
  readonly exportName: string;
  readonly exportKind?: string;
  readonly scope?: string | null;
  readonly artifactDigest?: string;
  readonly direct?: boolean | number;
  readonly asRole?: string | null;
}

export interface ParsedLockAssembledExportInput {
  readonly packageId: string;
  readonly version?: string;
  readonly packageVersion?: string;
  readonly exportName: string;
  readonly asRole?: string | null;
  readonly artifactDigest?: string;
}

export interface ParsedLockPluginInput {
  readonly id: string;
  readonly version: string;
  readonly selectedExports?: readonly string[];
}

export interface ParsedLockServiceRefInput {
  readonly alias?: string;
  readonly providerAppId: string;
  readonly exportName: string;
  readonly interfaceVersion?: number;
}

export interface ParsedReleaseLockInput {
  readonly schemaVersion?: number | null;
  readonly exportDeps?: readonly ParsedLockExportDepInput[] | null;
  readonly assembledExports?: readonly ParsedLockAssembledExportInput[] | null;
  readonly artifactRoles?: readonly string[] | null;
  readonly plugins?: readonly ParsedLockPluginInput[] | null;
  readonly serviceRefs?: readonly ParsedLockServiceRefInput[] | null;
}

export interface ReleaseFactInput {
  readonly releaseId?: string;
  readonly id?: string;
  readonly appId: string;
  readonly environment: string;
  readonly kernelVersion?: string;
  readonly lockDigest?: string;
  readonly revoked?: boolean | number;
  readonly createdAt?: string;
  /** Pre-parsed lock corroboration facts (Z171 shape). */
  readonly lock?: ParsedReleaseLockInput | null;
  /** Raw `releases.lock_json` string (supported when `lock` is omitted). */
  readonly lockJson?: string | null;
}

export interface AppFactInput {
  readonly id?: string;
  readonly appId?: string;
  readonly name?: string;
  readonly createdAt?: string;
}

export interface AppEnvironmentFactInput {
  readonly appId: string;
  readonly environment: string;
  readonly activeReleaseId: string | null;
  readonly releaseGeneration?: number;
}

export interface EntryFactInput {
  readonly origin: string;
  readonly appId: string;
  readonly environment: string;
  readonly revoked: boolean | number;
  readonly createdAt?: string;
  readonly bindingGeneration?: number | null;
  readonly isCanonical?: boolean | number | null;
}

export interface RevokedAppServiceFactInput {
  readonly appId: string;
  readonly environment: string;
  readonly exportName: string;
  readonly interfaceVersion: number;
  readonly revokedAt?: string;
}

export type OtherRegisteredVersionInput =
  | string
  | {
      readonly version?: string;
      readonly packageVersion?: string;
      readonly exportName?: string;
      readonly revoked?: boolean | number;
    };

export type UnprovableFactInput =
  | string
  | {
      readonly scope?: string;
      readonly appId?: string;
      readonly environment?: string;
      readonly releaseId?: string;
      readonly reason?: string;
      readonly message?: string;
      readonly detail?: string;
    };

export interface ClassifyInput {
  readonly status?: 'ok';
  readonly query?: ExportImpactQuery;
  readonly registration: ExportRegistrationInput | null;
  readonly depRows: readonly ReleaseExportDepInput[];
  readonly otherSamePackageDepRows?: readonly ReleaseExportDepInput[];
  readonly releasesById:
    | ReadonlyMap<string, ReleaseFactInput>
    | Readonly<Record<string, ReleaseFactInput>>;
  readonly appsById:
    | ReadonlyMap<string, AppFactInput>
    | Readonly<Record<string, AppFactInput>>;
  readonly appEnvironments: readonly AppEnvironmentFactInput[];
  readonly entries: readonly EntryFactInput[];
  readonly otherRegisteredVersions: readonly OtherRegisteredVersionInput[];
  readonly revokedAppServices?: readonly RevokedAppServiceFactInput[];
  readonly unprovable: readonly UnprovableFactInput[];
}

// Output Types (aligned with Z17-LANES.md & CLI contract)

export type ExportDependencyScope = 'static' | 'host' | 'both' | 'unknown';

export type ExportDependencyKind = 'direct' | 'indirect';

export type NotImpactedReason =
  | 'selects-other-export-of-same-package'
  | 'service-caller-only'
  | 'no-reference';

export interface ClassifiedQuery {
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
}

export interface ClassifiedRegistration {
  readonly sourceKind: string;
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
  readonly exportKind: string;
  readonly interfaceVersion: number | null;
  readonly artifactDigest: string;
  readonly mediaType: string | null;
  readonly byteSize: number | null;
  readonly providerAppId: string | null;
  readonly revoked: boolean;
  readonly createdAt: string | null;
}

export interface ImpactedEntry {
  readonly origin: string;
  readonly revoked: boolean;
  readonly isCanonical: boolean | null;
}

export interface ImpactCurrentRelease {
  readonly releaseId: string;
  readonly releaseRevoked: boolean;
  readonly entryRevoked: boolean;
  readonly direct: boolean;
  readonly scope: ExportDependencyScope;
  readonly dependencyKind: ExportDependencyKind;
}

export interface ImpactHistoricalRelease {
  readonly releaseId: string;
  readonly revoked: boolean;
  readonly direct: boolean;
  readonly scope: ExportDependencyScope;
  readonly dependencyKind: ExportDependencyKind;
}

export interface ImpactedEnvironment {
  readonly environment: string;
  readonly entries: ImpactedEntry[];
  readonly current: ImpactCurrentRelease | null;
  readonly historicalReleases: ImpactHistoricalRelease[];
}

export interface ImpactedApp {
  readonly appId: string;
  readonly environments: ImpactedEnvironment[];
}

export interface NotImpactedApp {
  readonly appId: string;
  readonly reason: NotImpactedReason;
  readonly detail: string;
}

export interface ClassifyOutput {
  readonly query: ClassifiedQuery;
  readonly status: 'ok';
  readonly registrationMissing: boolean;
  readonly registration: ClassifiedRegistration | null;
  readonly otherRegisteredVersions: string[];
  readonly impactedApps: ImpactedApp[];
  readonly notImpacted: NotImpactedApp[];
  readonly notes: string[];
  readonly unprovable: string[];
}

// Internal Normalized Structures

interface NormalizedTarget {
  readonly sourceKind: string;
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
  readonly label: string;
}

interface NormalizedDepRow {
  readonly releaseId: string;
  readonly sourceKind: string;
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
  readonly scope: string | null;
  readonly direct: boolean;
}

interface NormalizedLockExportDep {
  readonly sourceKind: string;
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
  readonly scope: string | null;
  readonly direct: boolean | null;
  readonly asRole: string | null;
}

interface NormalizedLockAssembledExport {
  readonly packageId: string;
  readonly version: string;
  readonly exportName: string;
  readonly asRole: string | null;
}

interface NormalizedLockPlugin {
  readonly id: string;
  readonly version: string;
  readonly selectedExports: readonly string[];
}

interface NormalizedLockServiceRef {
  readonly alias: string | null;
  readonly providerAppId: string;
  readonly exportName: string;
  readonly interfaceVersion: number | null;
}

interface NormalizedLock {
  readonly state: 'present' | 'missing' | 'invalid';
  readonly parseError: string | null;
  readonly exportDepsPresent: boolean;
  readonly exportDeps: readonly NormalizedLockExportDep[];
  readonly assembledExportsPresent: boolean;
  readonly assembledExports: readonly NormalizedLockAssembledExport[];
  readonly plugins: readonly NormalizedLockPlugin[];
  readonly serviceRefs: readonly NormalizedLockServiceRef[];
  readonly invalidLockFields: readonly string[];
}

interface NormalizedRelease {
  readonly releaseId: string;
  readonly appId: string;
  readonly environment: string;
  readonly revoked: boolean;
  readonly lock: NormalizedLock;
}

interface NormalizedEntry {
  readonly origin: string;
  readonly appId: string;
  readonly environment: string;
  readonly revoked: boolean;
  readonly isCanonical: boolean | null;
}

interface ReleaseDependencyAssessment {
  readonly release: NormalizedRelease;
  readonly direct: boolean;
  readonly scope: ExportDependencyScope;
  readonly dependencyKind: ExportDependencyKind;
}

// Pure Helpers

const STATIC_AS_ROLES = new Set<string>(['shell', 'public-detail', 'public-page', 'view', 'client']);

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toBool(value: boolean | number | null | undefined): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return false;
}

function toNullableBool(value: boolean | number | null | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  return toBool(value);
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function invalidLock(parseError: string): NormalizedLock {
  return {
    state: 'invalid',
    parseError,
    exportDepsPresent: false,
    exportDeps: [],
    assembledExportsPresent: false,
    assembledExports: [],
    plugins: [],
    serviceRefs: [],
    invalidLockFields: [],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function toMap<T>(
  source: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined,
): Map<string, T> {
  const result = new Map<string, T>();
  if (source === undefined) return result;
  if (source instanceof Map) {
    for (const [k, v] of source.entries()) {
      result.set(k, v);
    }
    return result;
  }
  for (const [key, value] of Object.entries(source).sort(([left], [right]) => compareStrings(left, right))) {
    if (value !== undefined) {
      result.set(key, value);
    }
  }
  return result;
}

function mapAsRoleToScope(asRole: string): 'static' | 'host' | null {
  if (asRole === 'host') return 'host';
  if (STATIC_AS_ROLES.has(asRole)) return 'static';
  return null;
}

function formatUnprovableInput(item: UnprovableFactInput): string | null {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const parts: string[] = [];
  if (typeof item.appId === 'string' && item.appId.length > 0) parts.push(`app=${item.appId}`);
  if (typeof item.environment === 'string' && item.environment.length > 0) parts.push(`env=${item.environment}`);
  if (typeof item.releaseId === 'string' && item.releaseId.length > 0) parts.push(`release=${item.releaseId}`);
  if (typeof item.scope === 'string' && item.scope.length > 0) parts.push(`scope=${item.scope}`);
  const detail = item.reason ?? item.message ?? item.detail;
  if (typeof detail === 'string' && detail.trim().length > 0) parts.push(detail.trim());
  return parts.length > 0 ? parts.join(' | ') : null;
}

function addUniqueNote(notes: string[], note: string): void {
  const trimmed = note.trim();
  if (trimmed.length === 0) return;
  if (!notes.includes(trimmed)) {
    notes.push(trimmed);
  }
}

function resolveTarget(input: ClassifyInput, queryArg?: ExportImpactQuery): NormalizedTarget {
  const q = queryArg ?? input.query;
  const reg = input.registration;
  const sourceKind = q?.sourceKind ?? reg?.sourceKind ?? 'local';
  const packageId = q?.packageId ?? reg?.packageId ?? '';
  const version = q?.version ?? q?.packageVersion ?? reg?.version ?? reg?.packageVersion ?? '';
  const exportName = q?.exportName ?? reg?.exportName ?? '';
  const label =
    packageId.length > 0 || version.length > 0 || exportName.length > 0
      ? `${packageId}@${version}#${exportName}`
      : '<unspecified-export>';

  return {
    sourceKind,
    packageId,
    version,
    exportName,
    label,
  };
}

function normalizeRegistration(
  reg: ExportRegistrationInput | null,
  target: NormalizedTarget,
): ClassifiedRegistration | null {
  if (reg === null) return null;
  return {
    sourceKind: reg.sourceKind || target.sourceKind,
    packageId: reg.packageId || target.packageId,
    version: reg.version ?? reg.packageVersion ?? target.version,
    exportName: reg.exportName || target.exportName,
    exportKind: reg.exportKind,
    interfaceVersion: reg.interfaceVersion ?? null,
    artifactDigest: reg.artifactDigest,
    mediaType: reg.mediaType ?? null,
    byteSize: reg.byteSize ?? null,
    providerAppId: reg.providerAppId ?? null,
    revoked: toBool(reg.revoked),
    createdAt: reg.createdAt ?? null,
  };
}

function normalizeOtherRegisteredVersions(
  items: readonly OtherRegisteredVersionInput[] | undefined,
  targetVersion: string,
): string[] {
  const versions = new Set<string>();
  for (const item of items ?? []) {
    const version =
      typeof item === 'string' ? item : (item.version ?? item.packageVersion ?? '');
    if (version.length > 0 && version !== targetVersion) {
      versions.add(version);
    }
  }
  return [...versions].sort(compareStrings);
}

function parseNormalizedLock(raw: ReleaseFactInput): NormalizedLock {
  let obj: Record<string, unknown> | null = null;

  if (raw.lock !== undefined) {
    if (raw.lock === null) {
      return {
        state: 'missing',
        parseError: null,
        exportDepsPresent: false,
        exportDeps: [],
        assembledExportsPresent: false,
        assembledExports: [],
        plugins: [],
        serviceRefs: [],
        invalidLockFields: [],
      };
    }
    if (isPlainRecord(raw.lock)) {
      obj = Object.fromEntries(Object.entries(raw.lock));
    } else {
      return {
        state: 'invalid',
        parseError: 'lock field is not a plain object',
        exportDepsPresent: false,
        exportDeps: [],
        assembledExportsPresent: false,
        assembledExports: [],
        plugins: [],
        serviceRefs: [],
        invalidLockFields: [],
      };
    }
  } else if (raw.lockJson !== undefined && raw.lockJson !== null) {
    const trimmed = raw.lockJson.trim();
    if (trimmed.length === 0) {
      return {
        state: 'missing',
        parseError: null,
        exportDepsPresent: false,
        exportDeps: [],
        assembledExportsPresent: false,
        assembledExports: [],
        plugins: [],
        serviceRefs: [],
        invalidLockFields: [],
      };
    }
    try {
      const parsed: unknown = parseSafeJson(trimmed);
      if (!isPlainRecord(parsed)) {
        return invalidLock('lock_json root is not a JSON object');
      }
      obj = parsed;
    } catch (err: unknown) {
      if (forbiddenJsonKeyOf(err)) {
        return invalidLock('lock_json root is not a JSON object');
      }
      const msg = err instanceof Error ? err.message : String(err);
      return invalidLock(`lock_json parse error: ${msg}`);
    }
  } else {
    return {
      state: 'missing',
      parseError: null,
      exportDepsPresent: false,
      exportDeps: [],
      assembledExportsPresent: false,
      assembledExports: [],
      plugins: [],
      serviceRefs: [],
      invalidLockFields: [],
    };
  }

  const invalidLockFields: string[] = [];

  // Parse lock.exportDeps
  const exportDeps: NormalizedLockExportDep[] = [];
  let exportDepsPresent = false;
  const rawExportDeps = obj['exportDeps'];
  if (rawExportDeps !== undefined && rawExportDeps !== null) {
    if (!Array.isArray(rawExportDeps)) {
      invalidLockFields.push('lock_json.exportDeps is not an array');
    } else {
      exportDepsPresent = true;
      for (let i = 0; i < rawExportDeps.length; i += 1) {
        const entry = rawExportDeps[i];
        if (!isPlainRecord(entry)) {
          invalidLockFields.push(`lock_json.exportDeps[${i}] is not an object`);
          continue;
        }
        const packageId = typeof entry['packageId'] === 'string' ? entry['packageId'] : '';
        const version =
          typeof entry['version'] === 'string'
            ? entry['version']
            : typeof entry['packageVersion'] === 'string'
              ? entry['packageVersion']
              : '';
        const exportName = typeof entry['exportName'] === 'string' ? entry['exportName'] : '';
        if (packageId.length === 0 || version.length === 0 || exportName.length === 0) {
          invalidLockFields.push(`lock_json.exportDeps[${i}] is missing packageId/version/exportName`);
          continue;
        }
        const sourceKind =
          typeof entry['sourceKind'] === 'string' && entry['sourceKind'].length > 0
            ? entry['sourceKind']
            : 'local';
        const scope =
          typeof entry['scope'] === 'string' && entry['scope'].length > 0 ? entry['scope'] : null;
        const rawDirect = entry['direct'];
        const direct =
          typeof rawDirect === 'boolean'
            ? rawDirect
            : typeof rawDirect === 'number'
              ? rawDirect !== 0
              : null;
        const asRole =
          typeof entry['asRole'] === 'string' && entry['asRole'].length > 0
            ? entry['asRole']
            : null;
        exportDeps.push({
          sourceKind,
          packageId,
          version,
          exportName,
          scope,
          direct,
          asRole,
        });
      }
    }
  }

  // Parse lock.assembledExports (optional corroboration source carrying asRole)
  const assembledExports: NormalizedLockAssembledExport[] = [];
  let assembledExportsPresent = false;
  const rawAssembled = obj['assembledExports'];
  if (rawAssembled !== undefined && rawAssembled !== null) {
    if (!Array.isArray(rawAssembled)) {
      invalidLockFields.push('lock_json.assembledExports is not an array');
    } else {
      assembledExportsPresent = true;
      for (let i = 0; i < rawAssembled.length; i += 1) {
        const entry = rawAssembled[i];
        if (!isPlainRecord(entry)) {
          invalidLockFields.push(`lock_json.assembledExports[${i}] is not an object`);
          continue;
        }
        const packageId = typeof entry['packageId'] === 'string' ? entry['packageId'] : '';
        const version =
          typeof entry['version'] === 'string'
            ? entry['version']
            : typeof entry['packageVersion'] === 'string'
              ? entry['packageVersion']
              : '';
        const exportName = typeof entry['exportName'] === 'string' ? entry['exportName'] : '';
        if (packageId.length === 0 || version.length === 0 || exportName.length === 0) {
          invalidLockFields.push(`lock_json.assembledExports[${i}] is missing packageId/version/exportName`);
          continue;
        }
        const asRole =
          typeof entry['asRole'] === 'string' && entry['asRole'].length > 0
            ? entry['asRole']
            : null;
        assembledExports.push({
          packageId,
          version,
          exportName,
          asRole,
        });
      }
    }
  }

  // Parse lock.plugins
  const plugins: NormalizedLockPlugin[] = [];
  const rawPlugins = obj['plugins'];
  if (rawPlugins !== undefined && rawPlugins !== null) {
    if (!Array.isArray(rawPlugins)) {
      invalidLockFields.push('lock_json.plugins is not an array');
    } else {
      for (const entry of rawPlugins) {
        if (!isPlainRecord(entry)) continue;
        const id = typeof entry['id'] === 'string' ? entry['id'] : '';
        const version = typeof entry['version'] === 'string' ? entry['version'] : '';
        if (id.length === 0 || version.length === 0) continue;
        const selectedRaw = entry['selectedExports'];
        const selectedExports: string[] = [];
        if (Array.isArray(selectedRaw)) {
          for (const exp of selectedRaw) {
            if (typeof exp === 'string' && exp.length > 0) {
              selectedExports.push(exp);
            }
          }
        }
        plugins.push({ id, version, selectedExports });
      }
    }
  }

  // Parse lock.serviceRefs
  const serviceRefs: NormalizedLockServiceRef[] = [];
  const rawServiceRefs = obj['serviceRefs'];
  if (rawServiceRefs !== undefined && rawServiceRefs !== null) {
    if (!Array.isArray(rawServiceRefs)) {
      invalidLockFields.push('lock_json.serviceRefs is not an array');
    } else {
      for (const entry of rawServiceRefs) {
        if (!isPlainRecord(entry)) continue;
        const providerAppId = typeof entry['providerAppId'] === 'string' ? entry['providerAppId'] : '';
        const exportName = typeof entry['exportName'] === 'string' ? entry['exportName'] : '';
        if (providerAppId.length === 0 || exportName.length === 0) continue;
        const alias =
          typeof entry['alias'] === 'string' && entry['alias'].length > 0 ? entry['alias'] : null;
        const interfaceVersion =
          typeof entry['interfaceVersion'] === 'number' &&
          Number.isSafeInteger(entry['interfaceVersion']) &&
          entry['interfaceVersion'] >= 1
            ? entry['interfaceVersion']
            : null;
        serviceRefs.push({ alias, providerAppId, exportName, interfaceVersion });
      }
    }
  }

  return {
    state: 'present',
    parseError: null,
    exportDepsPresent,
    exportDeps,
    assembledExportsPresent,
    assembledExports,
    plugins,
    serviceRefs,
    invalidLockFields,
  };
}

function normalizeDepRow(raw: ReleaseExportDepInput): NormalizedDepRow {
  const version = raw.version ?? raw.packageVersion ?? '';
  const sourceKind =
    typeof raw.sourceKind === 'string' && raw.sourceKind.length > 0 ? raw.sourceKind : 'local';
  const scope =
    typeof raw.scope === 'string' && raw.scope.trim().length > 0 ? raw.scope.trim() : null;
  return {
    releaseId: raw.releaseId,
    sourceKind,
    packageId: raw.packageId,
    version,
    exportName: raw.exportName,
    scope,
    direct: toBool(raw.direct),
  };
}

function hasExistingUnprovableForRelease(
  existing: readonly string[],
  releaseId: string,
  keyword: string,
): boolean {
  return existing.some((line) => line.includes(releaseId) && line.includes(keyword));
}

function assessReleaseDependency(
  release: NormalizedRelease,
  depRows: readonly NormalizedDepRow[],
  target: NormalizedTarget,
  existingUnprovable: readonly string[],
  unprovableOut: Set<string>,
): ReleaseDependencyAssessment {
  const prefix = `app=${release.appId} env=${release.environment} release=${release.releaseId}`;
  const direct = depRows.some((row) => row.direct);
  const dependencyKind: ExportDependencyKind = direct ? 'direct' : 'indirect';

  const depScopeSet = new Set<'static' | 'host'>();
  const depDirectByScope = new Map<'static' | 'host', boolean>();
  let hasInvalidDepScope = false;

  for (const row of depRows) {
    if (row.scope === 'static' || row.scope === 'host') {
      depScopeSet.add(row.scope);
      const prev = depDirectByScope.get(row.scope) ?? false;
      depDirectByScope.set(row.scope, prev || row.direct);
    } else {
      hasInvalidDepScope = true;
      if (!hasExistingUnprovableForRelease(existingUnprovable, release.releaseId, 'scope')) {
        unprovableOut.add(
          `${prefix}: release_export_deps has missing or unrecognized scope ${JSON.stringify(row.scope)} for ${target.label}`,
        );
      }
    }
  }

  const lock = release.lock;
  const lockAsRoleScopes = new Set<'static' | 'host'>();
  const lockAsRoleRaw = new Set<string>();
  const lockExportDepScopes = new Set<'static' | 'host'>();
  let lockMatchedTarget = false;
  let hasInvalidLockScope = false;

  if (lock.state === 'missing') {
    if (!hasExistingUnprovableForRelease(existingUnprovable, release.releaseId, 'lock_json')) {
      unprovableOut.add(
        `${prefix}: lock_json is missing; cannot corroborate scope/asRole for ${target.label}`,
      );
    }
  } else if (lock.state === 'invalid') {
    if (!hasExistingUnprovableForRelease(existingUnprovable, release.releaseId, 'lock_json')) {
      unprovableOut.add(
        `${prefix}: ${lock.parseError ?? 'lock_json is unparseable'}; cannot corroborate scope/asRole for ${target.label}`,
      );
    }
  } else {
    for (const fieldErr of lock.invalidLockFields) {
      unprovableOut.add(`${prefix}: ${fieldErr}`);
    }

    for (const item of lock.assembledExports) {
      if (
        item.packageId === target.packageId &&
        item.version === target.version &&
        item.exportName === target.exportName
      ) {
        lockMatchedTarget = true;
        if (item.asRole !== null) {
          const mapped = mapAsRoleToScope(item.asRole);
          if (mapped === null) {
            hasInvalidLockScope = true;
            unprovableOut.add(
              `${prefix}: lock_json.assembledExports has unrecognized asRole ${JSON.stringify(item.asRole)} for ${target.label}`,
            );
          } else {
            lockAsRoleScopes.add(mapped);
            lockAsRoleRaw.add(item.asRole);
          }
        }
      }
    }

    for (const item of lock.exportDeps) {
      if (
        item.sourceKind === target.sourceKind &&
        item.packageId === target.packageId &&
        item.version === target.version &&
        item.exportName === target.exportName
      ) {
        lockMatchedTarget = true;
        if (item.asRole !== null) {
          const mapped = mapAsRoleToScope(item.asRole);
          if (mapped === null) {
            hasInvalidLockScope = true;
            unprovableOut.add(
              `${prefix}: lock_json.exportDeps has unrecognized asRole ${JSON.stringify(item.asRole)} for ${target.label}`,
            );
          } else {
            lockAsRoleScopes.add(mapped);
            lockAsRoleRaw.add(item.asRole);
          }
        }
        if (item.scope === 'static' || item.scope === 'host') {
          lockExportDepScopes.add(item.scope);
          const depDirect = depDirectByScope.get(item.scope);
          if (depDirect !== undefined && item.direct !== null && item.direct !== depDirect) {
            unprovableOut.add(
              `${prefix}: direct flag mismatch for ${target.label} (scope=${item.scope}): release_export_deps.direct=${String(depDirect)} vs lock_json.exportDeps.direct=${String(item.direct)}`,
            );
          }
        } else if (item.scope !== null) {
          hasInvalidLockScope = true;
          unprovableOut.add(
            `${prefix}: lock_json.exportDeps has unrecognized scope ${JSON.stringify(item.scope)} for ${target.label}`,
          );
        }
      }
    }

    if (!lockMatchedTarget) {
      if (lock.exportDepsPresent) {
        unprovableOut.add(
          `${prefix}: lock_json.exportDeps does not list ${target.label}; cannot corroborate scope from lock_json`,
        );
      } else if (!lock.assembledExportsPresent) {
        if (!hasExistingUnprovableForRelease(existingUnprovable, release.releaseId, 'exportDeps')) {
          unprovableOut.add(
            `${prefix}: lock_json omits exportDeps/assembledExports; cannot corroborate scope/asRole for ${target.label}`,
          );
        }
      }
    }
  }

  // Detect conflicts between depRow scope and lock_json corroboration.
  let scopeConflict = false;

  if (depScopeSet.size > 0 && lockAsRoleScopes.size > 0) {
    // Any asRole mapped scope not present in depScopeSet contradicts depRow.
    const conflictingAsRole = [...lockAsRoleScopes].some((s) => !depScopeSet.has(s));
    if (conflictingAsRole) {
      scopeConflict = true;
      const depScopesSorted = [...depScopeSet].sort(compareStrings).join(',');
      const rolesSorted = [...lockAsRoleRaw].sort(compareStrings).join(',');
      const roleScopesSorted = [...lockAsRoleScopes].sort(compareStrings).join(',');
      unprovableOut.add(
        `${prefix}: scope conflict for ${target.label}: release_export_deps scope=[${depScopesSorted}] conflicts with lock_json asRole=[${rolesSorted}] (mapped=[${roleScopesSorted}])`,
      );
    }
  }

  if (depScopeSet.size > 0 && lockExportDepScopes.size > 0) {
    const depSorted = [...depScopeSet].sort(compareStrings);
    const lockSorted = [...lockExportDepScopes].sort(compareStrings);
    const sameSet =
      depSorted.length === lockSorted.length &&
      depSorted.every((val, idx) => val === lockSorted[idx]);
    if (!sameSet) {
      scopeConflict = true;
      unprovableOut.add(
        `${prefix}: scope conflict for ${target.label}: release_export_deps scope=[${depSorted.join(',')}] conflicts with lock_json.exportDeps scope=[${lockSorted.join(',')}]`,
      );
    }
  }

  let scope: ExportDependencyScope;
  if (hasInvalidDepScope || depScopeSet.size === 0 || scopeConflict || hasInvalidLockScope) {
    scope = 'unknown';
  } else if (depScopeSet.has('static') && depScopeSet.has('host')) {
    scope = 'both';
  } else if (depScopeSet.has('static')) {
    scope = 'static';
  } else {
    scope = 'host';
  }

  return {
    release,
    direct,
    scope,
    dependencyKind,
  };
}

// Main Pure Classifier

/**
 * Purely classifies export-impact facts from a catalog snapshot into
 * `impactedApps`, `notImpacted`, `notes`, and `unprovable`.
 *
 * Accepts an optional second `query` argument so callers (such as CLI runners
 * passing Z171's read snapshot alongside CLI query args) work without adapters,
 * while single-argument `classifyExportImpact(input)` calls read `input.query`
 * or fall back to `input.registration`.
 */
export function classifyExportImpact(
  input: ClassifyInput,
  queryArg?: ExportImpactQuery,
): ClassifyOutput {
  const target = resolveTarget(input, queryArg);
  const registration = normalizeRegistration(input.registration, target);
  const registrationMissing = registration === null;
  const otherRegisteredVersions = normalizeOtherRegisteredVersions(
    input.otherRegisteredVersions,
    target.version,
  );

  // Seed unprovable set with reader-provided items (preserving raw text).
  const initialUnprovable: string[] = [];
  const unprovableSet = new Set<string>();
  for (const item of input.unprovable ?? []) {
    const formatted = formatUnprovableInput(item);
    if (formatted !== null) {
      initialUnprovable.push(formatted);
      unprovableSet.add(formatted);
    }
  }

  const notes: string[] = [];

  // Normalize releasesById and group releases by appId and (appId, environment).
  const rawReleasesMap = toMap(input.releasesById);
  const releasesById = new Map<string, NormalizedRelease>();
  const releasesByAppId = new Map<string, NormalizedRelease[]>();

  for (const [mapKey, raw] of rawReleasesMap.entries()) {
    const releaseId = raw.releaseId ?? raw.id ?? mapKey;
    const normalized: NormalizedRelease = {
      releaseId,
      appId: raw.appId,
      environment: raw.environment,
      revoked: toBool(raw.revoked),
      lock: parseNormalizedLock(raw),
    };
    releasesById.set(releaseId, normalized);
    const list = releasesByAppId.get(normalized.appId);
    if (list === undefined) {
      releasesByAppId.set(normalized.appId, [normalized]);
    } else {
      list.push(normalized);
    }
  }

  for (const list of releasesByAppId.values()) {
    list.sort((a, b) => compareStrings(a.releaseId, b.releaseId));
  }

  // Normalize appsById (read-only lookup for dangling checks).
  const appsMap = toMap(input.appsById);

  // Normalize entries grouped by appId and by (appId, environment), deduplicated by origin.
  const entriesByAppId = new Map<string, NormalizedEntry[]>();
  const entriesByAppEnv = new Map<string, Map<string, NormalizedEntry>>();

  for (const raw of input.entries ?? []) {
    const entry: NormalizedEntry = {
      origin: raw.origin,
      appId: raw.appId,
      environment: raw.environment,
      revoked: toBool(raw.revoked),
      isCanonical: toNullableBool(raw.isCanonical),
    };
    const appEnvKey = `${entry.appId}\0${entry.environment}`;
    let envMap = entriesByAppEnv.get(appEnvKey);
    if (envMap === undefined) {
      envMap = new Map<string, NormalizedEntry>();
      entriesByAppEnv.set(appEnvKey, envMap);
    }
    const existing = envMap.get(entry.origin);
    if (existing === undefined) {
      envMap.set(entry.origin, entry);
      const appList = entriesByAppId.get(entry.appId);
      if (appList === undefined) {
        entriesByAppId.set(entry.appId, [entry]);
      } else {
        appList.push(entry);
      }
    }
  }

  // Index app_environments by (appId, environment).
  const activeReleaseByAppEnv = new Map<string, string | null>();
  const unprovablePointerAppIds = new Set<string>();

  for (const envRow of input.appEnvironments ?? []) {
    const appEnvKey = `${envRow.appId}\0${envRow.environment}`;
    activeReleaseByAppEnv.set(appEnvKey, envRow.activeReleaseId);

    if (envRow.activeReleaseId !== null && !releasesById.has(envRow.activeReleaseId)) {
      unprovablePointerAppIds.add(envRow.appId);
      if (
        !hasExistingUnprovableForRelease(
          initialUnprovable,
          envRow.activeReleaseId,
          'does not exist in releases',
        )
      ) {
        unprovableSet.add(
          `app=${envRow.appId} env=${envRow.environment}: app_environments.active_release_id "${envRow.activeReleaseId}" does not exist in releases`,
        );
      }
    } else if (envRow.activeReleaseId !== null) {
      const targetRelease = releasesById.get(envRow.activeReleaseId);
      if (
        targetRelease !== undefined &&
        (targetRelease.appId !== envRow.appId || targetRelease.environment !== envRow.environment)
      ) {
        unprovablePointerAppIds.add(envRow.appId);
        unprovableSet.add(
          `app=${envRow.appId} env=${envRow.environment}: app_environments.active_release_id "${envRow.activeReleaseId}" belongs to ${targetRelease.appId}/${targetRelease.environment}`,
        );
      }
    }

    if (appsMap.size > 0 && !appsMap.has(envRow.appId)) {
      const alreadyNoted = initialUnprovable.some(
        (line) => line.includes(envRow.appId) && line.includes('apps'),
      );
      if (!alreadyNoted) {
        unprovableSet.add(
          `app=${envRow.appId} env=${envRow.environment}: app_environments references app "${envRow.appId}" missing from apps table`,
        );
      }
    }
  }

  // Partition all depRows (from both depRows and optional otherSamePackageDepRows).
  const targetDepsByReleaseId = new Map<string, NormalizedDepRow[]>();
  const samePackageOtherDepsByReleaseId = new Map<string, NormalizedDepRow[]>();
  const seenDepKeys = new Set<string>();

  const allDepInputs: ReleaseExportDepInput[] = [
    ...(input.depRows ?? []),
    ...(input.otherSamePackageDepRows ?? []),
  ];

  for (const raw of allDepInputs) {
    const dep = normalizeDepRow(raw);
    const dedupKey = `${dep.releaseId}\0${dep.sourceKind}\0${dep.packageId}\0${dep.version}\0${dep.exportName}\0${dep.scope ?? ''}\0${dep.direct ? '1' : '0'}`;
    if (seenDepKeys.has(dedupKey)) continue;
    seenDepKeys.add(dedupKey);

    const exactPackage = dep.packageId === target.packageId;
    const exactVersion = dep.version === target.version;
    const exactExport = dep.exportName === target.exportName;
    const exactSource = dep.sourceKind === target.sourceKind;

    if (exactPackage && exactVersion && exactExport && exactSource) {
      const list = targetDepsByReleaseId.get(dep.releaseId);
      if (list === undefined) {
        targetDepsByReleaseId.set(dep.releaseId, [dep]);
      } else {
        list.push(dep);
      }
    } else if (exactPackage) {
      const list = samePackageOtherDepsByReleaseId.get(dep.releaseId);
      if (list === undefined) {
        samePackageOtherDepsByReleaseId.set(dep.releaseId, [dep]);
      } else {
        list.push(dep);
      }
    }
  }

  // Flag dangling release_export_deps rows pointing to unknown releaseIds.
  for (const releaseId of [...targetDepsByReleaseId.keys()].sort(compareStrings)) {
    if (!releasesById.has(releaseId)) {
      if (!hasExistingUnprovableForRelease(initialUnprovable, releaseId, 'does not exist in releases')) {
        unprovableSet.add(
          `release=${releaseId}: release_export_deps references release "${releaseId}" missing from releases`,
        );
      }
    }
  }

  // Check for lock_json claiming exact target dep when release_export_deps has no row.
  const unprovableTargetGapAppIds = new Set<string>();
  for (const release of [...releasesById.values()].sort((a, b) =>
    compareStrings(a.releaseId, b.releaseId),
  )) {
    if (targetDepsByReleaseId.has(release.releaseId)) continue;
    if (release.lock.state !== 'present') continue;
    const lockListsTarget = release.lock.exportDeps.some(
      (item) =>
        item.sourceKind === target.sourceKind &&
        item.packageId === target.packageId &&
        item.version === target.version &&
        item.exportName === target.exportName,
    );
    if (lockListsTarget) {
      unprovableTargetGapAppIds.add(release.appId);
      unprovableSet.add(
        `app=${release.appId} env=${release.environment} release=${release.releaseId}: lock_json.exportDeps lists ${target.label}, but release_export_deps has no matching row`,
      );
    }
  }

  // Registration-missing short-circuit for impactedApps
  const impactedApps: ImpactedApp[] = [];
  const impactedAppIdSet = new Set<string>();
  const orphanUnregisteredAppIds = new Set<string>();

  if (registrationMissing) {
    addUniqueNote(
      notes,
      `查无此导出：目录 published_exports 中未登记 ${target.label}（status 保持，由 CLI 层按 registration==null 映射为 not-registered）。`,
    );
    for (const [releaseId] of [...targetDepsByReleaseId.entries()].sort(([a], [b]) =>
      compareStrings(a, b),
    )) {
      const rel = releasesById.get(releaseId);
      if (rel !== undefined) {
        orphanUnregisteredAppIds.add(rel.appId);
        unprovableSet.add(
          `app=${rel.appId} env=${rel.environment} release=${releaseId}: release_export_deps references unregistered export ${target.label}`,
        );
      } else {
        unprovableSet.add(
          `release=${releaseId}: release_export_deps references unregistered export ${target.label}`,
        );
      }
    }
  } else {
    // Registration exists (active or revoked). `registration.revoked` is
    // standalone metadata and does NOT filter or alter impact classification.
    if (registration.revoked) {
      addUniqueNote(
        notes,
        `已登记导出 ${target.label} 在 published_exports 中已撤销 (revoked=true)，单列提示且不影响影响归类。`,
      );
    }

    // Group impacted releases by appId -> environment -> assessments[].
    const impactedByAppEnv = new Map<string, Map<string, ReleaseDependencyAssessment[]>>();

    for (const releaseId of [...targetDepsByReleaseId.keys()].sort(compareStrings)) {
      const release = releasesById.get(releaseId);
      if (release === undefined) continue;
      const depRows = targetDepsByReleaseId.get(releaseId);
      if (depRows === undefined || depRows.length === 0) continue;

      const assessment = assessReleaseDependency(
        release,
        depRows,
        target,
        initialUnprovable,
        unprovableSet,
      );

      let envMap = impactedByAppEnv.get(release.appId);
      if (envMap === undefined) {
        envMap = new Map<string, ReleaseDependencyAssessment[]>();
        impactedByAppEnv.set(release.appId, envMap);
      }
      const envList = envMap.get(release.environment);
      if (envList === undefined) {
        envMap.set(release.environment, [assessment]);
      } else {
        envList.push(assessment);
      }
    }

    const revokedCurrentTargets: string[] = [];

    for (const appId of [...impactedByAppEnv.keys()].sort(compareStrings)) {
      impactedAppIdSet.add(appId);
      const envMap = impactedByAppEnv.get(appId)!;
      const appEntries = entriesByAppId.get(appId) ?? [];
      // Contract: entryRevoked is true if ANY entry of this App is revoked.
      const appEntryRevoked = appEntries.some((entry) => entry.revoked);

      const environments: ImpactedEnvironment[] = [];
      for (const environment of [...envMap.keys()].sort(compareStrings)) {
        const assessments = envMap.get(environment)!;
        assessments.sort((a, b) => compareStrings(a.release.releaseId, b.release.releaseId));

        const appEnvKey = `${appId}\0${environment}`;
        const activeReleaseId = activeReleaseByAppEnv.get(appEnvKey) ?? null;

        // Deterministic sorted entries for this (appId, environment).
        const envEntryMap = entriesByAppEnv.get(appEnvKey);
        const sortedEntries: ImpactedEntry[] =
          envEntryMap === undefined
            ? []
            : [...envEntryMap.values()]
                .sort((a, b) => compareStrings(a.origin, b.origin))
                .map((e) => ({
                  origin: e.origin,
                  revoked: e.revoked,
                  isCanonical: e.isCanonical,
                }));

        let current: ImpactCurrentRelease | null = null;
        const historicalReleases: ImpactHistoricalRelease[] = [];

        for (const item of assessments) {
          if (activeReleaseId !== null && item.release.releaseId === activeReleaseId) {
            current = {
              releaseId: item.release.releaseId,
              releaseRevoked: item.release.revoked,
              entryRevoked: appEntryRevoked,
              direct: item.direct,
              scope: item.scope,
              dependencyKind: item.dependencyKind,
            };
            if (item.release.revoked) {
              revokedCurrentTargets.push(`${appId}/${environment}@${item.release.releaseId}`);
            }
          } else {
            historicalReleases.push({
              releaseId: item.release.releaseId,
              revoked: item.release.revoked,
              direct: item.direct,
              scope: item.scope,
              dependencyKind: item.dependencyKind,
            });
          }
        }

        environments.push({
          environment,
          entries: sortedEntries,
          current,
          historicalReleases,
        });
      }

      impactedApps.push({
        appId,
        environments,
      });
    }

    if (revokedCurrentTargets.length > 0) {
      revokedCurrentTargets.sort(compareStrings);
      addUniqueNote(notes, `当前指针指向已撤销发布: ${revokedCurrentTargets.join(', ')}。`);
    }
  }

  // Classify notImpacted[] (apps with releases in the catalog that do not
  // depend on the target export). Managed service calls NEVER enter impactedApps.
  const providerAppId = registration?.providerAppId ?? null;
  const revokedServices = input.revokedAppServices ?? [];

  // Candidate apps: all apps that have at least one release in releasesById,
  // plus any app explicitly present in revokedAppServices for this export/provider.
  const candidateNotImpactedAppIds = new Set<string>();
  for (const appId of releasesByAppId.keys()) {
    if (
      !impactedAppIdSet.has(appId) &&
      !orphanUnregisteredAppIds.has(appId) &&
      !unprovableTargetGapAppIds.has(appId)
    ) {
      candidateNotImpactedAppIds.add(appId);
    }
  }
  for (const svc of revokedServices) {
    if (
      !impactedAppIdSet.has(svc.appId) &&
      !orphanUnregisteredAppIds.has(svc.appId) &&
      !unprovableTargetGapAppIds.has(svc.appId) &&
      (svc.exportName === target.exportName ||
        (providerAppId !== null && svc.appId === providerAppId))
    ) {
      candidateNotImpactedAppIds.add(svc.appId);
    }
  }

  const notImpacted: NotImpactedApp[] = [];

  for (const appId of [...candidateNotImpactedAppIds].sort(compareStrings)) {
    const appReleases = releasesByAppId.get(appId) ?? [];

    // 1. Check `selects-other-export-of-same-package`:
    //    Any release depends on same packageId with a different exportName or version.
    const samePackageRefs = new Set<string>();
    for (const release of appReleases) {
      const otherDeps = samePackageOtherDepsByReleaseId.get(release.releaseId) ?? [];
      for (const dep of otherDeps) {
        samePackageRefs.add(`${dep.packageId}@${dep.version}#${dep.exportName}`);
      }

      if (release.lock.state === 'present') {
        for (const dep of release.lock.exportDeps) {
          if (
            dep.packageId === target.packageId &&
            (dep.version !== target.version || dep.exportName !== target.exportName)
          ) {
            samePackageRefs.add(`${dep.packageId}@${dep.version}#${dep.exportName}`);
          }
        }
        for (const assembled of release.lock.assembledExports) {
          if (
            assembled.packageId === target.packageId &&
            (assembled.version !== target.version || assembled.exportName !== target.exportName)
          ) {
            samePackageRefs.add(
              `${assembled.packageId}@${assembled.version}#${assembled.exportName}`,
            );
          }
        }
        for (const plugin of release.lock.plugins) {
          if (plugin.id !== target.packageId) continue;
          if (plugin.version !== target.version) {
            if (plugin.selectedExports.length > 0) {
              for (const exp of plugin.selectedExports) {
                samePackageRefs.add(`${plugin.id}@${plugin.version}#${exp}`);
              }
            } else {
              samePackageRefs.add(`${plugin.id}@${plugin.version}`);
            }
          } else {
            for (const exp of plugin.selectedExports) {
              if (exp !== target.exportName) {
                samePackageRefs.add(`${plugin.id}@${plugin.version}#${exp}`);
              }
            }
          }
        }
      }
    }

    if (samePackageRefs.size > 0) {
      const refsSorted = [...samePackageRefs].sort(compareStrings);
      notImpacted.push({
        appId,
        reason: 'selects-other-export-of-same-package',
        detail: `selects ${refsSorted.join(', ')}`,
      });
      continue;
    }

    // 2. Check `service-caller-only`:
    //    Only managed-service traces (lock.serviceRefs or revoked_app_services)
    //    and zero assembly dependency rows.
    const serviceTraces = new Set<string>();

    for (const release of appReleases) {
      if (release.lock.state !== 'present') continue;
      for (const ref of release.lock.serviceRefs) {
        const matchesProvider = providerAppId !== null && ref.providerAppId === providerAppId;
        const matchesImpactedProvider = impactedAppIdSet.has(ref.providerAppId);
        const matchesExportName =
          target.exportName.length > 0 &&
          ref.exportName === target.exportName &&
          (registration?.interfaceVersion == null ||
            ref.interfaceVersion === null ||
            ref.interfaceVersion === registration.interfaceVersion);
        const matchesPackageAsProvider =
          target.packageId.length > 0 && ref.providerAppId === target.packageId;

        if (
          matchesProvider ||
          matchesImpactedProvider ||
          matchesExportName ||
          matchesPackageAsProvider
        ) {
          const verSuffix = ref.interfaceVersion !== null ? `@v${ref.interfaceVersion}` : '';
          serviceTraces.add(`${ref.providerAppId}#${ref.exportName}${verSuffix}`);
        }
      }
    }

    for (const svc of revokedServices) {
      const directAppMatch =
        svc.appId === appId &&
        (svc.exportName === target.exportName ||
          (providerAppId !== null && svc.appId === providerAppId));
      if (directAppMatch) {
        serviceTraces.add(`revoked_app_services:${svc.appId}/${svc.environment}#${svc.exportName}@v${svc.interfaceVersion}`);
      }
    }

    if (serviceTraces.size > 0) {
      const tracesSorted = [...serviceTraces].sort(compareStrings);
      notImpacted.push({
        appId,
        reason: 'service-caller-only',
        detail: `managed service trace only (${tracesSorted.join(', ')}); no assembly dependency`,
      });
      continue;
    }

    // If this app's active pointer itself was unprovable (dangling active_release_id)
    // and it has no provable reference, still check whether it has any releases;
    // when it has only unprovable pointer state and zero provable releases, skip.
    if (appReleases.length === 0 && unprovablePointerAppIds.has(appId)) {
      continue;
    }

    // 3. Otherwise `no-reference`.
    notImpacted.push({
      appId,
      reason: 'no-reference',
      detail: `no assembly or managed-service reference to ${target.label}`,
    });
  }

  // Informational notes (deterministic order).
  if (otherRegisteredVersions.length > 0) {
    addUniqueNote(
      notes,
      `同名不同版本存在 (otherRegisteredVersions: ${otherRegisteredVersions.join(', ')})，本次仅统计精确版本 ${target.label}。`,
    );
  }
  if (!registrationMissing && impactedApps.length === 0) {
    addUniqueNote(
      notes,
      `已登记但无人引用：目录中无任何 App 装配引用 ${target.label}。`,
    );
  }
  if (notImpacted.some((item) => item.reason === 'service-caller-only')) {
    addUniqueNote(
      notes,
      '调用托管服务不计入装配影响（仅统计静态/宿主装配引用，托管服务调用方归类为 notImpacted: service-caller-only）。',
    );
  }

  const sortedUnprovable = [...unprovableSet].sort(compareStrings);

  // Return with fixed canonical JSON key ordering.
  return {
    query: {
      packageId: target.packageId,
      version: target.version,
      exportName: target.exportName,
    },
    status: 'ok',
    registrationMissing,
    registration,
    otherRegisteredVersions,
    impactedApps,
    notImpacted,
    notes,
    unprovable: sortedUnprovable,
  };
}
