import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';

import { buildApp, buildLockedPackageExport } from '../../src/build/index.js';
import {
  ContractError,
  DEFAULT_HOST_SHARED_EXTERNALS,
  dedupeSharedExternalEntries,
  digestOf,
  digestOfJson,
  formatCatalogExportKey,
  formatDepImportSpecifier,
  isManifestPackageId,
  parseAppDeclaration,
  parseCatalogExportKey,
  parseCompositionLock,
  parseDepImportSpecifier,
  parseManifestPackageId,
  parsePackageDependencyLock,
  parsePackageIdentity,
  parsePluginManifest,
  publicPageArtifactRole,
  verifyPackageDependencyLockIntegrity,
} from '../../src/contracts/index.js';
import {
  auditLayer1StaticFirstScreen,
  deduplicateSharedExternals,
  parseContentDigest,
  parsePluginLayerContract,
  parsePluginLayerRegistry,
  parsePluginPackageId,
  splitPluginPackageId,
} from '../../src/contracts/plugin-layers.js';
import type {
  DynamicFeaturePluginContract,
  StaticFirstScreenPluginContract,
} from '../../src/contracts/plugin-layers.js';
import {
  publishExport,
  verifyPublishedExportLock,
  verifyWorkDirArtifacts,
} from '../../src/control/index.js';
import {
  DEFAULT_STAGING_TOPOLOGY,
  buildStagingTopologyArtifact,
  parseJsonc,
} from '../../src/control/staging-config.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(THIS_DIR, '../..');
const WORKSPACE_ROOT = path.resolve(CORE_ROOT, '..');

function siblingRepoDir(envName: string, workspaceDirName: string): string {
  const fromEnv = process.env[envName];
  if (fromEnv === undefined || fromEnv.length === 0) {
    return path.join(WORKSPACE_ROOT, workspaceDirName);
  }
  const resolved = path.resolve(fromEnv);
  if (!existsSync(resolved)) {
    throw new Error(`${envName}=${fromEnv} does not resolve to an existing directory (${resolved})`);
  }
  return resolved;
}

const STORE_REPO = siblingRepoDir('AIAPP_STORE_DIR', 'aiapp-store');
const DSH_REPO = siblingRepoDir('AIAPP_DSH_DIR', 'aiapp-dsh');
const COMFY_REPO = siblingRepoDir('AIAPP_COMFYUI_DIR', 'aiapp-comfyui');
const GITCELL_REPO = path.join(WORKSPACE_ROOT, 'aiapp-gitcell');
const DOMON_REPO = path.join(WORKSPACE_ROOT, 'aiapp-domon');

const STORE_HOST_PROVIDED_EXTERNALS = {
  react: '19.3.1',
  'react-dom': '19.3.1',
  '@deepseek-ai/cordis': '0.2.2-rc.4',
  '@deepseek-ai/dsh-client-ui-primitives': '0.2.2-rc.4',
} as const;

const STORE_HOST_SHARED_EXTERNALS = [
  ...DEFAULT_HOST_SHARED_EXTERNALS,
  { specifier: 'react', provider: 'host' as const, version: '19.3.1' },
  { specifier: 'react-dom', provider: 'host' as const, version: '19.3.1' },
];

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function expectLayer1Contract(raw: unknown): StaticFirstScreenPluginContract {
  const parsed = parsePluginLayerContract(raw);
  if (parsed.kind !== 'layer1:static-first-screen') {
    throw new Error(`expected layer1 contract, got ${parsed.kind}`);
  }
  return parsed;
}

function expectLayer2Contract(raw: unknown): DynamicFeaturePluginContract {
  const parsed = parsePluginLayerContract(raw);
  if (parsed.kind !== 'layer2:runtime-dynamic-feature') {
    throw new Error(`expected layer2 contract, got ${parsed.kind}`);
  }
  return parsed;
}

