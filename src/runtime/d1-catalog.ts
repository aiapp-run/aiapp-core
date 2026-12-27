// D1-shaped release catalog read face. Runs the exact judgment sequence of
// src/runtime/catalog.ts resolveActiveEntry (canonical-origin gate, entry
// revocation, release revocation, revoked export-dependency scopes, the stored
// lock contract, tuple-level canonical/public origin views) over an injected
// D1 binding — same judgment, different statement execution, so the hosted
// entry thin layer (src/runtime/hosted-entry.ts) serves Node sqlite and D1
// catalogs through one HostedCatalogFace contract. Zero node builtins: the
// whole module bundles into a Worker under `nodejs_compat`.
import type { Digest, DshKernelPin } from '../contracts/types.js';
import {
  CatalogUnavailableError,
  isCanonicalBareHttpOrigin,
  parseLockContractJson,
  readInt,
  readString,
  readStringOrNull,
} from './catalog-contract.js';
import {
  HostedCatalogUnavailableError,
  type HostedArtifactRef,
  type HostedCatalogFace,
  type HostedEntryResolution,
  type HostedManagedServiceQuery,
  type HostedManagedServiceResolution,
  type HostedServiceRef,
} from './hosted-entry.js';

/** Minimal structural shape of a D1 prepared statement (bind-first API). */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first(): Promise<Record<string, unknown> | null>;
  all(): Promise<{ results: Array<Record<string, unknown>> }>;
  run(): Promise<{ meta: { changes: number } }>;
}

/** Minimal structural shape of a D1 database binding (workers runtime D1Database). */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>>;
  exec(query: string): Promise<unknown>;
}

const ENTRY_SQL = `SELECT e.app_id AS appId,
                e.environment AS environment,
                e.revoked AS revoked,
                ae.active_release_id AS activeReleaseId
         FROM entries e
         LEFT JOIN app_environments ae
                ON ae.app_id = e.app_id AND ae.environment = e.environment
         WHERE e.origin = ?`;

const RELEASE_SQL = `SELECT lock_json AS lockJson, revoked AS revoked FROM releases WHERE id = ?`;

const REVOKED_EXPORT_DEPS_SQL = `SELECT red.scope AS scope
           FROM release_export_deps red
           JOIN published_exports pe
             ON pe.source_kind = red.source_kind
            AND pe.package_id = red.package_id
            AND pe.package_version = red.package_version
            AND pe.export_name = red.export_name
           WHERE red.release_id = ?
             AND pe.revoked != 0`;

const CANONICAL_ORIGIN_SQL = `SELECT origin AS origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND is_canonical = 1 AND revoked = 0
         ORDER BY rowid ASC
         LIMIT 1`;

const PUBLIC_ORIGINS_SQL = `SELECT origin AS origin
         FROM entries
         WHERE app_id = ? AND environment = ? AND revoked = 0
         ORDER BY rowid ASC`;

const REVOKED_SERVICE_SQL = `SELECT 1 AS revoked
         FROM revoked_app_services
         WHERE app_id = ? AND environment = ? AND export_name = ? AND interface_version = ?
         LIMIT 1`;

const ENTRY_COUNTS_SQL = `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN revoked = 0 THEN 1 ELSE 0 END), 0) AS active
         FROM entries
         WHERE app_id = ? AND environment = ?`;

const ACTIVE_RELEASE_SQL = `SELECT active_release_id AS activeReleaseId
         FROM app_environments
         WHERE app_id = ? AND environment = ?`;

const RELEASE_DEV_ONLY_SQL = `SELECT dev_only AS devOnly
         FROM release_runtime_metadata
         WHERE release_id = ?`;

const KERNEL_TARGET_POINTER_SQL = `SELECT ktp.active_target_id AS activeTargetId,
                ket.kernel_version AS targetKernelVersion,
                ket.target_host AS targetHost,
                ket.execution_sha256 AS executionSha256,
                ket.sdk_sha256 AS sdkSha256,
                ket.upstream_tag AS upstreamTag,
                ket.commit_sha AS commitSha,
                ket.plugin_interface_version AS pluginInterfaceVersion,
                ket.status AS targetStatus
         FROM kernel_target_pointers ktp
         LEFT JOIN kernel_execution_targets ket
           ON ket.id = ktp.active_target_id
         WHERE ktp.kernel_version = ?
           AND ktp.target_host = 'cloudflare-workers'
         LIMIT 1`;

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

