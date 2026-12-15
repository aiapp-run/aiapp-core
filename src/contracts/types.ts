/**
 * Shared contract types for the aiapp-core kernel.
 *
 * These types describe the on-disk documents exchanged between the kernel and
 * plugins:
 * - `plugin.json`      -> PluginManifest
 * - `app.json`         -> AppDeclaration
 * - lock file          -> CompositionLock
 * - `build-info.json`  -> BuildInfo (trace only, never part of the release identity)
 * - host artifact      -> HostModule (default export shape, documentation only)
 */

import type { ServiceBillingPolicy } from './billing.js';

/** Content digest: `"sha256:"` followed by 64 lowercase hex characters. */
export type Digest = string;

/** Supported rendering modes for an AI App (`package.json#aiapp` / `app.json`). */
export const RENDER_MODES = ['static', 'ssr'] as const;
export type RenderMode = (typeof RENDER_MODES)[number];

/** Supported execution targets for an AI App (`package.json#aiapp` / `app.json`). */
export const EXECUTION_TARGETS = ['shared-isolate', 'stateful-worker', 'external-sandbox'] as const;
export type ExecutionTarget = (typeof EXECUTION_TARGETS)[number];

/** Side-effect classification for host exports and service references. */
export const SERVICE_SIDE_EFFECTS = ['read', 'write', 'destructive', 'billing'] as const;
export type ServiceSideEffect = (typeof SERVICE_SIDE_EFFECTS)[number];

/** Store-admitted trust tier governing whether an L2 plugin can mount inline or must stay sandboxed. */
export const COMPOSABLE_TRUST_TIERS = ['verified-composable', 'sandboxed-only'] as const;
export type ComposableTrustTier = (typeof COMPOSABLE_TRUST_TIERS)[number];

/**
 * Kind of an exported plugin artifact.
 *
 * - `'shell'`: static root HTML shell contributed at publish time (no scripts,
 *   no inline event handlers, no undeclared external resources).
 * - `'public-detail'`: static public-facing app detail HTML contributed at
 *   publish time under the same static constraints as `'shell'` (no scripts, no
 *   inline event handlers, no undeclared external resources — enforced by the
 *   build layer; the contract layer validates `kind` and safe relative `entry`
 *   containment).
 *
 *   Publicity contract for `'public-detail'`: strictly public-facing detail
 *   body content (e.g. brand, description, contact/public overview). MUST NOT
 *   contain login/session state, private workspace data, credentials, or
 *   private/sensitive fields. Excluded from `sitemap.xml` (sitemap lists only
 *   the canonical public primary entry).
 * - `'client'`: browser module script injected on the root page when selected.
 * - `'host'`: server/host execution module dispatched on demand.
 * - `'view'`: switchable browser view module.
 * - `'library'`: internal shared module referenced via `dependencies` only.
 */
export type ExportKind =
  | 'shell'
  | 'public-detail'
  | 'client'
  | 'host'
  | 'view'
  | 'library';

/** Cross-package export dependency declared by a plugin export. */
export interface ExportDependencyDecl {
  packageId: string;
  version: string;
  exportName: string;
  /** Optional pinned SHA-256 artifact digest verified before bundling. */
  artifactDigest?: Digest;
}

/**
 * One export declared by a plugin. `entry` is a module/file path relative to
 * the directory containing `plugin.json`; it must start with `./` and must not
 * escape the plugin directory.
 *
 * When `kind === 'public-detail'`, `entry` points to a static HTML file subject
 * to the same static constraints as `'shell'` (no scripts, no inline event
 * handlers, no undeclared external resources — checked by the build layer).
 * Its content is strictly public-facing detail copy (brand, description,
 * contact); it MUST NOT contain login state, workspace data, or private fields,
 * and is not listed in `sitemap.xml`.
 */