test.describe('downstream-contracts: hermetic multi-app contract guarantees', () => {
  test('accepts scoped store package identity and deduplicates Store + DSH + ComfyUI Layer 2 sharedExternals', () => {
    const storeId = '@aiapp-run/store-plugin';
    expect(isManifestPackageId(storeId)).toBe(true);
    expect(parseManifestPackageId(storeId)).toBe(storeId);
    expect(parsePackageIdentity(storeId)).toEqual({
      kind: 'scoped',
      id: storeId,
      scope: '@domon-ai',
      name: 'store-plugin',
      catalogPackageKey: storeId,
    });
    expect(splitPluginPackageId(parsePluginPackageId(storeId))).toEqual({
      scope: '@domon-ai',
      name: 'store-plugin',
    });

    const catalogKey = formatCatalogExportKey({
      packageId: storeId,
      version: '0.1.6',
      exportName: 'market',
    });
    expect(catalogKey).toBe('@aiapp-run/store-plugin@0.1.6#market');
    expect(parseCatalogExportKey(catalogKey)).toEqual({
      packageId: storeId,
      version: '0.1.6',
      exportName: 'market',
    });

    const depSpec = formatDepImportSpecifier({
      packageId: storeId,
      exportName: 'market',
    });
    expect(depSpec).toBe('aiapp:dep/@aiapp-run/store-plugin/market');
    expect(parseDepImportSpecifier(depSpec)).toEqual({
      packageId: storeId,
      exportName: 'market',
    });

    const dedupedBuildExternals = dedupeSharedExternalEntries([
      ...DEFAULT_HOST_SHARED_EXTERNALS,
      { specifier: 'react', provider: 'host', version: '19.3.1' },
      { specifier: 'react-dom', provider: 'host', version: '19.3.1' },
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-layout',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-modules',
    ]);
    expect(dedupedBuildExternals.filter((e) => e.specifier === 'react')).toEqual([
      { specifier: 'react', provider: 'host', version: '19.3.1' },
    ]);

    const storeMarketDigest = parseContentDigest(digestOf('store-market-bundle'));
    const dshComposerDigest = parseContentDigest(digestOf('dsh-composer-bundle'));
    const dshShortcutsDigest = parseContentDigest(digestOf('dsh-shortcuts-bundle'));
    const comfyClientDigest = parseContentDigest(digestOf('comfy-client-bundle'));

    const sharedReact = {
      specifier: 'react',
      versionRange: '19.3.1',
      singleton: true,
      owner: 'host-shell',
    } as const;
    const sharedCordis = {
      specifier: '@deepseek-ai/cordis',
      versionRange: '0.2.2-rc.4',
      singleton: true,
      owner: 'host-shell',
    } as const;

    const storeLayer2 = expectLayer2Contract({
      kind: 'layer2:runtime-dynamic-feature',
      schemaVersion: 1,
      layer: 2,
      packageId: '@aiapp-run/store-plugin',
      version: '0.1.6',
      exportName: 'market',
      exportKind: 'view',
      assembly: {
        via: 'assembledExports',
        asRole: 'view',
        artifactDigest: storeMarketDigest,
        viewId: 'market',
        viewLabel: 'AI App Store',
      },
      loadStrategy: 'lazy-on-demand',
      hotToggle: true,
      faultIsolation: {
        scope: 'single-plugin',
        preservesHostState: true,
        independentRetry: true,
      },
      sharedExternals: [sharedReact, sharedCordis],
    });
    const dshComposerLayer2 = expectLayer2Contract({
      kind: 'layer2:runtime-dynamic-feature',
      schemaVersion: 1,
      layer: 2,
      packageId: 'dsh-composer',
      version: '1.0.0',
      exportName: 'view',
      exportKind: 'view',
      assembly: {
        via: 'manifest-export',
        asRole: 'view',
        artifactDigest: dshComposerDigest,
        viewId: 'composer',
        viewLabel: 'DSH Composer',
      },
      loadStrategy: 'after-first-paint',
      hotToggle: true,
      faultIsolation: {
        scope: 'single-plugin',
        preservesHostState: true,
        independentRetry: true,
      },
      sharedExternals: [sharedReact, sharedCordis],
    });
    const dshShortcutsLayer2 = expectLayer2Contract({
      kind: 'layer2:runtime-dynamic-feature',
      schemaVersion: 1,
      layer: 2,
      packageId: 'dsh-shortcuts',
      version: '1.0.0',
      exportName: 'shortcutsContribution',
      exportKind: 'view',
      assembly: {
        via: 'manifest-export',
        asRole: 'view',
        artifactDigest: dshShortcutsDigest,
        viewId: 'shortcuts',
        viewLabel: 'Official Shortcuts',
      },
      loadStrategy: 'lazy-on-demand',
      hotToggle: true,
      faultIsolation: {
        scope: 'single-plugin',
        preservesHostState: true,
        independentRetry: true,
      },
      sharedExternals: [sharedReact],
    });
    const comfyClientLayer2 = expectLayer2Contract({
      kind: 'layer2:runtime-dynamic-feature',
      schemaVersion: 1,
      layer: 2,
      packageId: 'comfy',
      version: '1.0.0',
      exportName: 'client',
      exportKind: 'client',
      assembly: {
        via: 'manifest-export',
        asRole: 'client',
        artifactDigest: comfyClientDigest,
      },
      loadStrategy: 'after-first-paint',
      hotToggle: true,
      faultIsolation: {
        scope: 'single-plugin',
        preservesHostState: true,
        independentRetry: true,
      },
      sharedExternals: [sharedReact],
    });

    const dedup = deduplicateSharedExternals([
      storeLayer2,
      dshComposerLayer2,
      dshShortcutsLayer2,
      comfyClientLayer2,
    ]);
    expect(dedup.kind).toBe('resolved');
    if (dedup.kind === 'resolved') {
      const reactEntry = dedup.entries.find((e) => e.specifier === 'react');
      expect(reactEntry?.consumers).toEqual([
        '@aiapp-run/store-plugin',
        'dsh-composer',
        'dsh-shortcuts',
        'comfy',
      ]);
      const cordisEntry = dedup.entries.find((e) => e.specifier === '@deepseek-ai/cordis');
      expect(cordisEntry?.consumers).toEqual(['@aiapp-run/store-plugin', 'dsh-composer']);
    }

    const registry = parsePluginLayerRegistry([
      storeLayer2,
      dshComposerLayer2,
      dshShortcutsLayer2,
      comfyClientLayer2,
    ]);
    expect(registry).toHaveLength(4);
  });
});