function isSha256Digest(value: string): value is Digest {
  return SHA256_DIGEST_RE.test(value);
}

function extractBaseLockDshKernelPin(
  lock: ReturnType<typeof parseLockContractJson>,
): DshKernelPin | undefined {
  if (lock.kernelIdentity !== undefined && lock.kernelIdentity.executionTarget.platform !== 'workerd') {
    throw new CatalogUnavailableError(
      `catalog inconsistent: kernelIdentity executionTarget platform "${lock.kernelIdentity.executionTarget.platform}" is not workerd`,
    );
  }
  if (lock.dshKernel !== undefined) {
    return lock.dshKernel;
  }
  const identity = lock.kernelIdentity;
  if (identity === undefined) {
    return undefined;
  }
  return {
    upstreamTag: identity.upstream.tag,
    version: identity.upstream.version,
    commit: identity.upstream.commit,
    pluginInterfaceVersion: identity.abi.pluginInterfaceVersion,
    runtimeArtifactSha256: identity.executionTarget.kernelArtifactSha256,
    ...(identity.sdk !== undefined ? { sdkSha256: identity.sdk.digest } : {}),
  };
}

async function resolveLockDshKernel(
  db: D1DatabaseLike,
  lock: ReturnType<typeof parseLockContractJson>,
): Promise<DshKernelPin | undefined> {
  const pin = extractBaseLockDshKernelPin(lock);
  if (pin === undefined) return undefined;
  if (!isSha256Digest(pin.runtimeArtifactSha256)) {
    throw new CatalogUnavailableError('catalog inconsistent: dshKernel.runtimeArtifactSha256 is invalid');
  }
  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
    throw new CatalogUnavailableError('catalog inconsistent: dshKernel.sdkSha256 must not equal runtimeArtifactSha256');
  }
  const kernelArtifact = lock.artifacts.find(
    (a) => a.role === 'dsh-kernel-base' || a.role === 'kernel-module:dsh-kernel-base.js',
  );
  if (kernelArtifact === undefined || kernelArtifact.digest !== pin.runtimeArtifactSha256) {
    throw new CatalogUnavailableError('catalog inconsistent: dsh-kernel-base artifact does not match lock.dshKernel');
  }

  let pointerRow: Record<string, unknown> | null = null;
  try {
    pointerRow = await db.prepare(KERNEL_TARGET_POINTER_SQL).bind(pin.version).first();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('no such table')) {
      throw err;
    }
  }
  if (pointerRow === null) {
    return pin;
  }

  const targetStatus = readStringOrNull(pointerRow, 'targetStatus');
  if (targetStatus !== 'verified') {
    throw new CatalogUnavailableError(
      'catalog inconsistent: kernel_target_pointers points to missing or unverified execution target',
    );
  }
  const targetKernelVersion = readString(pointerRow, 'targetKernelVersion');
  const targetHost = readString(pointerRow, 'targetHost');
  const executionSha256 = readString(pointerRow, 'executionSha256');
  const pointerSdkSha256 = readString(pointerRow, 'sdkSha256');
  const upstreamTag = readString(pointerRow, 'upstreamTag');
  const commit = readString(pointerRow, 'commitSha');
  const pluginInterfaceVersion = readInt(pointerRow, 'pluginInterfaceVersion');
  if (
    targetKernelVersion !== pin.version ||
    targetHost !== 'cloudflare-workers' ||
    pluginInterfaceVersion !== pin.pluginInterfaceVersion
  ) {
    throw new CatalogUnavailableError(
      'catalog inconsistent: kernel_target_pointers target version, host, or pluginInterfaceVersion mismatch',
    );
  }
  if (!isSha256Digest(executionSha256) || !isSha256Digest(pointerSdkSha256)) {
    throw new CatalogUnavailableError('catalog inconsistent: kernel_target_pointers points to invalid digest');
  }
  if (
    executionSha256 === pointerSdkSha256 ||
    (pin.sdkSha256 !== undefined && executionSha256 === pin.sdkSha256)
  ) {
    throw new CatalogUnavailableError(
      'catalog inconsistent: kernel_target_pointers execution_sha256 must not equal sdk_sha256',
    );
  }
  return {
    upstreamTag,
    version: pin.version,
    commit,
    pluginInterfaceVersion,
    runtimeArtifactSha256: executionSha256,
    sdkSha256: pin.sdkSha256 ?? pointerSdkSha256,
  };
}