export interface PluginExportDecl {
  kind: ExportKind;
  entry: string;
  /**
   * Optional host interface version (positive safe integer, >= 1; defaults to 1
   * when omitted). Only allowed when `kind === 'host'`.
   */
  interfaceVersion?: number;
  /**
   * Optional side-effect classification for host exports. Only allowed when
   * `kind === 'host'`.
   */
  sideEffect?: ServiceSideEffect;
  /** Optional cross-package export dependencies (`aiapp:dep/<packageId>/<exportName>`). */
  dependencies?: ExportDependencyDecl[];
  /**
   * Optional host-provided shared external module specifiers (e.g. `react`,
   * `react-dom`, `@deepseek-ai/dsh-client-*`) externalized during bundling so
   * plugin artifacts never duplicate host runtime libraries. Not allowed on
   * static HTML exports (`shell`, `public-detail`).
   */
  sharedExternals?: string[];
  /**
   * Optional service aliases required by this export. Not allowed on static
   * HTML exports (`shell`, `public-detail`).
   */
  requiredServices?: string[];
  /**
   * Optional canonical `http(s)` egress origins declared by this export. Not
   * allowed on static HTML exports (`shell`, `public-detail`).
   */
  allowedEgress?: string[];
}

/** Parsed and validated shape of a `plugin.json` file. */
export interface PluginManifest {
  schemaVersion: 1;
  id: string;
  version: string;
  exports: Record<string, PluginExportDecl>;
  /** Optional manifest-wide host-provided shared external specifiers inherited by JS exports. */
  sharedExternals?: string[];
  /** Optional manifest-wide service aliases required by this plugin. */
  requiredServices?: string[];
  /** Optional manifest-wide canonical `http(s)` egress origins declared by this plugin. */
  allowedEgress?: string[];
  /** Optional Store-admitted trust tier (`verified-composable` or `sandboxed-only`). */
  trustTier?: ComposableTrustTier;
}

/** A plugin referenced by an app declaration. */
export interface AppPluginRef {
  id: string;
  version: string;
  /**
   * Export names selected from the plugin's manifest (including optional
   * `'public-detail'` exports such as `"detail"` — `app.json` adds no new
   * top-level field for public detail). Across all `plugins[].exports` of an
   * app, at most one selected export may have `kind === 'public-detail'`
   * (selecting more than one is a slot conflict throwing `ContractError`,
   * mirroring the single-slot `'shell'` rule).
   */
  exports: string[];
}

/**
 * One resolved `'public-detail'` export selected by an `AppDeclaration` from a
 * `PluginManifest`.
 *
 * Public-facing detail body only (brand, description, contact); MUST NOT
 * contain login/session state, workspace data, or private fields, and is
 * excluded from `sitemap.xml` (sitemap lists only the canonical public primary
 * entry).
 */
export interface SelectedPublicDetailExport {
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  entry: string;
}

/**
 * One author-declared public page mapping in `app.json`.
 *
 * Maps an explicit canonical public path (e.g. `"/guide/start"`) 1-to-1 to a
 * `kind: 'public-detail'` static HTML export declared by one of the app's
 * plugins. Reuses `ExportKind = 'public-detail'` without adding a new
 * `ExportKind`.
 *
 * Publicity & sitemap contract: strictly static public-facing HTML (no JS, no
 * Host execution, no private/session state); never added to `sitemap.xml`
 * (sitemap continues listing only the canonical public primary entry).
 */
export interface AppPublicPageDecl {
  /**
   * Canonical author-chosen public path starting with `"/"` (e.g.
   * `"/guide/start"`). Each segment matches `/^[a-z0-9-]+$/`; no trailing
   * slash, no empty/dot segments, no query/fragment, and must not collide with
   * built-in reserved paths (`/`, `/detail`, `/sitemap.xml`, `/_aiapp/*`,
   * `/assets/*`, `/host/*`, `/service/*`).
   */
  path: string;
  /**
   * Name of a `kind: 'public-detail'` static export declared by one of the
   * plugins listed in `AppDeclaration.plugins` (unique 1-to-1 with `path`
   * within `publicPages`).
   */
  exportName: string;
}

/**
 * One resolved author-declared public page from `AppDeclaration.publicPages`
 * matched against its declaring `PluginManifest`.
 */
export interface SelectedPublicPageExport {
  /** Canonical normalized public route path (e.g. `"/guide/start"`). */
  path: string;
  /** Corresponding artifact role in `CompositionLock.artifacts` (`public-page:${path}`). */
  role: `public-page:${string}`;
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  entry: string;
}