test.describe('downstream-contracts: real read-only verification against aiapp-store, aiapp-dsh, aiapp-comfyui', () => {
  test('parses every real app.json and plugin.json manifest across all three downstream repos', () => {
    test.skip(
      !existsSync(STORE_REPO) || !existsSync(DSH_REPO) || !existsSync(COMFY_REPO),
      'sibling downstream repos not present in workspace',
    );

    const storeApp = parseAppDeclaration(readJsonFile(path.join(STORE_REPO, 'app.json')));
    expect(storeApp.id).toBe('aiapp-store');
    expect(storeApp.plugins.map((p) => `${p.id}@${p.version}`)).toEqual([
      'store-site-shell@0.1.0',
      '@aiapp-run/store-plugin@0.1.6',
    ]);
    expect(storeApp.views?.items[0]?.plugin).toBe('@aiapp-run/store-plugin');

    const dshApp = parseAppDeclaration(readJsonFile(path.join(DSH_REPO, 'app.json')));
    expect(dshApp.id).toBe('aiapp-dsh');
    expect(dshApp.dshKernel?.version).toBe('0.2.2-rc.4');
    expect(dshApp.plugins.map((p) => p.id)).toEqual([
      'dsh-shell',
      'dsh-composer',
      'dsh-shortcuts',
      'dsh-store-slot',
      'dsh-session-host',
    ]);

    const comfyApp = parseAppDeclaration(readJsonFile(path.join(COMFY_REPO, 'app', 'app.json')));
    expect(comfyApp.id).toBe('comfyui');
    expect(comfyApp.plugins.map((p) => p.id)).toEqual(['comfy']);

    const manifests = [
      path.join(STORE_REPO, 'packages', 'store-plugin', 'plugin.json'),
      path.join(STORE_REPO, 'packages', 'store-site', 'layer1', 'plugin.json'),
      path.join(DSH_REPO, 'plugins', 'dsh-shell', 'plugin.json'),
      path.join(DSH_REPO, 'plugins', 'dsh-composer', 'plugin.json'),
      path.join(DSH_REPO, 'plugins', 'dsh-shortcuts', 'plugin.json'),
      path.join(DSH_REPO, 'plugins', 'dsh-store-slot', 'plugin.json'),
      path.join(DSH_REPO, 'plugins', 'dsh-session-host', 'plugin.json'),
      path.join(COMFY_REPO, 'plugin', 'comfy', 'plugin.json'),
    ];
    const parsedManifests = manifests.map((manifestPath) =>
      parsePluginManifest(readJsonFile(manifestPath)),
    );
    expect(parsedManifests.map((m) => m.id)).toEqual([
      '@aiapp-run/store-plugin',
      'store-site-shell',
      'dsh-shell',
      'dsh-composer',
      'dsh-shortcuts',
      'dsh-store-slot',
      'dsh-session-host',
      'comfy',
    ]);

    const comfyManifest = parsedManifests.find((m) => m.id === 'comfy');
    expect(comfyManifest?.exports['react-container']?.sharedExternals).toEqual([
      'react',
      'react-dom/client',
    ]);
  });

  test('audits all real Layer 1 static HTML pages from aiapp-store, aiapp-dsh, and aiapp-comfyui', () => {
    test.skip(
      !existsSync(STORE_REPO) || !existsSync(DSH_REPO) || !existsSync(COMFY_REPO),
      'sibling downstream repos not present in workspace',
    );

    const pages: readonly {
      readonly packageId: string;
      readonly version: string;
      readonly exportName: string;
      readonly exportKind: 'shell' | 'public-detail';
      readonly routePath: string;
      readonly artifactRole: string;
      readonly htmlPath: string;
    }[] = [
      {
        packageId: 'store-site-shell',
        version: '0.1.0',
        exportName: 'shell',
        exportKind: 'shell',
        routePath: '/',
        artifactRole: 'index-html',
        htmlPath: path.join(STORE_REPO, 'packages', 'store-site', 'layer1', 'shell.html'),
      },
      {
        packageId: 'store-site-shell',
        version: '0.1.0',
        exportName: 'detail',
        exportKind: 'public-detail',
        routePath: '/detail',
        artifactRole: 'public-detail',
        htmlPath: path.join(STORE_REPO, 'packages', 'store-site', 'layer1', 'detail.html'),
      },
      {
        packageId: 'store-site-shell',
        version: '0.1.0',
        exportName: 'terms',
        exportKind: 'public-detail',
        routePath: '/terms',
        artifactRole: 'public-page:/terms',
        htmlPath: path.join(STORE_REPO, 'packages', 'store-site', 'layer1', 'terms.html'),
      },
      {
        packageId: 'store-site-shell',
        version: '0.1.0',
        exportName: 'privacy',
        exportKind: 'public-detail',
        routePath: '/privacy',
        artifactRole: 'public-page:/privacy',
        htmlPath: path.join(STORE_REPO, 'packages', 'store-site', 'layer1', 'privacy.html'),
      },
      {
        packageId: 'dsh-shell',
        version: '1.0.0',
        exportName: 'shell',
        exportKind: 'shell',
        routePath: '/',
        artifactRole: 'index-html',
        htmlPath: path.join(DSH_REPO, 'plugins', 'dsh-shell', 'shell.html'),
      },
      {
        packageId: 'dsh-shell',
        version: '1.0.0',
        exportName: 'detail',
        exportKind: 'public-detail',
        routePath: '/detail',
        artifactRole: 'public-detail',
        htmlPath: path.join(DSH_REPO, 'plugins', 'dsh-shell', 'detail.html'),
      },
      {
        packageId: 'comfy',
        version: '1.0.0',
        exportName: 'shell',
        exportKind: 'shell',
        routePath: '/',
        artifactRole: 'index-html',
        htmlPath: path.join(COMFY_REPO, 'plugin', 'comfy', 'shell.html'),
      },
    ];

    for (const page of pages) {
      const html = readFileSync(page.htmlPath, 'utf8');
      const contract = expectLayer1Contract({
        kind: 'layer1:static-first-screen',
        schemaVersion: 1,
        layer: 1,
        packageId: page.packageId,
        version: page.version,
        exportName: page.exportName,
        exportKind: page.exportKind,
        delivery: 'static-html',
        jsRequired: false,
        publicity: 'public-only',
        routes: [
          {
            path: page.routePath,
            artifactRole: page.artifactRole,
            artifactDigest: parseContentDigest(digestOf(html)),
            mediaType: 'text/html',
            sitemapIncluded: page.routePath === '/',
          },
        ],
      });

      expect(auditLayer1StaticFirstScreen({ html, contract })).toEqual({
        kind: 'pass',
        jsIndependent: true,
        publicOnly: true,
      });

      const tampered = auditLayer1StaticFirstScreen({
        html: `${html}\n<script>console.log("STORE_PUBLISH_TOKEN")</script>`,
        contract,
      });
      expect(tampered.kind).toBe('fail');
      if (tampered.kind === 'fail') {
        const kinds = tampered.violations.map((v) => v.kind);
        expect(kinds).toContain('script-tag');
        expect(kinds).toContain('private-data-leak');
      }
    }
  });

  test('builds real @aiapp-run/store-plugin exports with sharedExternals deduplication and SHA-256 lock verification', async () => {
    test.skip(!existsSync(STORE_REPO), 'aiapp-store repo not present in workspace');

    const storePluginDir = path.join(STORE_REPO, 'packages', 'store-plugin');

    const clientRun1 = await buildLockedPackageExport({
      pluginDir: storePluginDir,
      exportName: 'client',
      sharedExternals: STORE_HOST_SHARED_EXTERNALS,
      hostProvidedExternals: STORE_HOST_PROVIDED_EXTERNALS,
    });
    const clientRun2 = await buildLockedPackageExport({
      pluginDir: storePluginDir,
      exportName: 'client',
      sharedExternals: STORE_HOST_SHARED_EXTERNALS,
      hostProvidedExternals: STORE_HOST_PROVIDED_EXTERNALS,
    });

    expect(clientRun1.exportItem.packageId).toBe('@aiapp-run/store-plugin');
    expect(clientRun1.dependencyLock.lockDigest).toBe(clientRun2.dependencyLock.lockDigest);
    expect(clientRun1.externalizedSpecifiers).toContain('react');
    expect(clientRun1.externalizedSpecifiers).toContain('react-dom/client');
    expect(clientRun1.externalizedSpecifiers).toContain('react/jsx-runtime');
    expect(clientRun1.externalizedSpecifiers).toContain('@deepseek-ai/dsh-client-ui-primitives');

    const clientCode = clientRun1.exportItem.bytes.toString('utf8');
    expect(clientCode).toContain('from "react"');
    expect(clientCode).toContain('from "react-dom/client"');
    expect(clientCode).toContain('from "@deepseek-ai/dsh-client-ui-primitives"');

    const marketBuilt = await buildLockedPackageExport({
      pluginDir: storePluginDir,
      exportName: 'market',
      sharedExternals: STORE_HOST_SHARED_EXTERNALS,
      hostProvidedExternals: STORE_HOST_PROVIDED_EXTERNALS,
    });
    expect(marketBuilt.exportItem.packageId).toBe('@aiapp-run/store-plugin');
    expect(marketBuilt.externalizedSpecifiers).toContain('react');
    expect(marketBuilt.externalizedSpecifiers).toContain('react/jsx-runtime');
    expect(marketBuilt.externalizedSpecifiers).toContain('@deepseek-ai/dsh-client-ui-primitives');

    expect(
      parsePackageDependencyLock(JSON.parse(JSON.stringify(marketBuilt.dependencyLock))),
    ).toEqual(marketBuilt.dependencyLock);

    const tamperedBytes = Buffer.from(marketBuilt.exportItem.bytes);
    tamperedBytes[0] = (tamperedBytes[0] ?? 0) ^ 0xff;
    expect(() =>
      verifyPackageDependencyLockIntegrity({
        lock: marketBuilt.dependencyLock,
        rootBytes: tamperedBytes,
        dependencyArtifacts: [],
      }),
    ).toThrow(/SHA-256 mismatch/i);

    await expect(
      buildLockedPackageExport({
        pluginDir: storePluginDir,
        exportName: 'market',
        sharedExternals: STORE_HOST_SHARED_EXTERNALS,
        hostProvidedExternals: { ...STORE_HOST_PROVIDED_EXTERNALS, react: '18.3.1' },
      }),
    ).rejects.toThrow(ContractError);

    const storeLayer1Dir = path.join(STORE_REPO, 'packages', 'store-site', 'layer1');
    const storeApp = parseAppDeclaration(readJsonFile(path.join(STORE_REPO, 'app.json')));
    const storePublicPages = storeApp.publicPages ?? [];
    const storeNavigationPaths = ['/', '/detail', ...storePublicPages.map((page) => page.path)];
    const storeLayer1ExportNames = [
      'shell',
      'detail',
      ...storePublicPages.map((page) => page.exportName),
    ];
    for (const exportName of storeLayer1ExportNames) {
      const builtPage = await buildLockedPackageExport({
        pluginDir: storeLayer1Dir,
        exportName,
        allowedNavigationPaths: storeNavigationPaths,
      });
      expect(builtPage.exportItem.mediaType).toBe('text/html');
      expect(builtPage.exportItem.bytes.toString('utf8')).toContain('<style>');
    }
  });

  test('builds real aiapp-dsh and aiapp-comfyui apps and verifies SHA-256 locks fail closed on drift', async () => {
    test.skip(
      !existsSync(DSH_REPO) || !existsSync(COMFY_REPO),
      'aiapp-dsh or aiapp-comfyui repo not present in workspace',
    );

    const scratch = makeTempDir('aiapp-downstream-verify-');
    try {
      const dshWorkDir = path.join(scratch, 'dsh-work');
      const dshBuilt = await buildApp({
        appJsonPath: path.join(DSH_REPO, 'app.json'),
        workDir: dshWorkDir,
        pluginDirs: {
          'dsh-shell': path.join(DSH_REPO, 'plugins', 'dsh-shell'),
          'dsh-composer': path.join(DSH_REPO, 'plugins', 'dsh-composer'),
          'dsh-shortcuts': path.join(DSH_REPO, 'plugins', 'dsh-shortcuts'),
          'dsh-store-slot': path.join(DSH_REPO, 'plugins', 'dsh-store-slot'),
          'dsh-session-host': path.join(DSH_REPO, 'plugins', 'dsh-session-host'),
        },
        sharedExternals: [...DEFAULT_HOST_SHARED_EXTERNALS],
      });

      const dshLock = parseCompositionLock(dshBuilt.lock);
      expect(digestOfJson(dshLock)).toBe(dshBuilt.releaseId);
      expect(verifyWorkDirArtifacts(dshWorkDir)).toEqual(dshLock);

      const indexArtifact = dshLock.artifacts.find((a) => a.role === 'index-html');
      if (indexArtifact === undefined) {
        throw new Error('expected index-html artifact in dsh composition lock');
      }
      const indexArtifactPath = path.join(
        dshWorkDir,
        'artifacts',
        indexArtifact.digest.slice('sha256:'.length),
      );
      const originalIndex = readFileSync(indexArtifactPath);
      const flippedIndex = Buffer.from(originalIndex);
      flippedIndex[0] = (flippedIndex[0] ?? 0) ^ 0xff;
      writeFileSync(indexArtifactPath, flippedIndex);
      expect(() => verifyWorkDirArtifacts(dshWorkDir)).toThrow(/digest mismatch/i);
      writeFileSync(indexArtifactPath, originalIndex);

      const comfyReactContainer = await buildLockedPackageExport({
        pluginDir: path.join(COMFY_REPO, 'plugin', 'comfy'),
        exportName: 'react-container',
        hostProvidedExternals: {
          react: '19.3.1',
          'react-dom': '19.3.1',
        },
      });
      expect(comfyReactContainer.dependencyLock.sharedExternals).toEqual([
        { specifier: 'react', provider: 'host' },
        { specifier: 'react-dom/client', provider: 'host' },
      ]);
      expect(comfyReactContainer.externalizedSpecifiers).toContain('react');
      expect(comfyReactContainer.externalizedSpecifiers).toContain('react-dom/client');

      const dbPath = path.join(scratch, 'comfy-catalog.sqlite');
      const catalogWorkDir = path.join(scratch, 'comfy-catalog-work');
      publishExport({ dbPath, workDir: catalogWorkDir, item: comfyReactContainer.exportItem });
      expect(
        verifyPublishedExportLock({
          dbPath,
          workDir: catalogWorkDir,
          lock: comfyReactContainer.dependencyLock,
        }),
      ).toEqual({
        lockDigest: comfyReactContainer.dependencyLock.lockDigest,
        rootDigest: comfyReactContainer.exportItem.artifactDigest,
        verifiedDependencyCount: 0,
      });

      const rootArtifactPath = path.join(
        catalogWorkDir,
        'artifacts',
        comfyReactContainer.exportItem.artifactDigest.slice('sha256:'.length),
      );
      const originalRoot = readFileSync(rootArtifactPath);
      const corruptedRoot = Buffer.from(originalRoot);
      corruptedRoot[0] = (corruptedRoot[0] ?? 0) ^ 0xff;
      writeFileSync(rootArtifactPath, corruptedRoot);
      expect(() =>
        verifyPublishedExportLock({
          dbPath,
          workDir: catalogWorkDir,
          lock: comfyReactContainer.dependencyLock,
        }),
      ).toThrow(/artifact digest mismatch/i);

      const comfyWorkDir = path.join(scratch, 'comfy-work');
      const comfyBuilt = await buildApp({
        appJsonPath: path.join(COMFY_REPO, 'app', 'app.json'),
        workDir: comfyWorkDir,
        pluginDirs: {
          comfy: path.join(COMFY_REPO, 'plugin', 'comfy'),
        },
      });
      expect(verifyWorkDirArtifacts(comfyWorkDir)).toEqual(parseCompositionLock(comfyBuilt.lock));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('builds real aiapp-store directly via buildApp with inlined Layer 1 CSS and fail-closed lock verification', async () => {
    test.skip(!existsSync(STORE_REPO), 'aiapp-store repo not present in workspace');

    const storeLayer1Dir = path.join(STORE_REPO, 'packages', 'store-site', 'layer1');
    for (const fileName of ['detail.html', 'terms.html', 'privacy.html'] as const) {
      const rawHtml = readFileSync(path.join(storeLayer1Dir, fileName), 'utf8');
      expect(rawHtml).toContain('<style>');
      expect(rawHtml).not.toMatch(/href=["']\.\/layer1\.css["']/i);
    }

    const scratch = makeTempDir('aiapp-store-buildapp-');
    try {
      const storeApp = parseAppDeclaration(readJsonFile(path.join(STORE_REPO, 'app.json')));
      const storePublicPageRoles = (storeApp.publicPages ?? []).map((page) =>
        publicPageArtifactRole(page.path),
      );
      const storeWorkDir = path.join(scratch, 'store-work');
      const storeBuilt = await buildApp({
        appJsonPath: path.join(STORE_REPO, 'app.json'),
        workDir: storeWorkDir,
        pluginDirs: {
          'store-site-shell': storeLayer1Dir,
          '@aiapp-run/store-plugin': path.join(STORE_REPO, 'packages', 'store-plugin'),
        },
        sharedExternals: STORE_HOST_SHARED_EXTERNALS,
        hostProvidedExternals: STORE_HOST_PROVIDED_EXTERNALS,
      });

      const storeLock = parseCompositionLock(storeBuilt.lock);
      expect(digestOfJson(storeLock)).toBe(storeBuilt.releaseId);
      expect(verifyWorkDirArtifacts(storeWorkDir)).toEqual(storeLock);
      expect(storeLock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-detail',
        ...storePublicPageRoles,
        'client-script',
        'view-module:market',
      ]);

      for (const role of ['index-html', 'public-detail', ...storePublicPageRoles]) {
        const artifact = storeLock.artifacts.find((item) => item.role === role);
        if (artifact === undefined) {
          throw new Error(`expected ${role} artifact in aiapp-store composition lock`);
        }
        const html = readFileSync(
          path.join(storeWorkDir, 'artifacts', artifact.digest.slice('sha256:'.length)),
          'utf8',
        );
        expect(html).toContain('<style>');
      }

      const detailArtifact = storeLock.artifacts.find((item) => item.role === 'public-detail');
      if (detailArtifact === undefined) {
        throw new Error('expected public-detail artifact in aiapp-store composition lock');
      }
      const detailPath = path.join(
        storeWorkDir,
        'artifacts',
        detailArtifact.digest.slice('sha256:'.length),
      );
      const originalDetail = readFileSync(detailPath);
      const tamperedDetail = Buffer.from(originalDetail);
      tamperedDetail[0] = (tamperedDetail[0] ?? 0) ^ 0xff;
      writeFileSync(detailPath, tamperedDetail);
      expect(() => verifyWorkDirArtifacts(storeWorkDir)).toThrow(/digest mismatch/i);
      writeFileSync(detailPath, originalDetail);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test.describe('downstream-contracts: real read-only verification against aiapp-gitcell and aiapp-domon', () => {
  test('parses real app.json and plugin.json manifests and audits Layer 1 HTML for aiapp-gitcell and aiapp-domon', () => {
    test.skip(
      !existsSync(GITCELL_REPO) || !existsSync(DOMON_REPO),
      'aiapp-gitcell or aiapp-domon repo not present in workspace',
    );

    const gitcellApp = parseAppDeclaration(
      readJsonFile(path.join(GITCELL_REPO, 'app', 'app.json')),
    );
    expect(gitcellApp.id).toBe('gitcell');
    expect(gitcellApp.dshKernel?.version).toBe('0.2.2-rc.4');
    expect(gitcellApp.plugins.map((p) => p.id)).toEqual([
      'gitcell-shell',
      'gitcell-client',
      'gitcell-git-view',
      'gitcell-git-editor',
      'gitcell-chat-sidebar',
      'gitcell-host',
    ]);
    expect(gitcellApp.publicPages).toEqual([{ path: '/overview', exportName: 'public-overview' }]);
    expect(gitcellApp.views?.items.map((item) => item.id)).toEqual([
      'git-browser',
      'git-editor',
      'git-chat-sidebar',
    ]);

    const domonApp = parseAppDeclaration(
      readJsonFile(path.join(DOMON_REPO, 'apps', 'domon-site', 'app.json')),
    );
    expect(domonApp.id).toBe('domon-site');
    expect(domonApp.plugins.map((p) => `${p.id}@${p.version}`)).toEqual([
      'domon-brand-plugin@1.0.0',
      'domon-billing-boundary@1.0.0',
    ]);

    const manifests = [
      path.join(GITCELL_REPO, 'plugin', 'shell', 'plugin.json'),
      path.join(GITCELL_REPO, 'plugin', 'client', 'plugin.json'),
      path.join(GITCELL_REPO, 'plugin', 'git-view', 'plugin.json'),
      path.join(GITCELL_REPO, 'plugin', 'git-editor', 'plugin.json'),
      path.join(GITCELL_REPO, 'plugin', 'chat-sidebar', 'plugin.json'),
      path.join(GITCELL_REPO, 'plugin', 'host', 'plugin.json'),
      path.join(DOMON_REPO, 'packages', 'domon-brand-plugin', 'plugin.json'),
      path.join(DOMON_REPO, 'packages', 'domon-billing-boundary', 'plugin.json'),
    ];
    const parsedManifests = manifests.map((manifestPath) =>
      parsePluginManifest(readJsonFile(manifestPath)),
    );
    expect(parsedManifests.map((m) => m.id)).toEqual([
      'gitcell-shell',
      'gitcell-client',
      'gitcell-git-view',
      'gitcell-git-editor',
      'gitcell-chat-sidebar',
      'gitcell-host',
      'domon-brand-plugin',
      'domon-billing-boundary',
    ]);

    const sidebarManifest = parsedManifests.find((m) => m.id === 'gitcell-chat-sidebar');
    expect(sidebarManifest?.exports['sidebar']?.sharedExternals).toEqual([
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
    ]);

    const gitcellHostManifest = parsedManifests.find((m) => m.id === 'gitcell-host');
    expect(gitcellHostManifest?.exports['host']?.interfaceVersion).toBe(1);

    const pages: readonly {
      readonly packageId: string;
      readonly version: string;
      readonly exportName: string;
      readonly exportKind: 'shell' | 'public-detail';
      readonly routePath: string;
      readonly artifactRole: string;
      readonly htmlPath: string;
    }[] = [
      {
        packageId: 'gitcell-shell',
        version: '0.1.0',
        exportName: 'shell',
        exportKind: 'shell',
        routePath: '/',
        artifactRole: 'index-html',
        htmlPath: path.join(GITCELL_REPO, 'plugin', 'shell', 'shell.html'),
      },
      {
        packageId: 'gitcell-shell',
        version: '0.1.0',
        exportName: 'public-detail',
        exportKind: 'public-detail',
        routePath: '/detail',
        artifactRole: 'public-detail',
        htmlPath: path.join(GITCELL_REPO, 'plugin', 'shell', 'overview.html'),
      },
      {
        packageId: 'gitcell-shell',
        version: '0.1.0',
        exportName: 'public-overview',
        exportKind: 'public-detail',
        routePath: '/overview',
        artifactRole: 'public-page:/overview',
        htmlPath: path.join(GITCELL_REPO, 'plugin', 'shell', 'public-overview.html'),
      },
      {
        packageId: 'domon-brand-plugin',
        version: '1.0.0',
        exportName: 'shell',
        exportKind: 'shell',
        routePath: '/',
        artifactRole: 'index-html',
        htmlPath: path.join(DOMON_REPO, 'packages', 'domon-brand-plugin', 'shell.html'),
      },
      {
        packageId: 'domon-brand-plugin',
        version: '1.0.0',
        exportName: 'detail',
        exportKind: 'public-detail',
        routePath: '/detail',
        artifactRole: 'public-detail',
        htmlPath: path.join(DOMON_REPO, 'packages', 'domon-brand-plugin', 'detail.html'),
      },
    ];

    for (const page of pages) {
      const html = readFileSync(page.htmlPath, 'utf8');
      const contract = expectLayer1Contract({
        kind: 'layer1:static-first-screen',
        schemaVersion: 1,
        layer: 1,
        packageId: page.packageId,
        version: page.version,
        exportName: page.exportName,
        exportKind: page.exportKind,
        delivery: 'static-html',
        jsRequired: false,
        publicity: 'public-only',
        routes: [
          {
            path: page.routePath,
            artifactRole: page.artifactRole,
            artifactDigest: parseContentDigest(digestOf(html)),
            mediaType: 'text/html',
            sitemapIncluded: page.routePath === '/',
          },
        ],
      });

      expect(auditLayer1StaticFirstScreen({ html, contract })).toEqual({
        kind: 'pass',
        jsIndependent: true,
        publicOnly: true,
      });

      const tampered = auditLayer1StaticFirstScreen({
        html: `${html}\n<script>console.log("STORE_PUBLISH_TOKEN")</script>`,
        contract,
      });
      expect(tampered.kind).toBe('fail');
      if (tampered.kind === 'fail') {
        const kinds = tampered.violations.map((v) => v.kind);
        expect(kinds).toContain('script-tag');
        expect(kinds).toContain('private-data-leak');
      }
    }
  });

  test('builds real aiapp-gitcell and aiapp-domon apps plus gitcell sidebar locked export and verifies fail-closed locks', async () => {
    test.skip(
      !existsSync(GITCELL_REPO) || !existsSync(DOMON_REPO),
      'aiapp-gitcell or aiapp-domon repo not present in workspace',
    );

    const scratch = makeTempDir('aiapp-gitcell-domon-verify-');
    try {
      const gitcellWorkDir = path.join(scratch, 'gitcell-work');
      const gitcellBuilt = await buildApp({
        appJsonPath: path.join(GITCELL_REPO, 'app', 'app.json'),
        workDir: gitcellWorkDir,
        pluginDirs: {
          'gitcell-shell': path.join(GITCELL_REPO, 'plugin', 'shell'),
          'gitcell-client': path.join(GITCELL_REPO, 'plugin', 'client'),
          'gitcell-git-view': path.join(GITCELL_REPO, 'plugin', 'git-view'),
          'gitcell-git-editor': path.join(GITCELL_REPO, 'plugin', 'git-editor'),
          'gitcell-chat-sidebar': path.join(GITCELL_REPO, 'plugin', 'chat-sidebar'),
          'gitcell-host': path.join(GITCELL_REPO, 'plugin', 'host'),
        },
        sharedExternals: [...DEFAULT_HOST_SHARED_EXTERNALS],
      });

      const gitcellLock = parseCompositionLock(gitcellBuilt.lock);
      expect(digestOfJson(gitcellLock)).toBe(gitcellBuilt.releaseId);
      expect(verifyWorkDirArtifacts(gitcellWorkDir)).toEqual(gitcellLock);
      expect(gitcellLock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-detail',
        'public-page:/overview',
        'client-script',
        'host-module',
        'view-module:git-browser',
        'view-module:git-editor',
        'view-module:git-chat-sidebar',
        'dsh-kernel-base',
      ]);

      const gitcellSidebarBuilt = await buildLockedPackageExport({
        pluginDir: path.join(GITCELL_REPO, 'plugin', 'chat-sidebar'),
        exportName: 'sidebar',
        hostProvidedExternals: {
          react: '19.3.1',
          'react-dom': '19.3.1',
        },
      });
      expect(gitcellSidebarBuilt.exportItem.packageId).toBe('gitcell-chat-sidebar');
      expect(gitcellSidebarBuilt.externalizedSpecifiers).toContain('react');
      expect(gitcellSidebarBuilt.externalizedSpecifiers).toContain('react-dom/client');
      expect(gitcellSidebarBuilt.dependencyLock.sharedExternals).toEqual([
        { specifier: 'react', provider: 'host' },
        { specifier: 'react-dom', provider: 'host' },
        { specifier: 'react-dom/client', provider: 'host' },
        { specifier: 'react/jsx-runtime', provider: 'host' },
      ]);

      const tamperedSidebar = Buffer.from(gitcellSidebarBuilt.exportItem.bytes);
      tamperedSidebar[0] = (tamperedSidebar[0] ?? 0) ^ 0xff;
      expect(() =>
        verifyPackageDependencyLockIntegrity({
          lock: gitcellSidebarBuilt.dependencyLock,
          rootBytes: tamperedSidebar,
          dependencyArtifacts: [],
        }),
      ).toThrow(/SHA-256 mismatch/i);

      const domonWorkDir = path.join(scratch, 'domon-work');
      const domonBuilt = await buildApp({
        appJsonPath: path.join(DOMON_REPO, 'apps', 'domon-site', 'app.json'),
        workDir: domonWorkDir,
        pluginDirs: {
          'domon-brand-plugin': path.join(DOMON_REPO, 'packages', 'domon-brand-plugin'),
          'domon-billing-boundary': path.join(DOMON_REPO, 'packages', 'domon-billing-boundary'),
        },
      });

      const domonLock = parseCompositionLock(domonBuilt.lock);
      expect(digestOfJson(domonLock)).toBe(domonBuilt.releaseId);
      expect(verifyWorkDirArtifacts(domonWorkDir)).toEqual(domonLock);
      expect(domonLock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-detail',
        'client-script',
        'host-module',
      ]);

      const domonHostArtifact = domonLock.artifacts.find((item) => item.role === 'host-module');
      if (domonHostArtifact === undefined) {
        throw new Error('expected host-module artifact in domon-site composition lock');
      }
      const domonHostPath = path.join(
        domonWorkDir,
        'artifacts',
        domonHostArtifact.digest.slice('sha256:'.length),
      );
      const originalDomonHost = readFileSync(domonHostPath);
      const tamperedDomonHost = Buffer.from(originalDomonHost);
      tamperedDomonHost[0] = (tamperedDomonHost[0] ?? 0) ^ 0xff;
      writeFileSync(domonHostPath, tamperedDomonHost);
      expect(() => verifyWorkDirArtifacts(domonWorkDir)).toThrow(/digest mismatch/i);
      writeFileSync(domonHostPath, originalDomonHost);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

interface CheckAllHelpers {
  readonly resolveZStagingAuditRepos: (
    workspaceDir: string,
    env?: NodeJS.ProcessEnv,
  ) => {
    readonly selectedRepos: readonly string[];
    readonly absentRepos: readonly string[];
  };
  readonly auditHandshakeNoTmpPaths: (doc: unknown) => {
    readonly violations: readonly {
      readonly jsonPath: string;
      readonly token: string;
      readonly value: string;
    }[];
    readonly scannedStrings: number;
    readonly allowedTmpMatches: number;
  };
  readonly checkHandshakeNoTmpPaths: (handshakePath?: string | null) => string;
}

test.describe('downstream-contracts: audit-6repo-staging --repos/--fail-on-drift and handshake-no-tmp-paths gates', () => {
  test('filters repositories via --repos <comma-list>, enforces --fail-on-drift on selected subset only, and rejects invalid repo lists', () => {
    test.skip(
      !existsSync(path.join(CORE_ROOT, 'dist', 'control', 'staging-config.js')),
      'audit-6repo-staging CLI requires built dist/ build products; exercised with dist/ by check-all core-regression-suites',
    );
    const scriptPath = path.join(CORE_ROOT, 'scripts', 'audit-6repo-staging.mjs');
    const coreStagingConfigPath = path.join(CORE_ROOT, 'config', 'wrangler-staging.jsonc');
    expect(existsSync(scriptPath)).toBe(true);
    expect(existsSync(coreStagingConfigPath)).toBe(true);

    const scratch = makeTempDir('aiapp-audit-subset-');
    try {
      const workspaceDir = path.join(scratch, 'repos');
      const writeRepoFile = (repoName: string, relPath: string, content: unknown): void => {
        const fullPath = path.join(workspaceDir, repoName, relPath);
        mkdirSync(path.dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
      };

      writeRepoFile(
        'aiapp-core',
        'config/wrangler-staging.jsonc',
        parseJsonc(readFileSync(coreStagingConfigPath, 'utf8'), coreStagingConfigPath),
      );
      writeRepoFile('aiapp-gitcell', 'wrangler.jsonc', {
        name: 'gitcell-staging',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'gitcell-db-staging',
            database_id: '00000000-0000-0000-0000-000000000000',
          },
        ],
        r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs-staging' }],
        durable_objects: {
          bindings: [
            { name: 'REPO', class_name: 'RepoCell' },
            { name: 'REGISTRY', class_name: 'Registry' },
          ],
        },
        vars: {
          GITCELL_APP_URL: 'https://staging-git.aiapp.run',
          DOMON_ISSUER_ORIGIN: 'https://staging-auth.aiapp.run',
          GITCELL_OAUTH_CLIENT_SOURCES: 'domon-git',
          GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
          GITCELL_LOCAL_DEV: 'false',
          OAUTH2_ENABLED: 'true',
        },
      });
      writeRepoFile('aiapp-comfyui', 'wrangler.jsonc', {
        name: 'aiapp-comfyui-worker-staging',
        d1_databases: [
          {
            binding: 'DATABASE',
            database_name: 'aiapp-comfyui-db-staging',
            database_id: '00000000-0000-0000-0000-000000000000',
          },
        ],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
        vars: {
          DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
          COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
          COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
          COMFY_QUEUE_ALLOW_INSECURE_HTTP: '0',
        },
      });
      writeRepoFile('aiapp-domon', 'packages/domon-auth-worker/wrangler.jsonc', {
        name: 'domon-auth-worker',
        vars: { PUBLIC_BASE_URL: 'http://127.0.0.1:19740' },
      });

      const artifactPath = path.join(scratch, 'staging-topology.json');
      writeFileSync(
        artifactPath,
        JSON.stringify(buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY), null, 2),
        'utf8',
      );

      const zCleanRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--repos',
          'core,gitcell,comfyui',
          '--fail-on-drift',
          '--json',
          '--workspace-dir',
          workspaceDir,
          '--topology',
          artifactPath,
        ],
        { cwd: CORE_ROOT, encoding: 'utf8' },
      );
      expect(zCleanRun.status).toBe(0);
      const zCleanReport = JSON.parse(zCleanRun.stdout);
      expect(zCleanReport.selectedRepos).toEqual(['core', 'gitcell', 'comfyui']);
      expect(zCleanReport.driftedRepos).toEqual([]);
      expect(Object.keys(zCleanReport.repos)).toEqual(['core', 'gitcell', 'comfyui']);
      expect(zCleanReport.summary.repos).toEqual({
        total: 3,
        aligned: 0,
        templateOnly: 3,
        drifted: 0,
      });
      expect(zCleanReport.summary.workers).toEqual({
        total: 3,
        aligned: 0,
        templateOnly: 3,
        drifted: 0,
      });

      const equalsSyntaxTextRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--repos=core,comfyui',
          '--fail-on-drift',
          '--workspace-dir',
          workspaceDir,
          '--topology',
          artifactPath,
        ],
        { cwd: CORE_ROOT, encoding: 'utf8' },
      );
      expect(equalsSyntaxTextRun.status).toBe(0);
      expect(equalsSyntaxTextRun.stdout).toContain('repos=core,comfyui');
      expect(equalsSyntaxTextRun.stdout).not.toContain('domon (aiapp-domon)');

      writeRepoFile('aiapp-gitcell', 'wrangler.jsonc', {
        name: 'aiapp-gitcell',
        vars: { GITCELL_APP_URL: 'http://127.0.0.1:19620' },
      });

      const zDriftedStrictRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--repos',
          'core,gitcell,comfyui',
          '--fail-on-drift',
          '--json',
          '--workspace-dir',
          workspaceDir,
          '--topology',
          artifactPath,
        ],
        { cwd: CORE_ROOT, encoding: 'utf8' },
      );
      expect(zDriftedStrictRun.status).toBe(1);
      const zDriftedReport = JSON.parse(zDriftedStrictRun.stdout);
      expect(zDriftedReport.selectedRepos).toEqual(['core', 'gitcell', 'comfyui']);
      expect(zDriftedReport.driftedRepos).toEqual(['gitcell']);
      expect(zDriftedReport.summary.repos.drifted).toBe(1);
      expect(zDriftedReport.summary.workers.drifted).toBe(1);

      const coreOnlyRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--repos',
          'core',
          '--fail-on-drift',
          '--json',
          '--workspace-dir',
          workspaceDir,
          '--topology',
          artifactPath,
        ],
        { cwd: CORE_ROOT, encoding: 'utf8' },
      );
      expect(coreOnlyRun.status).toBe(0);
      expect(JSON.parse(coreOnlyRun.stdout).selectedRepos).toEqual(['core']);

      const zDriftedNonStrictRun = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--repos',
          'core,gitcell,comfyui',
          '--json',
          '--workspace-dir',
          workspaceDir,
          '--topology',
          artifactPath,
        ],
        { cwd: CORE_ROOT, encoding: 'utf8' },
      );
      expect(zDriftedNonStrictRun.status).toBe(0);
      expect(JSON.parse(zDriftedNonStrictRun.stdout).driftedRepos).toEqual(['gitcell']);

      const invalidRepoRun = spawnSync(process.execPath, [scriptPath, '--repos', 'core,bogus'], {
        cwd: CORE_ROOT,
        encoding: 'utf8',
      });
      expect(invalidRepoRun.status).toBe(1);
      expect(invalidRepoRun.stderr).toMatch(/Invalid repo ID "bogus"/);

      const emptySegmentRun = spawnSync(process.execPath, [scriptPath, '--repos', 'core,,gitcell'], {
        cwd: CORE_ROOT,
        encoding: 'utf8',
      });
      expect(emptySegmentRun.status).toBe(1);
      expect(emptySegmentRun.stderr).toMatch(/empty entry/i);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('check-all resolveZStagingAuditRepos and handshake-no-tmp-paths enforce fail-closed boundaries', async () => {
    const checkAllUrl = pathToFileURL(path.join(CORE_ROOT, 'scripts', 'check-all.mjs')).href;
    const helpers = (await import(checkAllUrl)) as unknown as CheckAllHelpers;

    const scratch = makeTempDir('aiapp-check-all-gates-');
    try {
      const emptyWorkspace = path.join(scratch, 'isolated-workspace');
      mkdirSync(emptyWorkspace, { recursive: true });
      expect(helpers.resolveZStagingAuditRepos(emptyWorkspace, {})).toEqual({
        selectedRepos: ['core'],
        absentRepos: ['gitcell', 'comfyui'],
      });
      expect(
        helpers.resolveZStagingAuditRepos(emptyWorkspace, { AIAPP_REPOS_DIR: emptyWorkspace }),
      ).toEqual({
        selectedRepos: ['core', 'gitcell', 'comfyui'],
        absentRepos: [],
      });

      mkdirSync(path.join(emptyWorkspace, 'aiapp-gitcell'), { recursive: true });
      mkdirSync(path.join(emptyWorkspace, 'aiapp-comfyui'), { recursive: true });
      expect(helpers.resolveZStagingAuditRepos(emptyWorkspace, {})).toEqual({
        selectedRepos: ['core', 'gitcell', 'comfyui'],
        absentRepos: [],
      });

      const missingHandshake = path.join(scratch, 'does-not-exist.json');
      expect(helpers.checkHandshakeNoTmpPaths(missingHandshake)).toContain('absent');

      const cleanHandshake = {
        schemaVersion: 1,
        ready: true,
        coreRepoPath: '/workspace/aiapp-core',
        authoritativeDocPath: '/workspace/aiapp-core/docs/PLUGIN_LAYERS_AND_PACKAGING.md',
        packageExports: {
          buildCommand: 'pnpm --dir /workspace/aiapp-core run build',
        },
        stagingTopology: {
          artifactPath: '/tmp/aiapp-6repo-sync/staging-topology.json',
          docPath: '/workspace/aiapp-core/docs/STAGING_TOPOLOGY.md',
        },
        verification: {
          coreTestCommand:
            '.agents/skills/verify-core/scripts/verify-core.mjs check --evidence-dir /tmp/aiapp-core-verify-evidence',
          evidenceDir: '/tmp/aiapp-core-verify-evidence',
        },
      };
      const cleanPath = path.join(scratch, 'clean-core-contract-ready.json');
      writeFileSync(cleanPath, JSON.stringify(cleanHandshake, null, 2), 'utf8');
      expect(helpers.checkHandshakeNoTmpPaths(cleanPath)).toContain('0 disallowed /tmp/ paths');

      const poisonedCases: readonly Record<string, unknown>[] = [
        { ...cleanHandshake, coreRepoPath: '/tmp/zw6-wt/z-w6-2' },
        {
          ...cleanHandshake,
          authoritativeDocPath: '/tmp/zw5-wt/z-w5-4/docs/PLUGIN_LAYERS_AND_PACKAGING.md',
        },
        {
          ...cleanHandshake,
          packageExports: { buildCommand: 'pnpm --dir /tmp/zw6-wt/z-w6-2 run build' },
        },
        {
          ...cleanHandshake,
          stagingTopology: {
            artifactPath: '/tmp/aiapp-6repo-sync/../zw6-wt/z-w6-2/staging-topology.json',
            docPath: '/workspace/aiapp-core/docs/STAGING_TOPOLOGY.md',
          },
        },
        {
          ...cleanHandshake,
          verification: {
            coreTestCommand:
              '/tmp/zw6-wt/z-w6-2/.agents/skills/verify-core/scripts/verify-core.mjs check --evidence-dir /tmp/aiapp-core-verify-evidence',
            evidenceDir: '/tmp/aiapp-core-verify-evidence',
          },
        },
      ];

      for (let i = 0; i < poisonedCases.length; i += 1) {
        const poisonedPath = path.join(scratch, `poisoned-${String(i)}.json`);
        writeFileSync(poisonedPath, JSON.stringify(poisonedCases[i], null, 2), 'utf8');
        expect(() => helpers.checkHandshakeNoTmpPaths(poisonedPath)).toThrow(/Temporary \/tmp\//);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