async function readReleaseDevOnly(db: D1DatabaseLike, releaseId: string): Promise<boolean> {
  try {
    const row = await db.prepare(RELEASE_DEV_ONLY_SQL).bind(releaseId).first();
    if (row === null) return false;
    return readInt(row, 'devOnly') !== 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('no such table')) return false;
    throw err;
  }
}

function mapServiceRefs(lock: ReturnType<typeof parseLockContractJson>): readonly HostedServiceRef[] | undefined {
  if (!Array.isArray(lock.serviceRefs) || lock.serviceRefs.length === 0) return undefined;
  return lock.serviceRefs.map((ref) => ({
    alias: ref.alias,
    providerAppId: ref.providerAppId,
    exportName: ref.exportName,
    interfaceVersion: ref.interfaceVersion,
    ...(ref.scopes !== undefined ? { scopes: [...ref.scopes] } : {}),
    ...(ref.sideEffect !== undefined ? { sideEffect: ref.sideEffect } : {}),
    ...(ref.billingPolicy !== undefined ? { billingPolicy: ref.billingPolicy } : {}),
  }));
}

export class D1HostedCatalogFace implements HostedCatalogFace {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  /**
   * Mirrors resolveActiveEntry (src/runtime/catalog.ts) statement-for-statement:
   * the D1 schema (db/d1/migrations) always carries releases.revoked and both
   * export tables, so the pre-0003/pre-0004 compatibility probes collapse to
   * their post-migration branches. Any backend failure is fail-closed as
   * HostedCatalogUnavailableError (the hosted face's 503 signal).
   */
  async resolveEntry(origin: string): Promise<HostedEntryResolution> {
    if (!isCanonicalBareHttpOrigin(origin)) {
      return { status: 'not-found' };
    }
    try {
      const entryRow = await this.db.prepare(ENTRY_SQL).bind(origin).first();
      if (entryRow === null) return { status: 'not-found' };
      const appId = readString(entryRow, 'appId');
      const environment = readString(entryRow, 'environment');
      if (readInt(entryRow, 'revoked') !== 0) return { status: 'revoked' };
      const releaseId = readStringOrNull(entryRow, 'activeReleaseId');
      if (releaseId === null || releaseId === '') return { status: 'not-found' };
      const releaseRow = await this.db.prepare(RELEASE_SQL).bind(releaseId).first();
      if (releaseRow === null) {
        throw new CatalogUnavailableError(
          `catalog inconsistent: active entry for origin ${origin} points to missing release ${releaseId}`,
        );
      }
      if (readInt(releaseRow, 'revoked') !== 0) {
        return { status: 'revoked' };
      }
      let hostDepsRevoked = false;
      const revokedDeps = (await this.db.prepare(REVOKED_EXPORT_DEPS_SQL).bind(releaseId).all()).results;
      for (const dep of revokedDeps) {
        const scope = dep['scope'];
        if (scope === 'static') {
          return { status: 'revoked' };
        }
        if (scope === 'host') {
          hostDepsRevoked = true;
          continue;
        }
        throw new CatalogUnavailableError(
          `catalog inconsistent: revoked export dependency of release ${releaseId} carries scope ${
            typeof scope === 'string' ? JSON.stringify(scope) : String(scope)
          }`,
        );
      }
      const lock = parseLockContractJson(readString(releaseRow, 'lockJson'), releaseId);
      const canonicalRow = await this.db.prepare(CANONICAL_ORIGIN_SQL).bind(appId, environment).first();
      const canonicalOrigin = canonicalRow === null ? null : readString(canonicalRow, 'origin');
      const publicOriginRows = (await this.db.prepare(PUBLIC_ORIGINS_SQL).bind(appId, environment).all()).results;
      const publicOrigins = publicOriginRows.map((row) => readString(row, 'origin'));
      const artifacts: HostedArtifactRef[] = lock.artifacts.map((artifact) => ({
        role: artifact.role,
        digest: artifact.digest,
        mediaType: artifact.mediaType,
      }));
      const serviceRefs = mapServiceRefs(lock);
      const devOnly = await readReleaseDevOnly(this.db, releaseId);
      const dshKernel = await resolveLockDshKernel(this.db, lock);
      return {
        status: 'ok',
        appId,
        environment,
        releaseId,
        canonicalOrigin,
        publicOrigins,
        hostDepsRevoked,
        artifacts,
        ...(serviceRefs === undefined ? {} : { serviceRefs }),
        ...(devOnly ? { devOnly: true } : {}),
        ...(dshKernel === undefined ? {} : { dshKernel }),
      };
    } catch (err) {
      if (err instanceof CatalogUnavailableError) {
        throw new HostedCatalogUnavailableError('catalog unavailable', { cause: err });
      }
      throw new HostedCatalogUnavailableError('catalog unavailable', {
        cause: new CatalogUnavailableError(`catalog unavailable: failed to resolve entry for origin ${origin}`, {
          cause: err,
        }),
      });
    }
  }