/** One switchable view entry declared in `app.json`. */
export interface AppViewDecl {
  id: string;
  label: string;
  plugin: string;
  export: string;
}

/** Explicit default root view and switchable view list declared in `app.json`. */
export interface AppViewsDecl {
  default: string;
  items: AppViewDecl[];
}

/** Reference to a pre-built, content-addressed export assembled by digest. */
export interface AppAssembledExportRef {
  packageId: string;
  version: string;
  exportName: string;
  asRole: 'shell' | 'view' | 'host' | 'public-detail' | 'public-page';
  artifactDigest?: Digest;
  viewId?: string;
  viewLabel?: string;
}

/** Reference to a public service provided by another app. */
export interface AppServiceRef {
  alias: string;
  providerAppId: string;
  exportName: string;
  interfaceVersion: number;
  scopes?: readonly string[];
  sideEffect?: ServiceSideEffect;
  billingPolicy?: ServiceBillingPolicy;
}

/**
 * Legacy R6 pin to a distilled DSH minimal kernel base artifact.
 *
 * Historical compatibility only: collapses upstream distilled bytes and
 * target-prepared execution bytes into one `runtimeArtifactSha256` without a
 * module-graph digest or wrapper/shim identity. New R7 releases MUST use
 * {@link KernelIdentity} (`kernel-v1`).
 */
export interface DshKernelPin {
  upstreamTag: string;
  version: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256?: Digest;
}

/** Supported host execution target platforms for `kernel-v1`. */
export type KernelExecutionPlatform =
  | 'workerd'
  | 'tauri-desktop'
  | 'tauri-android'
  | 'tauri-ios';

/** Native filesystem adapter platforms aligned with `native-v1`. */
export type NativeFsPlatform = 'linux' | 'android-saf' | 'ios-security-scoped';

/**
 * Behavioral role of a module in the final executable module graph.
 *
 * Behavior-altering components (`wrapper`, `shim`, `bridge`) are first-class
 * entries in `finalModules` and always participate in `moduleGraphDigest`.
 */
export type KernelModuleRole =
  | 'kernel-base'
  | 'wrapper'
  | 'shim'
  | 'bridge'
  | 'plugin-host'
  | 'plugin-dep';

/** One upstream source/provenance file hashed into Layer 1 (`upstream`). */
export interface KernelUpstreamSourceFile {
  /** Normalized POSIX relative path (no leading `/`, no `..`, no `\`). */
  path: string;
  /** SHA-256 content digest (`sha256:<64-hex>`). */
  sha256: Digest;
  /** Exact byte length of the upstream file (>= 0 safe integer). */
  byteSize: number;
}

/**
 * Layer 1 of `kernel-v1`: upstream distilled DSH provenance (上游提炼件).
 *
 * Records the portable upstream origin, tag, version, exact 40-char git commit,
 * per-file upstream source digests, and the raw distilled artifact digest/size
 * BEFORE any host-target adaptation.
 */
export interface KernelUpstreamIdentity {
  /** Portable upstream identifier (e.g. `deepseek-ai/dsh`, never a local filesystem path). */
  source: string;
  /** Upstream git tag (e.g. `dsh-v0.2.2-rc.4`). */
  tag: string;
  /** Normalized semver version (e.g. `0.2.2-rc.4`). */
  version: string;
  /** Exact 40-character lowercase hex git commit SHA. */
  commit: string;
  /** SHA-256 digest of the raw distilled upstream kernel base artifact. */
  distilledArtifactSha256: Digest;
  /** Exact byte length of the raw distilled upstream kernel base artifact (>= 1). */
  distilledByteSize: number;
  /** Non-empty per-file upstream source digest list (unique normalized POSIX paths). */
  sourceFiles: KernelUpstreamSourceFile[];
}

/**
 * Layer 2 of `kernel-v1`: host execution target identity (宿主执行目标).
 *
 * Identifies the target runtime platform, the target-prepared kernel artifact
 * digest/size actually loaded on that host, any explicit target transforms
 * applied relative to Layer 1, and the deterministic `moduleGraphDigest` over
 * Layer 3 (`finalModules`).
 */
