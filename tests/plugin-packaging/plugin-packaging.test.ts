import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import {
  buildApp,
  buildLockedPackageExport,
  buildPackageExport,
  resolvePluginExportDependencies,
} from '../../src/build/index.js';
import {
  ContractError,
  DEFAULT_HOST_SHARED_EXTERNALS,
  createPackageDependencyLock,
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
  verifyPackageDependencyLockIntegrity,
} from '../../src/contracts/index.js';
import type {
  PackageDependencyLock,
  PublishedExportInput,
} from '../../src/contracts/index.js';
import {
  initHello,
  publishExport,
  readPublishedExport,
  revokePublishedExport,
  verifyPublishedExportLock,
} from '../../src/control/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const RFS_NODE_MODULES = path.join(REPO_ROOT, 'examples', 'react-first-screen', 'node_modules');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function makePublishedStub(args: {
  packageId: string;
  version: string;
  exportName: string;
  exportKind?: PublishedExportInput['exportKind'];
  source: string;
  dependencies?: PublishedExportInput['dependencies'];
}): PublishedExportInput {
  const bytes = Buffer.from(args.source, 'utf8');
  return {
    sourceKind: 'local',
    packageId: args.packageId,
    version: args.version,
    exportName: args.exportName,
    exportKind: args.exportKind ?? 'library',
    interfaceVersion: null,
    artifactDigest: digestOf(bytes),
    mediaType: 'text/javascript',
    byteSize: bytes.byteLength,
    dependencies: args.dependencies ?? [],
    bytes,
  };
}

