/**
 * aiapp-core contract layer: the shared interface for all kernel modules.
 *
 * Public surface:
 * - Types: Digest, ExportKind (incl. `'public-detail'`), PluginExportDecl,
 *   PluginManifest, AppPluginRef, SelectedPublicDetailExport,
 *   AppPublicPageDecl, SelectedPublicPageExport, AppDeclaration,
 *   ArtifactRole (incl. `'public-detail'` and `` `public-page:${string}` ``),
 *   ArtifactRecord, CompositionLockPublicPage, CompositionLock,
 *   HostModule, KernelIdentity (`kernel-v1`), KernelUpstreamIdentity,
 *   KernelExecutionTarget, KernelExecutionModule, KernelAbiIdentity,
 *   KernelSdkMetadata, AppKernelTargetDecl, CompositionLockClassification
 * - Errors: ContractError
 * - Hashing: sha256Hex, canonicalJson, digestOf, digestOfJson
 * - Constants & public page helpers: MAX_PUBLIC_PAGES, PUBLIC_PAGE_ROLE_PREFIX,
 *   PUBLIC_PAGE_RESERVED_PATHS, PUBLIC_PAGE_RESERVED_PREFIXES,
 *   parsePublicPagePath, isValidPublicPagePath, publicPageArtifactRole
 * - Parsers & slot checks: parsePluginManifest, parseAppDeclaration,
 *   resolvePublicDetailSelection, resolvePublicPages, parseCompositionLock,
 *   parseCompositionLockWithMigration, parseBuildInfo (trace-only
 *   `build-info.json`, outside the release identity), parseKernelIdentity,
 *   parseAppKernelTargetDecl
 * - Kernel identity & module graph: normalizeKernelModuleName,
 *   buildKernelExecutionModules, computeModuleGraphDigest,
 *   verifyExecutionModulesAgainstIdentity, computeKernelHostCacheKey,
 *   classifyCompositionLock, requireKernelV1Lock
 * - Cross-document pinning: assertExactVersionMatch (exact version or refuse,
 *   no fallback)
 * - Multi-source release manifests: signReleaseSourceManifest /
 *   verifyReleaseSourceSignature / crossVerifyReleaseManifestContents /
 *   assembleMultiSourceReleaseManifest (source-bound signatures, canonical
 *   digest cross-verification, conflict fail-closed, deterministic detection)
 * - Cross-plugin permissions: parseCrossPluginPermissions,
 *   evaluateCrossPluginPermissionMinimization (subset passes, superset
 *   rejected, undeclared calls fail closed, granularity classes distinct)
 * - Cross-plugin permission policy sets: createPermissionPolicySet,
 *   hotSwapPermissionPolicySet, reloadPermissionPolicySet (atomic hot-reload,
 *   initiation-time evidence, reload-failure rollback, monotonic revisions)
 * - Plugin devProfile contract: parseDevProfile, parseRuntimeMode
 *   (exact-key discriminated union admitting exactly `runtimeMode:
 *   'dev-only'`), judgeDevOnlyAdmission (the single shared judgment behind
 *   BOTH production zero-leak doors — build-time release assembly refusal and
 *   runtime dispatch 403 — pinned code `dev-only-artifact-outside-dev`)
 * - Plugin-isolate dispatch contract: parsePluginIsolateDispatchRequest,
 *   parseIsolateLimits, parseIsolateConsent, deriveIsolateConsentToken,
 *   judgeIsolateConsent, judgeIsolateCapabilities, judgeArtifactDigestPin
 *   (source-free dispatch face for closed-source cloud isolates — the request
 *   shape provably admits no source-like field — with domain-separated
 *   consent tokens, whitelisted capability minimization and SHA-256 digest
 *   pins; every refusal is a named 403)
 * - App OAuth provider contract: parseAppOAuthClient,
 *   parseAppOAuthAuthorizeRequest, parseAppOAuthScopeList,
 *   parseAppOAuthRedirectUri, parseAppOAuthConsentRecord,
 *   derivePkceCodeChallenge, judgeAuthorizePkce, judgePkceVerifier,
 *   judgeScopeAdmission, judgeRedirectUriBinding, judgeConsentLedgerDecision
 *   (PKCE S256 pinned with plain/unknown methods refused by name, registered
 *   -scope subset discipline with sort normalization, byte-exact
 *   redirect_uri binding, mandatory state with identity echo, append-only
 *   consent judgment where a deny is never silently flipped into a grant;
 *   every semantic refusal is a named 400)
 * - AppData capability contract: parseAppDataQuotaDecl, createAppDataStore,
 *   openAppDataScope, parseAppDataKey, validateAppDataValue, AppDataLimitError
 *   (per-(appId,userId) key-space isolation, declarative byte quotas, 413/429
 *   joint error semantics with pinned judgment order, recursive
 *   prototype-pollution refusals, fail-closed quota parsing)
 * - Secrets capability contract: createSecretsVault, putSecret,
 *   listSecretMeta, querySecretMeta, deleteSecret, formatSecretAuditLine,
 *   parseSecretsNamespace, parseSecretName (write-only metadata surface, no
 *   read-back API, deterministic domain-separated fingerprints, plaintext
 *   never echoed on any output or error path)
 * - Custom-hostname capability contract: parseCustomHostname,
 *   assertCustomHostnameAdmissible, transitionCustomHostnameStatus,
 *   deriveHostnameOwnershipToken, ownershipTxtName, verifyDnsOwnership,
 *   classifyResolvedAddress, assertPublicResolvedAddress,
 *   ReservedHostnameError, IllegalHostnameTransitionError,
 *   ForbiddenResolvedAddressError (RFC 1123 grammar with wildcard/punycode
 *   pins, DNS TXT ownership tokens over an injected DnsTxtReader, explicit
 *   pending_dns -> active -> revoked transition table, reserved-suffix
 *   admission gate, resolved-address SSRF segment classification)
 */
export * from './app-package-manifest.js';
export * from './appdata.js';
export * from './app-oauth.js';
export * from './composable-mount.js';
export * from './cross-plugin-permission.js';
export * from './dev-profile.js';
export * from './dsh-dual-namespace.js';
export * from './custom-hostnames.js';
export * from './isolate-dispatch.js';
export * from './permission-policy.js';
export * from './errors.js';
export * from './hash.js';
export * from './kernel.js';
export * from './parse.js';
export * from './plugin-manifest.js';
export * from './release-manifest-sources.js';
export * from './secrets.js';
export * from './types.js';
export * from './version-range.js';
export * from './billing.js';
export * from './versioning.js';