export interface KernelExecutionTarget {
  /** Target execution runtime platform. */
  platform: KernelExecutionPlatform;
  /**
   * Native adapter platform identifier aligned with `native-v1`.
   * Forbidden on `workerd`; when present on `tauri-*` targets, must match
   * `tauri-desktop -> linux`, `tauri-android -> android-saf`,
   * `tauri-ios -> ios-security-scoped`.
   */
  nativePlatform?: NativeFsPlatform;
  /**
   * SHA-256 digest of the target-prepared kernel base artifact actually
   * executed on `platform` (must equal the `kernel-base` module in `finalModules`).
   */
  kernelArtifactSha256: Digest;
  /** Exact byte size of the target-prepared kernel base artifact (>= 1). */
  kernelByteSize: number;
  /**
   * Deterministic digest computed strictly from `finalModules` (normalized
   * module names sorted lexicographically + role + sha256 + byteSize).
   * Incorporates wrappers, shims, bridges, kernel-base, and plugin modules.
   * Never depends on `releaseId`, origins, timestamps, or self-reference.
   */
  moduleGraphDigest: Digest;
  /**
   * Explicit identifiers of build/prepare-time transforms turning the upstream
   * distilled artifact into the target kernel artifact. Required non-empty iff
   * `kernelArtifactSha256 !== upstream.distilledArtifactSha256`; must be empty
   * or omitted when target bytes equal upstream bytes.
   */
  targetTransforms?: string[];
}

/**
 * Layer 3 of `kernel-v1`: one final executable module handed to the host runtime
 * (最终执行模块).
 */
export interface KernelExecutionModule {
  /**
   * Canonical normalized POSIX module name (e.g. `dsh-kernel-base.js`,
   * `main.js`, `cordis.js`, `host.js`). No leading `/` or `./`, no `..`, no `\`.
   */
  name: string;
  /** Behavioral role of this module in the execution graph. */
  role: KernelModuleRole;
  /** SHA-256 digest of the exact module bytes handed to the runtime. */
  sha256: Digest;
  /** Exact byte size of the module (>= 0 safe integer; >= 1 for `kernel-base`). */
  byteSize: number;
}

/** Raw module content input used to build canonical `KernelExecutionModule` records. */
export interface KernelExecutionModuleInput {
  /** Module specifier (a single leading `./` is normalized away). */
  name: string;
  role: KernelModuleRole;
  /** Exact UTF-8 source text or raw bytes handed to the runtime. */
  content: string | Uint8Array;
}

/** Interface ABI contract pinned by `kernel-v1`. */
export interface KernelAbiIdentity {
  /** DSH minimal kernel plugin interface version (positive safe integer >= 1). */
  pluginInterfaceVersion: number;
  /** Optional app host export interface version (>= 1, or null). */
  hostInterfaceVersion?: number | null;
  /**
   * Native capability bridge contract version (`native-v1`).
   * Forbidden (must be omitted or null) on `workerd`.
   */
  nativeBridgeContract?: 'native-v1' | null;
}

/**
 * SDK / type-declaration metadata digest.
 *
 * Explicitly scoped as `role: 'metadata-only'`; strictly forbidden from
 * substituting for any execution or upstream artifact digest.
 */
export interface KernelSdkMetadata {
  digest: Digest;
  role: 'metadata-only';
}

/**
 * Complete `kernel-v1` execution identity for a DSH-backed composition release.
 *
 * Explicitly scoped to `lockScope: 'composition-release'` so release locks are
 * never confused with development toolchain locks (`pnpm-lock.yaml`, `Cargo.lock`).
 */
export interface KernelIdentity {
  contractVersion: 'kernel-v1';
  lockScope: 'composition-release';
  upstream: KernelUpstreamIdentity;
  executionTarget: KernelExecutionTarget;
  finalModules: KernelExecutionModule[];
  abi: KernelAbiIdentity;
  sdk?: KernelSdkMetadata;
}