test.describe('plugin-packaging: scoped package IDs, shared externals, lock digest, and fail-closed deps', () => {
  test('1. Scoped package ID validation, canonical catalog/dep mapping, and end-to-end scoped build + catalog flow', async () => {
    const validIds = [
      '@aiapp-run/store-plugin',
      '@deepseek-ai/dsh-client-ui-shortcuts',
      '@0x-org/plugin-1',
      'hello-plugin',
      'a',
      '@org/a',
    ];
    for (const id of validIds) {
      expect(isManifestPackageId(id)).toBe(true);
      expect(parseManifestPackageId(id)).toBe(id);
    }

    const scopedIdentity = parsePackageIdentity('@aiapp-run/store-plugin');
    expect(scopedIdentity).toEqual({
      kind: 'scoped',
      id: '@aiapp-run/store-plugin',
      scope: '@aiapp-run',
      name: 'store-plugin',
      catalogPackageKey: '@aiapp-run/store-plugin',
    });

    const unscopedIdentity = parsePackageIdentity('hello-plugin');
    expect(unscopedIdentity).toEqual({
      kind: 'unscoped',
      id: 'hello-plugin',
      scope: null,
      name: 'hello-plugin',
      catalogPackageKey: 'hello-plugin',
    });

    const invalidIds = [
      '',
      '@/store-plugin',
      '@-bad/store-plugin',
      '@domon-ai/StorePlugin',
      '@domon-ai/1bad',
      '@domon-ai/a/b',
      '@domon-ai/..',
      '../escape',
      'UpperCase',
      'has_underscore',
      `@org/${'a'.repeat(215)}`,
    ];
    for (const bad of invalidIds) {
      expect(isManifestPackageId(bad)).toBe(false);
      expect(() => parseManifestPackageId(bad)).toThrow(ContractError);
    }

    const scopedKey = formatCatalogExportKey({
      packageId: '@aiapp-run/store-plugin',
      version: '1.2.3-rc.1',
      exportName: 'view',
    });
    expect(scopedKey).toBe('@aiapp-run/store-plugin@1.2.3-rc.1#view');
    expect(parseCatalogExportKey(scopedKey)).toEqual({
      packageId: '@aiapp-run/store-plugin',
      version: '1.2.3-rc.1',
      exportName: 'view',
    });

    const unscopedKey = formatCatalogExportKey({
      packageId: 'hello-plugin',
      version: '1.0.0',
      exportName: 'client',
    });
    expect(parseCatalogExportKey(unscopedKey)).toEqual({
      packageId: 'hello-plugin',
      version: '1.0.0',
      exportName: 'client',
    });
    expect(() => parseCatalogExportKey('@aiapp-run/store-plugin#view')).toThrow(ContractError);
    expect(() => parseCatalogExportKey('@aiapp-run/store-plugin@1.0.0')).toThrow(ContractError);
    expect(() => parseCatalogExportKey('@aiapp-run/store-plugin@1.0.0#a#b')).toThrow(ContractError);

    const scopedDepSpec = formatDepImportSpecifier({
      packageId: '@deepseek-ai/dsh-client-ui-shortcuts',
      exportName: 'shortcuts/panel',
    });
    expect(scopedDepSpec).toBe('aiapp:dep/@deepseek-ai/dsh-client-ui-shortcuts/shortcuts/panel');
    expect(parseDepImportSpecifier(scopedDepSpec)).toEqual({
      packageId: '@deepseek-ai/dsh-client-ui-shortcuts',
      exportName: 'shortcuts/panel',
    });
    expect(parseDepImportSpecifier('aiapp:dep/hello-plugin/helper')).toEqual({
      packageId: 'hello-plugin',
      exportName: 'helper',
    });
    expect(() => parseDepImportSpecifier('aiapp:dep/@aiapp-run/store-plugin')).toThrow(ContractError);
    expect(() => parseDepImportSpecifier('aiapp:dep/@aiapp-run/store-plugin/')).toThrow(ContractError);
    expect(() => parseDepImportSpecifier('aiapp:dep/BAD/export')).toThrow(ContractError);

    const parsedManifest = parsePluginManifest({
      schemaVersion: 1,
      id: '@aiapp-run/store-plugin',
      version: '1.0.0',
      sharedExternals: ['react', 'react-dom'],
      exports: {
        shell: { kind: 'shell', entry: './shell.html' },
        view: {
          kind: 'view',
          entry: './view.ts',
          sharedExternals: ['@deepseek-ai/dsh-client-*'],
          dependencies: [
            {
              packageId: '@deepseek-ai/dsh-client-ui-shortcuts',
              version: '0.2.2-rc.4',
              exportName: 'helper',
            },
          ],
        },
      },
    });
    expect(parsedManifest.id).toBe('@aiapp-run/store-plugin');
    expect(parsedManifest.sharedExternals).toEqual(['react', 'react-dom']);

    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: '@aiapp-run/store-plugin',
        version: '1.0.0',
        exports: {
          shell: {
            kind: 'shell',
            entry: './shell.html',
            sharedExternals: ['react'],
          },
        },
      }),
    ).toThrow(/static HTML export kind/i);

    expect(() =>
      parseAppDeclaration({
        schemaVersion: 1,
        id: '@aiapp-run/store-app',
        name: 'Store App',
        environment: 'local',
        domains: ['http://127.0.0.1:19601'],
        plugins: [{ id: '@aiapp-run/store-plugin', version: '1.0.0', exports: ['shell'] }],
      }),
    ).toThrow(/app\.json\.id/);

    const scratch = makeTempDir('aiapp-scoped-e2e-');
    try {
      const libDir = path.join(scratch, 'shortcuts-lib');
      writeJson(path.join(libDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@deepseek-ai/dsh-client-ui-shortcuts',
        version: '0.2.2-rc.4',
        exports: {
          helper: { kind: 'library', entry: './helper.ts' },
        },
      });
      writeText(
        path.join(libDir, 'helper.ts'),
        'export function formatShortcut(key: string): string { return `shortcut:${key}`; }\n',
      );

      const storeDir = path.join(scratch, 'store-plugin');
      writeJson(path.join(storeDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@aiapp-run/store-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          client: { kind: 'client', entry: './client.ts' },
          view: {
            kind: 'view',
            entry: './view.ts',
            dependencies: [
              {
                packageId: '@deepseek-ai/dsh-client-ui-shortcuts',
                version: '0.2.2-rc.4',
                exportName: 'helper',
              },
            ],
          },
        },
      });
      writeText(
        path.join(storeDir, 'shell.html'),
        '<!doctype html><html><head><title>Store</title></head><body><main id="root"></main></body></html>\n',
      );
      writeText(path.join(storeDir, 'client.ts'), 'export const booted = true;\n');
      writeText(
        path.join(storeDir, 'view.ts'),
        'import { formatShortcut } from "aiapp:dep/@deepseek-ai/dsh-client-ui-shortcuts/helper";\n' +
          'export function renderStore(): string { return formatShortcut("cmd+k"); }\n',
      );

      const workDir = path.join(scratch, 'work');
      const dbPath = path.join(scratch, 'catalog.sqlite');

      const libExport = await buildPackageExport({
        pluginDir: libDir,
        exportName: 'helper',
      });
      expect(libExport.packageId).toBe('@deepseek-ai/dsh-client-ui-shortcuts');

      const pubRes = publishExport({ dbPath, workDir, item: libExport });
      expect(pubRes.created).toBe(true);

      const readBack = readPublishedExport({
        dbPath,
        workDir,
        packageId: '@deepseek-ai/dsh-client-ui-shortcuts',
        version: '0.2.2-rc.4',
        exportName: 'helper',
        expectedDigest: libExport.artifactDigest,
      });
      expect(readBack.packageId).toBe('@deepseek-ai/dsh-client-ui-shortcuts');

      const appJsonPath = path.join(scratch, 'app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'store-app',
        name: 'Store App',
        environment: 'local',
        domains: ['http://127.0.0.1:19601'],
        plugins: [
          {
            id: '@aiapp-run/store-plugin',
            version: '1.0.0',
            exports: ['shell', 'client', 'view'],
          },
        ],
        views: {
          default: 'store-main',
          items: [
            {
              id: 'store-main',
              label: 'Store',
              plugin: '@aiapp-run/store-plugin',
              export: 'view',
            },
          ],
        },
      });

      const appResult = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { '@aiapp-run/store-plugin': storeDir },
        publishedExports: [readBack],
      });

      const parsedLock = parseCompositionLock(appResult.lock);
      expect(parsedLock.plugins[0]?.id).toBe('@aiapp-run/store-plugin');
      expect(parsedLock.views?.items[0]?.pluginId).toBe('@aiapp-run/store-plugin');
      expect(
        parsedLock.exportDeps?.some(
          (d) =>
            d.packageId === '@deepseek-ai/dsh-client-ui-shortcuts' &&
            d.exportName === 'helper' &&
            d.direct === false,
        ),
      ).toBe(true);

      const reg = initHello({
        dbPath,
        workDir,
        allowedOrigins: ['http://127.0.0.1:19601'],
      });
      expect(reg.releaseId).toBe(appResult.releaseId);
      expect(reg.releaseCreated).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('2. Shared external dependency deduplication prevents bundling host React/Cordis/DSH packages and enforces host contracts', async () => {
    const reactDir = path.join(RFS_NODE_MODULES, 'react');
    const reactDomDir = path.join(RFS_NODE_MODULES, 'react-dom');
    expect(existsSync(path.join(reactDir, 'package.json'))).toBe(true);
    expect(existsSync(path.join(reactDomDir, 'package.json'))).toBe(true);

    const deduped = dedupeSharedExternalEntries([
      'react-dom',
      'react',
      { specifier: 'react', provider: 'host', version: '19.3.1' },
      'react-dom',
      '@deepseek-ai/dsh-client-*',
    ]);
    expect(deduped).toEqual([
      { specifier: '@deepseek-ai/dsh-client-*', provider: 'host' },
      { specifier: 'react', provider: 'host', version: '19.3.1' },
      { specifier: 'react-dom', provider: 'host' },
    ]);

    expect(() =>
      dedupeSharedExternalEntries([
        { specifier: 'react', provider: 'host', version: '19.3.1' },
        { specifier: 'react', provider: 'host', version: '18.2.0' },
      ]),
    ).toThrow(/conflicting version pins/i);

    expect(() =>
      dedupeSharedExternalEntries([
        { specifier: 'react', provider: 'host', target: 'aiapp:shared/react' },
        { specifier: 'react', provider: 'host', target: 'aiapp:other/react' },
      ]),
    ).toThrow(/conflicting target mappings/i);

    const scratch = makeTempDir('aiapp-shared-externals-');
    try {
      const pluginDir = path.join(scratch, 'store-ui-plugin');
      mkdirSync(path.join(pluginDir, 'node_modules', '@deepseek-ai'), { recursive: true });
      symlinkSync(reactDir, path.join(pluginDir, 'node_modules', 'react'));
      symlinkSync(reactDomDir, path.join(pluginDir, 'node_modules', 'react-dom'));

      writeJson(path.join(pluginDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'), {
        name: '@deepseek-ai/cordis',
        version: '0.2.2-rc.4',
        type: 'module',
        main: './index.js',
      });
      writeText(
        path.join(pluginDir, 'node_modules', '@deepseek-ai', 'cordis', 'index.js'),
        'export const CORDIS_SENTINEL = "INLINED_CORDIS_BODY_SHOULD_NOT_APPEAR";\n',
      );
      writeJson(
        path.join(pluginDir, 'node_modules', '@deepseek-ai', 'dsh-client-ui-shortcuts', 'package.json'),
        {
          name: '@deepseek-ai/dsh-client-ui-shortcuts',
          version: '0.2.2-rc.4',
          type: 'module',
          main: './index.js',
        },
      );
      writeText(
        path.join(pluginDir, 'node_modules', '@deepseek-ai', 'dsh-client-ui-shortcuts', 'index.js'),
        'export const SHORTCUTS_SENTINEL = "INLINED_SHORTCUTS_BODY_SHOULD_NOT_APPEAR";\n',
      );

      writeJson(path.join(pluginDir, 'tsconfig.json'), {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
        },
      });
      writeJson(path.join(pluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@aiapp-run/store-plugin',
        version: '1.0.0',
        exports: {
          view: { kind: 'view', entry: './view.tsx' },
        },
      });
      writeText(
        path.join(pluginDir, 'view.tsx'),
        'import { useState } from "react";\n' +
          'import { createRoot } from "react-dom/client";\n' +
          'import { CORDIS_SENTINEL } from "@deepseek-ai/cordis";\n' +
          'import { SHORTCUTS_SENTINEL } from "@deepseek-ai/dsh-client-ui-shortcuts";\n' +
          'export function StoreView() {\n' +
          '  const [count] = useState(1);\n' +
          '  return <section data-c={CORDIS_SENTINEL} data-s={SHORTCUTS_SENTINEL}>{count}</section>;\n' +
          '}\n' +
          'export function mount(el: HTMLElement) { createRoot(el).render(<StoreView />); }\n',
      );

      const bundledInlined = await buildPackageExport({
        pluginDir,
        exportName: 'view',
      });
      const inlinedCode = bundledInlined.bytes.toString('utf8');
      expect(bundledInlined.byteSize).toBeGreaterThan(20_000);
      expect(inlinedCode).toContain('INLINED_CORDIS_BODY_SHOULD_NOT_APPEAR');
      expect(inlinedCode).toContain('INLINED_SHORTCUTS_BODY_SHOULD_NOT_APPEAR');

      const hostVersions = {
        react: '19.3.1',
        'react-dom': '19.3.1',
        '@deepseek-ai/cordis': '0.2.2-rc.4',
        '@deepseek-ai/dsh-client-ui-shortcuts': '0.2.2-rc.4',
      };

      const externalized = await buildLockedPackageExport({
        pluginDir,
        exportName: 'view',
        sharedExternals: [
          ...DEFAULT_HOST_SHARED_EXTERNALS,
          { specifier: 'react', provider: 'host', version: '19.3.1' },
          'react-dom',
        ],
        hostProvidedExternals: hostVersions,
      });

      const extCode = externalized.exportItem.bytes.toString('utf8');
      expect(externalized.exportItem.byteSize).toBeLessThan(2_000);
      expect(extCode).not.toContain('INLINED_CORDIS_BODY_SHOULD_NOT_APPEAR');
      expect(extCode).not.toContain('INLINED_SHORTCUTS_BODY_SHOULD_NOT_APPEAR');
      expect(extCode).toContain('from "react"');
      expect(extCode).toContain('from "react/jsx-runtime"');
      expect(extCode).toContain('from "react-dom/client"');
      expect(extCode).toContain('from "@deepseek-ai/cordis"');
      expect(extCode).toContain('from "@deepseek-ai/dsh-client-ui-shortcuts"');
      expect(externalized.externalizedSpecifiers).toEqual([
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-client-ui-shortcuts',
        'react',
        'react-dom/client',
        'react/jsx-runtime',
      ]);
      expect(
        externalized.dependencyLock.sharedExternals.filter((e) => e.specifier === 'react'),
      ).toEqual([{ specifier: 'react', provider: 'host', version: '19.3.1' }]);

      const rewritten = await buildLockedPackageExport({
        pluginDir,
        exportName: 'view',
        sharedExternals: [
          { specifier: 'react', provider: 'host', target: 'aiapp:host/react' },
          'react-dom',
          '@deepseek-ai/cordis',
          '@deepseek-ai/dsh-client-*',
        ],
      });
      const rewrittenCode = rewritten.exportItem.bytes.toString('utf8');
      expect(rewrittenCode).toContain('from "aiapp:host/react"');
      expect(rewrittenCode).toContain('from "aiapp:host/react/jsx-runtime"');

      await expect(
        buildLockedPackageExport({
          pluginDir,
          exportName: 'view',
          sharedExternals: [{ specifier: 'react', provider: 'host', version: '19.3.1' }],
          hostProvidedExternals: { react: '18.3.1' },
        }),
      ).rejects.toThrow(ContractError);

      await expect(
        buildLockedPackageExport({
          pluginDir,
          exportName: 'view',
          sharedExternals: ['react', 'react-dom'],
          hostProvidedExternals: { react: '19.3.1' },
        }),
      ).rejects.toThrow(/host does not provide required shared external "react-dom"/i);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('3. Version/SHA-256 locking, deterministic lockDigest, tamper rejection, and catalog verification', async () => {
    const scratch = makeTempDir('aiapp-lock-digest-');
    try {
      const utilDir = path.join(scratch, 'core-util');
      writeJson(path.join(utilDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@domon-ai/core-util',
        version: '1.0.0',
        exports: {
          util: { kind: 'library', entry: './util.ts' },
        },
      });
      writeText(path.join(utilDir, 'util.ts'), 'export const CORE_TAG = "v1-core";\n');

      const utilBuilt = await buildLockedPackageExport({
        pluginDir: utilDir,
        exportName: 'util',
      });

      const widgetDir = path.join(scratch, 'store-widgets');
      writeJson(path.join(widgetDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@aiapp-run/store-widgets',
        version: '1.2.0',
        exports: {
          card: {
            kind: 'library',
            entry: './card.ts',
            dependencies: [
              {
                packageId: '@domon-ai/core-util',
                version: '1.0.0',
                exportName: 'util',
                artifactDigest: utilBuilt.exportItem.artifactDigest,
              },
            ],
          },
        },
      });
      writeText(
        path.join(widgetDir, 'card.ts'),
        'import { CORE_TAG } from "aiapp:dep/@domon-ai/core-util/util";\n' +
          'export function cardTitle(): string { return `card:${CORE_TAG}`; }\n',
      );

      const widgetBuilt = await buildLockedPackageExport({
        pluginDir: widgetDir,
        exportName: 'card',
        publishedDeps: [utilBuilt.exportItem],
      });

      const appPluginDir = path.join(scratch, 'store-plugin');
      writeJson(path.join(appPluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@aiapp-run/store-plugin',
        version: '2.0.0',
        sharedExternals: ['react'],
        exports: {
          view: {
            kind: 'view',
            entry: './view.ts',
            dependencies: [
              {
                packageId: '@aiapp-run/store-widgets',
                version: '1.2.0',
                exportName: 'card',
                artifactDigest: widgetBuilt.exportItem.artifactDigest,
              },
            ],
          },
        },
      });
      writeText(
        path.join(appPluginDir, 'view.ts'),
        'import { cardTitle } from "aiapp:dep/@aiapp-run/store-widgets/card";\n' +
          'export const heading = cardTitle();\n',
      );

      const run1 = await buildLockedPackageExport({
        pluginDir: appPluginDir,
        exportName: 'view',
        publishedDeps: [utilBuilt.exportItem, widgetBuilt.exportItem],
      });
      const run2 = await buildLockedPackageExport({
        pluginDir: appPluginDir,
        exportName: 'view',
        publishedDeps: [widgetBuilt.exportItem, utilBuilt.exportItem],
      });

      expect(run1.dependencyLock.lockDigest).toBe(run2.dependencyLock.lockDigest);
      expect(run1.dependencyLock.dependencies).toEqual([
        {
          packageId: '@aiapp-run/store-widgets',
          version: '1.2.0',
          exportName: 'card',
          exportKind: 'library',
          artifactDigest: widgetBuilt.exportItem.artifactDigest,
          byteSize: widgetBuilt.exportItem.byteSize,
          direct: true,
        },
        {
          packageId: '@domon-ai/core-util',
          version: '1.0.0',
          exportName: 'util',
          exportKind: 'library',
          artifactDigest: utilBuilt.exportItem.artifactDigest,
          byteSize: utilBuilt.exportItem.byteSize,
          direct: false,
        },
      ]);

      const { lockDigest: actualLockDigest, ...lockBody } = run1.dependencyLock;
      expect(actualLockDigest).toBe(digestOfJson(lockBody));

      const reorderedLock = createPackageDependencyLock({
        ...lockBody,
        dependencies: [...lockBody.dependencies].reverse(),
      });
      expect(reorderedLock.lockDigest).toBe(actualLockDigest);
      expect(parsePackageDependencyLock(JSON.parse(JSON.stringify(run1.dependencyLock)))).toEqual(
        run1.dependencyLock,
      );

      const tamperedLockDigest: PackageDependencyLock = {
        ...run1.dependencyLock,
        lockDigest: `sha256:${'0'.repeat(64)}`,
      };
      expect(() => parsePackageDependencyLock(tamperedLockDigest)).toThrow(/lockDigest: digest mismatch/i);

      const tamperedRootBytes = Buffer.from(run1.exportItem.bytes);
      tamperedRootBytes[0] = (tamperedRootBytes[0] ?? 0) ^ 0xff;
      expect(() =>
        verifyPackageDependencyLockIntegrity({
          lock: run1.dependencyLock,
          rootBytes: tamperedRootBytes,
          dependencyArtifacts: [utilBuilt.exportItem, widgetBuilt.exportItem],
        }),
      ).toThrow(/SHA-256 mismatch/i);

      const tamperedDepBytes = Buffer.from(utilBuilt.exportItem.bytes);
      tamperedDepBytes[0] = (tamperedDepBytes[0] ?? 0) ^ 0xff;
      expect(() =>
        verifyPackageDependencyLockIntegrity({
          lock: run1.dependencyLock,
          rootBytes: run1.exportItem.bytes,
          dependencyArtifacts: [
            { ...utilBuilt.exportItem, bytes: tamperedDepBytes },
            widgetBuilt.exportItem,
          ],
        }),
      ).toThrow(/SHA-256 mismatch/i);

      expect(() =>
        verifyPackageDependencyLockIntegrity({
          lock: run1.dependencyLock,
          rootBytes: run1.exportItem.bytes,
          dependencyArtifacts: [widgetBuilt.exportItem],
        }),
      ).toThrow(/missing bytes for locked dependency/i);

      const wrongDigestWidgetDir = path.join(scratch, 'wrong-pin-widget');
      writeJson(path.join(wrongDigestWidgetDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@domon-ai/wrong-pin',
        version: '1.0.0',
        exports: {
          card: {
            kind: 'library',
            entry: './card.ts',
            dependencies: [
              {
                packageId: '@domon-ai/core-util',
                version: '1.0.0',
                exportName: 'util',
                artifactDigest: `sha256:${'f'.repeat(64)}`,
              },
            ],
          },
        },
      });
      writeText(path.join(wrongDigestWidgetDir, 'card.ts'), 'export const x = 1;\n');
      await expect(
        buildLockedPackageExport({
          pluginDir: wrongDigestWidgetDir,
          exportName: 'card',
          publishedDeps: [utilBuilt.exportItem],
        }),
      ).rejects.toThrow(/artifactDigest mismatch/i);

      const dbPath = path.join(scratch, 'catalog.sqlite');
      const workDir = path.join(scratch, 'catalog-work');
      publishExport({ dbPath, workDir, item: utilBuilt.exportItem });
      publishExport({ dbPath, workDir, item: widgetBuilt.exportItem });
      publishExport({ dbPath, workDir, item: run1.exportItem });

      const catalogVerified = verifyPublishedExportLock({
        dbPath,
        workDir,
        lock: run1.dependencyLock,
      });
      expect(catalogVerified).toEqual({
        lockDigest: run1.dependencyLock.lockDigest,
        rootDigest: run1.exportItem.artifactDigest,
        verifiedDependencyCount: 2,
      });

      const utilArtifactPath = path.join(
        workDir,
        'artifacts',
        utilBuilt.exportItem.artifactDigest.slice('sha256:'.length),
      );
      const originalArtifact = readFileSync(utilArtifactPath);
      const corruptedArtifact = Buffer.from(originalArtifact);
      corruptedArtifact[0] = (corruptedArtifact[0] ?? 0) ^ 0xff;
      writeFileSync(utilArtifactPath, corruptedArtifact);
      expect(() =>
        verifyPublishedExportLock({
          dbPath,
          workDir,
          lock: run1.dependencyLock,
        }),
      ).toThrow(/artifact digest mismatch/i);

      writeFileSync(utilArtifactPath, originalArtifact);
      revokePublishedExport({
        dbPath,
        packageId: '@domon-ai/core-util',
        version: '1.0.0',
        exportName: 'util',
      });
      expect(() =>
        verifyPublishedExportLock({
          dbPath,
          workDir,
          lock: run1.dependencyLock,
        }),
      ).toThrow(/is revoked/i);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('4. Fail-closed on missing direct/transitive deps, undeclared deps, missing bare imports, cycles, and version conflicts', async () => {
    const scratch = makeTempDir('aiapp-fail-closed-');
    try {
      const missingDirectDir = path.join(scratch, 'missing-direct');
      writeJson(path.join(missingDirectDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@domon-ai/missing-direct',
        version: '1.0.0',
        exports: {
          view: {
            kind: 'view',
            entry: './view.ts',
            dependencies: [
              { packageId: '@domon-ai/absent-pkg', version: '1.0.0', exportName: 'util' },
            ],
          },
        },
      });
      writeText(path.join(missingDirectDir, 'view.ts'), 'export const x = 1;\n');
      await expect(
        buildPackageExport({ pluginDir: missingDirectDir, exportName: 'view', publishedDeps: [] }),
      ).rejects.toThrow(/missing direct published dependency "@domon-ai\/absent-pkg@1\.0\.0#util"/i);

      const depB = makePublishedStub({
        packageId: '@domon-ai/mid-lib',
        version: '1.0.0',
        exportName: 'mid',
        source: 'export const mid = 1;\n',
        dependencies: [{ packageId: '@domon-ai/leaf-lib', version: '1.0.0', exportName: 'leaf' }],
      });
      const missingTransitiveDir = path.join(scratch, 'missing-transitive');
      writeJson(path.join(missingTransitiveDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@domon-ai/top-plugin',
        version: '1.0.0',
        exports: {
          view: {
            kind: 'view',
            entry: './view.ts',
            dependencies: [{ packageId: '@domon-ai/mid-lib', version: '1.0.0', exportName: 'mid' }],
          },
        },
      });
      writeText(
        path.join(missingTransitiveDir, 'view.ts'),
        'import { mid } from "aiapp:dep/@domon-ai/mid-lib/mid"; export const v = mid;\n',
      );
      await expect(
        buildPackageExport({
          pluginDir: missingTransitiveDir,
          exportName: 'view',
          publishedDeps: [depB],
        }),
      ).rejects.toThrow(/missing transitive.*@domon-ai\/leaf-lib@1\.0\.0#leaf/i);

      const undeclaredDir = path.join(scratch, 'undeclared-dep');
      writeJson(path.join(undeclaredDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@domon-ai/undeclared-dep',
        version: '1.0.0',
        exports: {
          view: { kind: 'view', entry: './view.ts' },
        },
      });
      writeText(
        path.join(undeclaredDir, 'view.ts'),
        'import { mid } from "aiapp:dep/@domon-ai/mid-lib/mid"; export const v = mid;\n',
      );
      await expect(
        buildPackageExport({
          pluginDir: undeclaredDir,
          exportName: 'view',
          publishedDeps: [depB],
        }),
      ).rejects.toThrow(/undeclared dependency/i);

      const missingBareDir = path.join(scratch, 'missing-bare');
      writeJson(path.join(missingBareDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@domon-ai/missing-bare',
        version: '1.0.0',
        exports: {
          view: { kind: 'view', entry: './view.ts' },
        },
      });
      writeText(
        path.join(missingBareDir, 'view.ts'),
        'import { missingFn } from "definitely-missing-pkg-xyz"; export const out = missingFn();\n',
      );
      await expect(
        buildPackageExport({
          pluginDir: missingBareDir,
          exportName: 'view',
          sharedExternals: ['react'],
        }),
      ).rejects.toThrow(/bundling failed/i);

      const cycA = makePublishedStub({
        packageId: '@domon-ai/cyc-a',
        version: '1.0.0',
        exportName: 'a',
        source: 'export const a = 1;\n',
        dependencies: [{ packageId: '@domon-ai/cyc-b', version: '1.0.0', exportName: 'b' }],
      });
      const cycB = makePublishedStub({
        packageId: '@domon-ai/cyc-b',
        version: '1.0.0',
        exportName: 'b',
        source: 'export const b = 2;\n',
        dependencies: [{ packageId: '@domon-ai/cyc-a', version: '1.0.0', exportName: 'a' }],
      });
      const cycMap = new Map<string, PublishedExportInput>([
        ['@domon-ai/cyc-a@1.0.0#a', cycA],
        ['@domon-ai/cyc-b@1.0.0#b', cycB],
      ]);
      expect(() =>
        resolvePluginExportDependencies({
          rootPackageId: '@domon-ai/root',
          rootVersion: '1.0.0',
          rootExportName: 'view',
          declaredDependencies: [{ packageId: '@domon-ai/cyc-a', version: '1.0.0', exportName: 'a' }],
          publishedMap: cycMap,
        }),
      ).toThrow(/circular dependency detected/i);

      const sharedV1 = makePublishedStub({
        packageId: '@domon-ai/shared',
        version: '1.0.0',
        exportName: 'util',
        source: 'export const v = 1;\n',
      });
      const sharedV2 = makePublishedStub({
        packageId: '@domon-ai/shared',
        version: '2.0.0',
        exportName: 'util',
        source: 'export const v = 2;\n',
      });
      const branchLeft = makePublishedStub({
        packageId: '@domon-ai/left',
        version: '1.0.0',
        exportName: 'lib',
        source: 'export const l = 1;\n',
        dependencies: [{ packageId: '@domon-ai/shared', version: '1.0.0', exportName: 'util' }],
      });
      const branchRight = makePublishedStub({
        packageId: '@domon-ai/right',
        version: '1.0.0',
        exportName: 'lib',
        source: 'export const r = 2;\n',
        dependencies: [{ packageId: '@domon-ai/shared', version: '2.0.0', exportName: 'util' }],
      });
      const conflictMap = new Map<string, PublishedExportInput>([
        ['@domon-ai/shared@1.0.0#util', sharedV1],
        ['@domon-ai/shared@2.0.0#util', sharedV2],
        ['@domon-ai/left@1.0.0#lib', branchLeft],
        ['@domon-ai/right@1.0.0#lib', branchRight],
      ]);
      expect(() =>
        resolvePluginExportDependencies({
          rootPackageId: '@domon-ai/root',
          rootVersion: '1.0.0',
          rootExportName: 'view',
          declaredDependencies: [
            { packageId: '@domon-ai/left', version: '1.0.0', exportName: 'lib' },
            { packageId: '@domon-ai/right', version: '1.0.0', exportName: 'lib' },
          ],
          publishedMap: conflictMap,
        }),
      ).toThrow(/version conflict/i);

      const shellPub = makePublishedStub({
        packageId: '@domon-ai/shell-pkg',
        version: '1.0.0',
        exportName: 'shell',
        exportKind: 'shell',
        source: '<!doctype html><html><body></body></html>',
      });
      expect(() =>
        resolvePluginExportDependencies({
          rootPackageId: '@domon-ai/root',
          rootVersion: '1.0.0',
          rootExportName: 'view',
          declaredDependencies: [{ packageId: '@domon-ai/shell-pkg', version: '1.0.0', exportName: 'shell' }],
          publishedMap: new Map([['@domon-ai/shell-pkg@1.0.0#shell', shellPub]]),
        }),
      ).toThrow(/cannot import shell export/i);

      expect(() =>
        publishExport({
          dbPath: path.join(scratch, 'bad-id.sqlite'),
          workDir: path.join(scratch, 'bad-work'),
          item: makePublishedStub({
            packageId: '../bad-pkg',
            version: '1.0.0',
            exportName: 'lib',
            source: 'export {};\n',
          }),
        }),
      ).toThrow(ContractError);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('5. buildApp applies sharedExternals deduplication across manifest/options and writes no lock.json on fail-closed dependency error', async () => {
    const reactDir = path.join(RFS_NODE_MODULES, 'react');
    const reactDomDir = path.join(RFS_NODE_MODULES, 'react-dom');
    expect(existsSync(path.join(reactDir, 'package.json'))).toBe(true);
    expect(existsSync(path.join(reactDomDir, 'package.json'))).toBe(true);

    const scratch = makeTempDir('aiapp-buildapp-packaging-');
    try {
      const pluginDir = path.join(scratch, 'store-plugin');
      mkdirSync(path.join(pluginDir, 'node_modules'), { recursive: true });
      symlinkSync(reactDir, path.join(pluginDir, 'node_modules', 'react'));
      symlinkSync(reactDomDir, path.join(pluginDir, 'node_modules', 'react-dom'));

      writeJson(path.join(pluginDir, 'tsconfig.json'), {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
        },
      });
      writeJson(path.join(pluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: '@aiapp-run/store-plugin',
        version: '1.0.0',
        sharedExternals: ['react'],
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          client: { kind: 'client', entry: './client.ts' },
          view: {
            kind: 'view',
            entry: './view.tsx',
            sharedExternals: ['react-dom'],
          },
        },
      });
      writeText(
        path.join(pluginDir, 'shell.html'),
        '<!doctype html><html><head><title>Store</title></head><body><main id="root"></main></body></html>\n',
      );
      writeText(path.join(pluginDir, 'client.ts'), 'export const ready = true;\n');
      writeText(
        path.join(pluginDir, 'view.tsx'),
        'import { useMemo } from "react";\n' +
          'import { createRoot } from "react-dom/client";\n' +
          'export function View() { const v = useMemo(() => "ok", []); return <p>{v}</p>; }\n' +
          'export function mount(el: HTMLElement) { createRoot(el).render(<View />); }\n',
      );

      const appJsonPath = path.join(scratch, 'app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'store-host-app',
        name: 'Store Host App',
        environment: 'local',
        domains: ['http://127.0.0.1:19602'],
        plugins: [
          {
            id: '@aiapp-run/store-plugin',
            version: '1.0.0',
            exports: ['shell', 'client', 'view'],
          },
        ],
        views: {
          default: 'main',
          items: [
            {
              id: 'main',
              label: 'Main',
              plugin: '@aiapp-run/store-plugin',
              export: 'view',
            },
          ],
        },
      });

      const workDir = path.join(scratch, 'work-ok');
      const built = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { '@aiapp-run/store-plugin': pluginDir },
        sharedExternals: [{ specifier: 'react', provider: 'host', version: '19.3.1' }],
        hostProvidedExternals: { react: '19.3.1', 'react-dom': '19.3.1' },
      });

      const viewArtifact = built.lock.artifacts.find((a) => a.role === 'view-module:main');
      expect(viewArtifact).toBeDefined();
      expect(viewArtifact!.byteSize).toBeLessThan(2_000);
      const viewBytes = readFileSync(
        path.join(workDir, 'artifacts', viewArtifact!.digest.slice('sha256:'.length)),
        'utf8',
      );
      expect(viewBytes).toContain('from "react"');
      expect(viewBytes).toContain('from "react/jsx-runtime"');
      expect(viewBytes).toContain('from "react-dom/client"');

      const failWorkDir = path.join(scratch, 'work-fail');
      await expect(
        buildApp({
          appJsonPath,
          workDir: failWorkDir,
          pluginDirs: { '@aiapp-run/store-plugin': pluginDir },
          hostProvidedExternals: { react: '19.3.1' },
        }),
      ).rejects.toThrow(/host does not provide required shared external "react-dom"/i);
      expect(existsSync(path.join(failWorkDir, 'lock.json'))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