  async resolveManagedService(query: HostedManagedServiceQuery): Promise<HostedManagedServiceResolution> {
    try {
      try {
        const revokedRow = await this.db
          .prepare(REVOKED_SERVICE_SQL)
          .bind(query.providerAppId, query.environment, query.exportName, query.interfaceVersion)
          .first();
        if (revokedRow !== null) {
          return { status: 'revoked' };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('no such table')) {
          throw err;
        }
      }

      const entryCounts = await this.db
        .prepare(ENTRY_COUNTS_SQL)
        .bind(query.providerAppId, query.environment)
        .first();
      const totalEntries = entryCounts === null ? 0 : readInt(entryCounts, 'total');
      const activeEntries = entryCounts === null ? 0 : readInt(entryCounts, 'active');
      if (totalEntries === 0) return { status: 'not-found' };
      if (activeEntries === 0) return { status: 'revoked' };

      const appEnvRow = await this.db
        .prepare(ACTIVE_RELEASE_SQL)
        .bind(query.providerAppId, query.environment)
        .first();
      if (appEnvRow === null) return { status: 'not-found' };
      const releaseId = readStringOrNull(appEnvRow, 'activeReleaseId');
      if (releaseId === null || releaseId === '') return { status: 'not-found' };

      const releaseRow = await this.db.prepare(RELEASE_SQL).bind(releaseId).first();
      if (releaseRow === null) {
        throw new CatalogUnavailableError(
          `catalog inconsistent: provider ${query.providerAppId}/${query.environment} points to missing release ${releaseId}`,
        );
      }
      if (readInt(releaseRow, 'revoked') !== 0) {
        return { status: 'revoked' };
      }

      const revokedDeps = (await this.db.prepare(REVOKED_EXPORT_DEPS_SQL).bind(releaseId).all()).results;
      if (revokedDeps.length > 0) {
        return { status: 'revoked' };
      }

      const lock = parseLockContractJson(readString(releaseRow, 'lockJson'), releaseId);
      const hostArtifacts = lock.artifacts.filter((a) => a.role === 'host-module');
      if (hostArtifacts.length > 1) {
        throw new CatalogUnavailableError('catalog inconsistent: multiple host-module artifacts in one release');
      }
      const hostDigest = hostArtifacts[0]?.digest;
      if (typeof hostDigest !== 'string' || !SHA256_DIGEST_RE.test(hostDigest)) {
        return { status: 'not-found' };
      }

      const devOnly = await readReleaseDevOnly(this.db, releaseId);
      const dshKernel = await resolveLockDshKernel(this.db, lock);
      return {
        status: 'ok',
        providerAppId: query.providerAppId,
        environment: query.environment,
        releaseId,
        exportName: query.exportName,
        interfaceVersion: query.interfaceVersion,
        hostModuleDigest: hostDigest,
        devOnly,
        ...(dshKernel === undefined ? {} : { dshKernel }),
      };
    } catch (err) {
      if (err instanceof CatalogUnavailableError) {
        throw new HostedCatalogUnavailableError('catalog unavailable', { cause: err });
      }
      throw new HostedCatalogUnavailableError('catalog unavailable', {
        cause: new CatalogUnavailableError(
          `catalog unavailable: failed to resolve managed service ${query.providerAppId}/${query.exportName}@${String(query.interfaceVersion)}`,
          { cause: err },
        ),
      });
    }
  }
}