/** Optional validation context for `kernel-v1` parsers and verifiers. */
export interface KernelIdentityValidationOptions {
  /**
   * Known SDK metadata digests that MUST be rejected if supplied in any
   * execution digest position even when the `sdk` field is omitted.
   */
  knownSdkDigests?: readonly Digest[];
  /**
   * Deployer-admitted origins (the publish control plane's
   * `scope.allowedOrigins` projection): each entry an exact loopback origin or
   * a canonical hosted origin (`https://<dns-name>`). Present: `domains`
   * entries may additionally be an exact allowlist member (loopback entries
   * stay admitted regardless, as in the legacy contract). Absent:
   * loopback-only, byte-identical to the legacy contract. Mutually exclusive
   * with `admitPublishedHostedOrigins`.
   */
  hostedOriginAllowlist?: readonly string[];
  /**
   * Catalog/stored-lock read-face mode: those rows are written only by the
   * bearer-authed CAS publish control plane after it admitted
   * `lock.app.domains ⊆ scope.allowedOrigins`, so any canonical hosted origin
   * re-validates structurally here — admission is a write-face duty the read
   * face cannot re-check (the allowlist is not known at read time). Mutually
   * exclusive with `hostedOriginAllowlist`.
   */
  admitPublishedHostedOrigins?: boolean;
}

/**
 * Author-facing `kernel-v1` target declaration in `app.json` (before build
 * materializes `finalModules` and `moduleGraphDigest`).
 */
export interface AppKernelTargetDecl {
  contractVersion: 'kernel-v1';
  upstream: {
    source: string;
    tag: string;
    version: string;
    commit: string;
    distilledArtifactSha256: Digest;
  };
  executionTarget: {
    platform: KernelExecutionPlatform;
    nativePlatform?: NativeFsPlatform;
    kernelArtifactSha256?: Digest;
  };
  abi: KernelAbiIdentity;
  sdk?: KernelSdkMetadata;
}

/** Runtime execution config shape entering deterministic host cache keys. */
export interface KernelHostRunConfig {
  compatibilityDate: string;
  compatibilityFlags: readonly string[];
  limits: { cpuMs: number; subRequests: number };
  globalOutbound: null | string;
}

/** Input to `computeKernelHostCacheKey` (purely execution-affecting material; never `releaseId` or `sdk`). */
export interface KernelHostCacheKeyInput {
  appId: string;
  environment: string;
  /** Orchestrator version identifier, e.g. `aiapp-core@0.1.0`. */
  aiappKernel: string;
  hostArtifactDigest: Digest;
  hostInterfaceVersion: number;
  runConfig: KernelHostRunConfig;
  kernelIdentity: KernelIdentity;
  /** Optional policy/binding digest when runtime bindings or policies vary. */
  bindingPolicyDigest?: Digest;
}

/** Verification receipt returned when actual runtime modules match a `KernelIdentity`. */
export interface VerifiedExecutionModulesResult {
  platform: KernelExecutionPlatform;
  verifiedKernelArtifactSha256: Digest;
  verifiedModuleGraphDigest: Digest;
  moduleCount: number;
}

/**
 * Migration / provenance tier of a parsed `CompositionLock`.
 *
 * - `legacy-v0-no-dsh`: pre-R6 historical lock (only `aiapp-core` version, no DSH kernel).
 * - `legacy-r6-dsh-pin`: historical R6 lock (`dshKernel` pin only, no 3-layer identity or module graph).
 * - `kernel-v1`: full R7 3-layer `KernelIdentity` lock.
 */
export type CompositionLockContractTier =
  | 'legacy-v0-no-dsh'
  | 'legacy-r6-dsh-pin'
  | 'kernel-v1';

/** Structured classification explaining what a parsed lock proves and does not prove. */
export interface CompositionLockClassification {
  tier: CompositionLockContractTier;
  /** True for `legacy-v0-no-dsh` and `legacy-r6-dsh-pin` (historical contracts only). */
  historicalOnly: boolean;
  /** True only for `kernel-v1` (three-layer upstream/target/finalModules separation). */
  provesKernelExecutionIdentity: boolean;
  /** True only for `kernel-v1` (wrapper/shim/bridge bytes bound into `moduleGraphDigest`). */
  provesModuleGraphIdentity: boolean;
  /** True when legacy R6 `dshKernel` pin is present. */
  hasLegacyDshPin: boolean;
  /** Human-readable provenance boundary description. */
  summary: string;
}

/** Narrowed `CompositionLock` guaranteed to carry a validated `kernel-v1` identity. */
export type KernelV1CompositionLock = CompositionLock & {
  kernelIdentity: KernelIdentity;
};

/** Return shape of `parseCompositionLockWithMigration`. */
export interface ParsedCompositionLockWithClassification {
  lock: CompositionLock;
  classification: CompositionLockClassification;
}

/** Parsed and validated shape of an `app.json` file. */
export interface AppDeclaration {
  schemaVersion: 1;
  id: string;
  name: string;
  environment: 'local';
  /** Exact local origins, e.g. `http://localhost:8787` (no path, no query). */
  domains: string[];
  render?: RenderMode;
  executionTarget?: ExecutionTarget;
  allowedEgress?: string[];
  requiredServices?: string[];
  plugins: AppPluginRef[];
  views?: AppViewsDecl;
  /**
   * Optional author-chosen public static pages (at most `MAX_PUBLIC_PAGES` = 4
   * per app). Coexists independently with the existing single `/detail`
   * (`public-detail`) selection mechanism.
   */
  publicPages?: AppPublicPageDecl[];
  assembledExports?: AppAssembledExportRef[];
  serviceRefs?: AppServiceRef[];
  dshKernel?: DshKernelPin;
  kernelTarget?: AppKernelTargetDecl;
}

/**
 * Role of a produced build artifact. Each role appears at most once per lock.
 *
 * - `'public-detail'`: locked static HTML artifact of the optional
 *   public-facing app detail page (at most one per `CompositionLock.artifacts`;
 *   absent in historical locks and apps that do not select a `public-detail`
 *   export). Contains strictly public-facing detail copy (e.g. brand,
 *   description, contact); MUST NOT contain login/session state, private
 *   workspace data, or private/sensitive fields, and is NOT listed in
 *   `sitemap.xml` (sitemap lists only the canonical public primary entry).
 * - `` `public-page:${string}` ``: locked static HTML artifact (`mediaType:
 *   'text/html'`) of one author-declared public page at `<normalized-path>`
 *   (e.g. `'public-page:/guide/start'`), paired 1-to-1 with
 *   `CompositionLock.publicPages`. Coexists with `'public-detail'` (each is
 *   assembled independently even if both reference the same export) and is NOT
 *   listed in `sitemap.xml`.
 */
export type ArtifactRole =
  | 'shell-source'
  | 'index-html'
  | 'public-detail'
  | `public-page:${string}`
  | 'client-script'
  | 'host-module'
  | 'dsh-kernel-base'
  | 'dsh-kernel-upstream'
  | `kernel-module:${string}`
  | `view-module:${string}`;

/** A content-addressed record of one produced artifact. */
export interface ArtifactRecord {
  role: ArtifactRole;
  digest: Digest;
  mediaType: string;
  byteSize: number;
}

/** One locked view entry in `CompositionLock.views.items`. */
export interface CompositionLockViewItem {
  id: string;
  label: string;
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  role: `view-module:${string}`;
  digest: Digest;
}

/** Locked switchable views metadata in `CompositionLock`. */
export interface CompositionLockViews {
  default: string;
  items: CompositionLockViewItem[];
}

/**
 * One locked author-declared public page mapping in `CompositionLock.publicPages`.
 *
 * Maps canonical `path` to its locked HTML artifact digest (`artifactDigest`),
 * paired 1-to-1 with the `CompositionLock.artifacts` record whose `role` is
 * `` `public-page:${path}` `` (`mediaType: 'text/html'`).
 */
export interface CompositionLockPublicPage {
  /** Canonical normalized public route path (e.g. `"/guide/start"`). */
  path: string;
  /** SHA-256 content digest of the locked static HTML artifact. */
  artifactDigest: Digest;
  /**
   * Optional explicit artifact role (`public-page:${path}`). When omitted, the
   * role is deterministically `public-page:${path}`; when present, it MUST
   * equal `public-page:${path}`.
   */
  role?: `public-page:${string}`;
}

/** Locked export dependency (direct or transitive) in `CompositionLock.exportDeps`. */
export interface CompositionLockExportDep {
  sourceKind: 'local';
  packageId: string;
  version: string;
  exportName: string;
  exportKind: ExportKind;
  scope: 'static' | 'host';
  artifactDigest: Digest;
  direct: boolean;
}

/** Pre-built, content-addressed package export shared between `build` and `control`. */
export interface PublishedExportInput {
  sourceKind: 'local';
  packageId: string;
  version: string;
  exportName: string;
  exportKind: ExportKind;
  interfaceVersion: number | null;
  artifactDigest: Digest;
  mediaType: string;
  byteSize: number;
  dependencies: ExportDependencyDecl[];
  bytes: Buffer;
}

/**
 * Parsed and validated shape of the composition lock file.
 *
 * The release identity (releaseId = digest over the canonical JSON of this
 * document) must be portable across machines: plugin sources are therefore
 * recorded only by kind, never by a development-machine path. Where the
 * sources actually lived during a build is traced separately in
 * `build-info.json` (see {@link BuildInfo}), which is not part of this
 * document and does not participate in any digest.
 */
export interface CompositionLock {
  schemaVersion: 1;
  kernel: { name: 'aiapp-core'; version: string };
  app: {
    id: string;
    environment: 'local';
    domains: string[];
    render?: RenderMode;
    executionTarget?: ExecutionTarget;
    allowedEgress?: string[];
  };
  plugins: {
    id: string;
    version: string;
    source: { kind: 'local' };
    selectedExports: string[];
    trustTier?: ComposableTrustTier;
  }[];
  /**
   * Host export's `interfaceVersion` (defaulting to 1) when the app selects a
   * `host` export, or `null` when no `host` export is selected.
   */
  hostInterfaceVersion: number | null;
  artifacts: ArtifactRecord[];
  views?: CompositionLockViews;
  /**
   * Optional locked author-declared public pages (`path -> public-page:<path>`
   * artifact mapping). Omitted whenever the app declares no `publicPages`, so
   * historical locks and apps without `publicPages` retain identical canonical
   * JSON and `releaseId`.
   */
  publicPages?: CompositionLockPublicPage[];
  serviceRefs?: AppServiceRef[];
  exportDeps?: CompositionLockExportDep[];
  /** Legacy R6 DSH pin (historical compatibility only; superseded by `kernelIdentity`). */
  dshKernel?: DshKernelPin;
  /** R7 `kernel-v1` three-layer execution identity (upstream + target + finalModules + ABI + metadata-only SDK). */
  kernelIdentity?: KernelIdentity;
}

/**
 * Parsed shape of the `build-info.json` trace file a build writes next to
 * `lock.json`. It records where the inputs physically lived when the release
 * was produced so a release can be traced back to its sources on the machine
 * that built it.
 *
 * It is deliberately NOT part of the composition lock and does not
 * participate in the releaseId digest: two builds from identical *content*
 * must yield identical release ids even when built in different directories
 * (or on different machines), while their build-info traces legitimately
 * differ. Extra fields are ignored on parse; the build layer writes exactly
 * the fields below.
 */
export interface BuildInfo {
  schemaVersion: 1;
  /** ISO 8601 timestamp of the build (when it was produced, not what). */
  builtAt: string;
  /** plugin id -> absolute directory containing that plugin's plugin.json. */
  pluginDirs: Record<string, string>;
  /** Version of the kernel that produced the release. */
  kernelVersion: string;
  /**
   * Version of the esbuild bundler that produced the artifacts (the analog
   * of the source repo's pinned compiler constant — the compiler identity is
   * traceable here while the release identity stays content-derived).
   */
  esbuildVersion: string;
}

/**
 * Expected default-export shape of a host artifact. Type-level/documentation
 * only; the runtime layer loads and dispatches against this shape.
 */
export interface HostModule {
  services: Record<string, (input: unknown) => Promise<unknown>>;
}
