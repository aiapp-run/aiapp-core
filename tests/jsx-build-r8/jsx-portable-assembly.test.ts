/**
 * Build-level verification for portable JSX assembly in `src/build/bundle.ts`.
 *
 * Covers:
 * 1. Positive vs negative contrast on a locked React 19 TSX plugin importing a
 *    raw `.tsx` package from `node_modules/` (without `globalThis.React`).
 * 2. Preservation of legacy JS, undeclared default JSX (no forced global
 *    automatic), explicit classic `jsx: "react"`, custom `jsxFactory`, and
 *    per-file `@jsxRuntime classic` pragmas.
 * 3. Upper host / workspace `tsconfig.json` isolation (never leaks host config).
 * 4. Direct plugin `tsconfig.json`, JSONC + `extends`, and cross-directory
 *    byte-identical determinism.
 * 5. Zero-drift release/artifact identity on `examples/hello` and
 *    `examples/react-first-screen`, including an escape layout whose
 *    node_modules resolves from outside the build root.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';
import { build as esbuildBuild } from 'esbuild';

import { bundleView } from '../../src/build/bundle.js';
import { buildApp } from '../../src/build/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const RFS_DIR = path.join(REPO_ROOT, 'examples', 'react-first-screen');
const RFS_NODE_MODULES = path.join(RFS_DIR, 'node_modules');

function sha256Prefixed(bytes: Uint8Array | Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function assertLockedReactAvailable(): void {
  const reactDir = path.join(RFS_NODE_MODULES, 'react');
  const reactDomDir = path.join(RFS_NODE_MODULES, 'react-dom');
  if (!existsSync(reactDir) || !existsSync(reactDomDir)) {
    throw new Error(
      `Locked React example dependencies are missing at ${RFS_NODE_MODULES}. ` +
        `Run: pnpm --dir examples/react-first-screen install --frozen-lockfile --ignore-workspace`,
    );
  }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runBundledModuleInCleanNode(
  moduleBytes: Uint8Array | Buffer,
  tempDir: string,
  fileName: string,
  evalBody: string,
): { ok: true; stdout: string } | { ok: false; errorName: string; errorMessage: string } {
  const mjsPath = path.join(tempDir, fileName);
  writeFileSync(mjsPath, moduleBytes);
  const script = [
    `const mod = await import(${JSON.stringify(pathToFileURL(mjsPath).href)});`,
    `try {`,
    `  ${evalBody}`,
    `  process.exit(0);`,
    `} catch (err) {`,
    `  const e = err instanceof Error ? err : new Error(String(err));`,
    `  console.log(JSON.stringify({ __z14Error: true, name: e.name, message: e.message }));`,
    `  process.exit(0);`,
    `}`,
  ].join('\n');
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (parsed['__z14Error'] === true) {
    return {
      ok: false,
      errorName: String(parsed['name']),
      errorMessage: String(parsed['message']),
    };
  }
  return { ok: true, stdout: raw };
}

function writeMinimalReactAppFixture(root: string, opts?: { copyReactOnly?: boolean }): void {
  mkdirSync(path.join(root, 'plugin'), { recursive: true });
  mkdirSync(path.join(root, 'node_modules', '@example', 'tsx-renderer', 'src'), {
    recursive: true,
  });

  if (opts?.copyReactOnly) {
    cpSync(path.join(RFS_NODE_MODULES, 'react'), path.join(root, 'node_modules', 'react'), {
      recursive: true,
      dereference: true,
    });
  } else {
    symlinkSync(path.join(RFS_NODE_MODULES, 'react'), path.join(root, 'node_modules', 'react'));
    symlinkSync(
      path.join(RFS_NODE_MODULES, 'react-dom'),
      path.join(root, 'node_modules', 'react-dom'),
    );
  }

  writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'z14-minimal-react-tsx-repro',
        version: '1.0.0',
        private: true,
        type: 'module',
      },
      null,
      2,
    )}\n`,
  );

  writeFileSync(
    path.join(root, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
          strict: true,
        },
      },
      null,
      2,
    )}\n`,
  );

  // Installed node_modules package shipping verbatim automatic-JSX .tsx
  // (with its own tsconfig.json, which esbuild still ignores unless tsconfig
  // is explicitly provided).
  writeFileSync(
    path.join(root, 'node_modules', '@example', 'tsx-renderer', 'package.json'),
    `${JSON.stringify(
      {
        name: '@example/tsx-renderer',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './src/index.tsx' },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    path.join(root, 'node_modules', '@example', 'tsx-renderer', 'tsconfig.json'),
    `${JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(root, 'node_modules', '@example', 'tsx-renderer', 'src', 'index.tsx'),
    [
      `import { createContext, useContext, type ReactNode } from 'react';`,
      `const LabelCtx = createContext('default');`,
      `function InnerLabel() {`,
      `  const label = useContext(LabelCtx);`,
      `  return <span data-renderer-slot="true">{label}</span>;`,
      `}`,
      `export function SlotShell(props: { label: string; children?: ReactNode }) {`,
      `  return (`,
      `    <LabelCtx.Provider value={props.label}>`,
      `      <div data-official-renderer="true"><InnerLabel />{props.children}</div>`,
      `    </LabelCtx.Provider>`,
      `  );`,
      `}`,
      ``,
    ].join('\n'),
  );

  writeFileSync(
    path.join(root, 'plugin', 'plugin.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'z14-repro-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          client: { kind: 'client', entry: './client.ts' },
          mainView: { kind: 'view', entry: './view.tsx' },
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    path.join(root, 'plugin', 'shell.html'),
    '<!doctype html><html><head><title>Z14</title></head><body><div id="root"></div></body></html>\n',
  );
  writeFileSync(
    path.join(root, 'plugin', 'client.ts'),
    'export function boot() { return "ok"; }\n',
  );
  writeFileSync(
    path.join(root, 'plugin', 'view.tsx'),
    opts?.copyReactOnly
      ? [
          `import { SlotShell } from '@example/tsx-renderer';`,
          `export function createTree(label: string) {`,
          `  return <section data-view-mounted="true"><SlotShell label={label}><em>ready</em></SlotShell></section>;`,
          `}`,
          ``,
        ].join('\n')
      : [
          `import { renderToStaticMarkup } from 'react-dom/server';`,
          `import { SlotShell } from '@example/tsx-renderer';`,
          `export function renderMountedView(label: string): string {`,
          `  return renderToStaticMarkup(`,
          `    <section data-view-mounted="true"><SlotShell label={label}><em>ready</em></SlotShell></section>`,
          `  );`,
          `}`,
          ``,
        ].join('\n'),
  );

  writeFileSync(
    path.join(root, 'app.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'z14-repro-app',
        name: 'Z14 Repro App',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        plugins: [
          {
            id: 'z14-repro-plugin',
            version: '1.0.0',
            exports: ['shell', 'client', 'mainView'],
          },
        ],
        views: {
          default: 'main',
          items: [
            {
              id: 'main',
              label: 'Main',
              plugin: 'z14-repro-plugin',
              export: 'mainView',
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
}

test.describe('jsx-build-r8: portable JSX assembly', () => {
  test('1. positive vs negative contrast: locked React 19 TSX + node_modules TSX renders cleanly without globalThis.React', async () => {
    assertLockedReactAvailable();
    const tmp = makeTempDir('aiapp-z14-contrast-');
    try {
      const sampleRoot = path.join(tmp, 'sample');
      const workDir = path.join(tmp, 'work');
      const runDir = path.join(tmp, 'run');
      mkdirSync(runDir, { recursive: true });
      writeMinimalReactAppFixture(sampleRoot);

      // Positive: buildApp -> bundleView respects package tsconfig (jsx: react-jsx)
      // across both entry TSX and node_modules TSX dependencies.
      const built = await buildApp({
        appJsonPath: path.join(sampleRoot, 'app.json'),
        workDir,
        pluginDirs: { 'z14-repro-plugin': path.join(sampleRoot, 'plugin') },
      });

      const viewArtifact = built.lock.artifacts.find((a) => a.role === 'view-module:main');
      expect(viewArtifact).toBeDefined();
      const hex = viewArtifact!.digest.slice('sha256:'.length);
      const positiveBytes = readFileSync(path.join(workDir, 'artifacts', hex));
      const positiveText = positiveBytes.toString('utf8');

      expect(positiveText.match(/React\.createElement/g) ?? []).toHaveLength(0);
      expect(positiveText).toContain('react-jsx-runtime');

      const positiveRun = runBundledModuleInCleanNode(
        positiveBytes,
        runDir,
        'positive.mjs',
        `const hasGlobalReact = 'React' in globalThis;
         const html = mod.renderMountedView('hello-z14');
         console.log(JSON.stringify({ hasGlobalReact, html }));`,
      );
      expect(positiveRun.ok).toBe(true);
      if (positiveRun.ok) {
        const payload = JSON.parse(positiveRun.stdout) as {
          hasGlobalReact: boolean;
          html: string;
        };
        expect(payload.hasGlobalReact).toBe(false);
        expect(payload.html).toBe(
          '<section data-view-mounted="true"><div data-official-renderer="true"><span data-renderer-slot="true">hello-z14</span><em>ready</em></div></section>',
        );
      }

      // Negative contrast: exact pre-fix esbuild invocation (omitting tsconfig/tsconfigRaw)
      // ignores tsconfig.json inside node_modules/ even when both app and dep declare jsx:react-jsx.
      const preFixResult = await esbuildBuild({
        absWorkingDir: path.join(sampleRoot, 'plugin'),
        entryPoints: ['view.tsx'],
        outfile: 'bundle.js',
        bundle: true,
        write: false,
        sourcemap: false,
        minify: false,
        logLevel: 'silent',
        legalComments: 'none',
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
      });
      const negativeBytes = preFixResult.outputFiles![0]!.contents;
      const negativeText = Buffer.from(negativeBytes).toString('utf8');

      expect((negativeText.match(/React\.createElement/g) ?? []).length).toBeGreaterThan(0);
      expect(sha256Prefixed(negativeBytes)).not.toBe(viewArtifact!.digest);
      expect(negativeBytes.byteLength).not.toBe(positiveBytes.byteLength);

      const negativeRun = runBundledModuleInCleanNode(
        negativeBytes,
        runDir,
        'negative.mjs',
        `const html = mod.renderMountedView('hello-z14');
         console.log(JSON.stringify({ html }));`,
      );
      expect(negativeRun.ok).toBe(false);
      if (!negativeRun.ok) {
        expect(negativeRun.errorName).toBe('ReferenceError');
        expect(negativeRun.errorMessage).toContain('React is not defined');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('2. preserves undeclared default (no forced global automatic), explicit classic JSX, per-file classic pragma, and legacy JS', async () => {
    assertLockedReactAvailable();
    const tmp = makeTempDir('aiapp-z14-classic-');
    try {
      const runDir = path.join(tmp, 'run');
      mkdirSync(runDir, { recursive: true });

      // 2a. Plugin with NO tsconfig.json: automatic JSX is NOT forced globally.
      const noTscDir = path.join(tmp, 'no-tsc');
      mkdirSync(path.join(noTscDir, 'plugin'), { recursive: true });
      mkdirSync(path.join(noTscDir, 'node_modules'), { recursive: true });
      symlinkSync(
        path.join(RFS_NODE_MODULES, 'react'),
        path.join(noTscDir, 'node_modules', 'react'),
      );
      symlinkSync(
        path.join(RFS_NODE_MODULES, 'react-dom'),
        path.join(noTscDir, 'node_modules', 'react-dom'),
      );
      const noTscEntry = path.join(noTscDir, 'plugin', 'view.tsx');
      writeFileSync(
        noTscEntry,
        [
          `import { renderToStaticMarkup } from 'react-dom/server';`,
          `export function render() { return renderToStaticMarkup(<div>no-tsconfig</div>); }`,
          ``,
        ].join('\n'),
      );
      const noTscBytes = await bundleView(path.join(noTscDir, 'plugin'), {
        pluginId: 'no-tsc',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: noTscEntry,
      });
      const noTscText = Buffer.from(noTscBytes).toString('utf8');
      expect(noTscText).toContain('React.createElement');
      expect(noTscText).not.toContain('react-jsx-runtime');
      const noTscRun = runBundledModuleInCleanNode(
        noTscBytes,
        runDir,
        'no-tsc.mjs',
        `console.log(JSON.stringify({ html: mod.render() }));`,
      );
      expect(noTscRun.ok).toBe(false);
      if (!noTscRun.ok) {
        expect(noTscRun.errorName).toBe('ReferenceError');
        expect(noTscRun.errorMessage).toContain('React is not defined');
      }

      // 2b. Explicit classic tsconfig (jsx: "react") + explicit `import React from 'react'`.
      const classicDir = path.join(tmp, 'classic');
      mkdirSync(path.join(classicDir, 'plugin'), { recursive: true });
      mkdirSync(path.join(classicDir, 'node_modules'), { recursive: true });
      symlinkSync(
        path.join(RFS_NODE_MODULES, 'react'),
        path.join(classicDir, 'node_modules', 'react'),
      );
      symlinkSync(
        path.join(RFS_NODE_MODULES, 'react-dom'),
        path.join(classicDir, 'node_modules', 'react-dom'),
      );
      writeFileSync(
        path.join(classicDir, 'package.json'),
        JSON.stringify({ name: 'classic-app', private: true, type: 'module' }),
      );
      writeFileSync(
        path.join(classicDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react' } }),
      );
      const classicEntry = path.join(classicDir, 'plugin', 'view.tsx');
      writeFileSync(
        classicEntry,
        [
          `import React from 'react';`,
          `import { renderToStaticMarkup } from 'react-dom/server';`,
          `export function render() { return renderToStaticMarkup(<article>classic-ok</article>); }`,
          ``,
        ].join('\n'),
      );
      const classicBytes = await bundleView(path.join(classicDir, 'plugin'), {
        pluginId: 'classic',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: classicEntry,
      });
      const classicText = Buffer.from(classicBytes).toString('utf8');
      expect(classicText).toContain('createElement');
      expect(classicText).not.toContain('react-jsx-runtime');
      const classicRun = runBundledModuleInCleanNode(
        classicBytes,
        runDir,
        'classic.mjs',
        `console.log(JSON.stringify({ hasGlobalReact: 'React' in globalThis, html: mod.render() }));`,
      );
      expect(classicRun.ok).toBe(true);
      if (classicRun.ok) {
        expect(JSON.parse(classicRun.stdout)).toEqual({
          hasGlobalReact: false,
          html: '<article>classic-ok</article>',
        });
      }

      // 2c. Custom classic factory (jsx: "react", jsxFactory: "h").
      const factoryDir = path.join(tmp, 'factory');
      mkdirSync(factoryDir, { recursive: true });
      writeFileSync(
        path.join(factoryDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react', jsxFactory: 'h' } }),
      );
      const factoryEntry = path.join(factoryDir, 'view.tsx');
      writeFileSync(
        factoryEntry,
        [
          `function h(tag: string, props: Record<string, unknown> | null, child: string) {`,
          `  return { tag, props, child };`,
          `}`,
          `export function render() { return <b data-x="1">hi</b>; }`,
          ``,
        ].join('\n'),
      );
      const factoryBytes = await bundleView(factoryDir, {
        pluginId: 'factory',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: factoryEntry,
      });
      const factoryRun = runBundledModuleInCleanNode(
        factoryBytes,
        runDir,
        'factory.mjs',
        `console.log(JSON.stringify(mod.render()));`,
      );
      expect(factoryRun.ok).toBe(true);
      if (factoryRun.ok) {
        expect(JSON.parse(factoryRun.stdout)).toEqual({
          tag: 'b',
          props: { 'data-x': '1' },
          child: 'hi',
        });
      }

      // 2d. Per-file @jsxRuntime classic pragma inside a node_modules dep under jsx: react-jsx.
      const mixedDir = path.join(tmp, 'mixed');
      mkdirSync(path.join(mixedDir, 'plugin'), { recursive: true });
      mkdirSync(path.join(mixedDir, 'node_modules', 'classic-dep', 'src'), { recursive: true });
      symlinkSync(
        path.join(RFS_NODE_MODULES, 'react'),
        path.join(mixedDir, 'node_modules', 'react'),
      );
      symlinkSync(
        path.join(RFS_NODE_MODULES, 'react-dom'),
        path.join(mixedDir, 'node_modules', 'react-dom'),
      );
      writeFileSync(
        path.join(mixedDir, 'package.json'),
        JSON.stringify({ name: 'mixed-app', private: true, type: 'module' }),
      );
      writeFileSync(
        path.join(mixedDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      );
      writeFileSync(
        path.join(mixedDir, 'node_modules', 'classic-dep', 'package.json'),
        JSON.stringify({
          name: 'classic-dep',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './src/index.tsx' },
        }),
      );
      writeFileSync(
        path.join(mixedDir, 'node_modules', 'classic-dep', 'src', 'index.tsx'),
        [
          `/** @jsxRuntime classic */`,
          `import React from 'react';`,
          `export function ClassicBadge() { return <i data-pragma="classic">ok</i>; }`,
          ``,
        ].join('\n'),
      );
      const mixedEntry = path.join(mixedDir, 'plugin', 'view.tsx');
      writeFileSync(
        mixedEntry,
        [
          `import { renderToStaticMarkup } from 'react-dom/server';`,
          `import { ClassicBadge } from 'classic-dep';`,
          `export function render() { return renderToStaticMarkup(<div><ClassicBadge /></div>); }`,
          ``,
        ].join('\n'),
      );
      const mixedBytes = await bundleView(path.join(mixedDir, 'plugin'), {
        pluginId: 'mixed',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: mixedEntry,
      });
      const mixedText = Buffer.from(mixedBytes).toString('utf8');
      expect(mixedText.match(/React\.createElement/g) ?? []).toHaveLength(0);
      const mixedRun = runBundledModuleInCleanNode(
        mixedBytes,
        runDir,
        'mixed.mjs',
        `console.log(JSON.stringify({ html: mod.render() }));`,
      );
      expect(mixedRun.ok).toBe(true);
      if (mixedRun.ok) {
        expect(JSON.parse(mixedRun.stdout)).toEqual({
          html: '<div><i data-pragma="classic">ok</i></div>',
        });
      }

      // 2e. Legacy plain .js view remains completely untouched.
      const legacyDir = path.join(tmp, 'legacy-js');
      mkdirSync(legacyDir, { recursive: true });
      const legacyEntry = path.join(legacyDir, 'view.js');
      writeFileSync(legacyEntry, `export function greet(name) { return 'legacy:' + name; }\n`);
      const legacyBytes = await bundleView(legacyDir, {
        pluginId: 'legacy-js',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: legacyEntry,
      });
      const legacyText = Buffer.from(legacyBytes).toString('utf8');
      expect(legacyText).not.toContain('jsx-runtime');
      const legacyRun = runBundledModuleInCleanNode(
        legacyBytes,
        runDir,
        'legacy.mjs',
        `console.log(JSON.stringify({ value: mod.greet('js') }));`,
      );
      expect(legacyRun.ok).toBe(true);
      if (legacyRun.ok) {
        expect(JSON.parse(legacyRun.stdout)).toEqual({ value: 'legacy:js' });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('3. upper host and workspace tsconfigs never leak into plugins without own tsconfig', async () => {
    const tmp = makeTempDir('aiapp-z14-host-isolation-');
    try {
      const hostileTsconfig = JSON.stringify({
        compilerOptions: {
          jsx: 'react-jsx',
          jsxImportSource: 'nonexistent-upper-host-jsx',
        },
      });
      const sourceCode = `export function make(React: { createElement: (t: string, p: unknown, c: string) => unknown }) { return <div>isolated</div>; }\n`;

      // Baseline in clean directory with zero ancestor tsconfig.
      const cleanDir = path.join(tmp, 'clean-plugin');
      mkdirSync(cleanDir, { recursive: true });
      const cleanEntry = path.join(cleanDir, 'view.tsx');
      writeFileSync(cleanEntry, sourceCode);
      const baselineBytes = await bundleView(cleanDir, {
        pluginId: 'iso',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: cleanEntry,
      });
      const baselineDigest = sha256Prefixed(baselineBytes);

      // (i) Unowned parent directory containing hostile tsconfig (no package.json).
      const unownedHost = path.join(tmp, 'unowned-host');
      const plugin1 = path.join(unownedHost, 'plugin');
      mkdirSync(plugin1, { recursive: true });
      writeFileSync(path.join(unownedHost, 'tsconfig.json'), hostileTsconfig);
      writeFileSync(path.join(plugin1, 'view.tsx'), sourceCode);
      const bytes1 = await bundleView(plugin1, {
        pluginId: 'iso',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: path.join(plugin1, 'view.tsx'),
      });
      expect(sha256Prefixed(bytes1)).toBe(baselineDigest);

      // (ii) Host package with hostile tsconfig above self-contained plugin (own package.json, no tsconfig).
      const pkgHost = path.join(tmp, 'pkg-host');
      const plugin2 = path.join(pkgHost, 'my-plugin');
      mkdirSync(plugin2, { recursive: true });
      writeFileSync(
        path.join(pkgHost, 'package.json'),
        JSON.stringify({ name: 'host-repo', private: true }),
      );
      writeFileSync(path.join(pkgHost, 'tsconfig.json'), hostileTsconfig);
      writeFileSync(
        path.join(plugin2, 'package.json'),
        JSON.stringify({ name: 'my-plugin', private: true }),
      );
      writeFileSync(path.join(plugin2, 'view.tsx'), sourceCode);
      const bytes2 = await bundleView(plugin2, {
        pluginId: 'iso',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: path.join(plugin2, 'view.tsx'),
      });
      expect(sha256Prefixed(bytes2)).toBe(baselineDigest);

      // (iii) Monorepo/workspace root (pnpm-workspace.yaml + package.json + hostile tsconfig).
      const wsHost = path.join(tmp, 'ws-host');
      const plugin3 = path.join(wsHost, 'examples', 'my-plugin');
      mkdirSync(plugin3, { recursive: true });
      writeFileSync(path.join(wsHost, 'pnpm-workspace.yaml'), 'packages:\n  - examples/*\n');
      writeFileSync(
        path.join(wsHost, 'package.json'),
        JSON.stringify({ name: 'ws-root', private: true }),
      );
      writeFileSync(path.join(wsHost, 'tsconfig.json'), hostileTsconfig);
      writeFileSync(path.join(plugin3, 'view.tsx'), sourceCode);
      const bytes3 = await bundleView(plugin3, {
        pluginId: 'iso',
        pluginVersion: '1.0.0',
        exportName: 'view',
        entryAbs: path.join(plugin3, 'view.tsx'),
      });
      expect(sha256Prefixed(bytes3)).toBe(baselineDigest);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('4. direct plugin tsconfig with JSONC + extends and cross-directory byte-level determinism', async () => {
    assertLockedReactAvailable();
    const tmp = makeTempDir('aiapp-z14-determinism-');
    try {
      const dirA = path.join(tmp, 'a', 'app');
      const dirB = path.join(tmp, 'b', 'deep', 'nested', 'app');

      // Place a hostile tsconfig above dirB to verify isolation during nested checkout builds.
      mkdirSync(path.join(tmp, 'b'), { recursive: true });
      writeFileSync(
        path.join(tmp, 'b', 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'bogus-parent-jsx' },
        }),
      );

      for (const root of [dirA, dirB]) {
        writeMinimalReactAppFixture(root, { copyReactOnly: true });
        // Replace package-level tsconfig with direct pluginDir tsconfig using JSONC + extends.
        rmSync(path.join(root, 'tsconfig.json'), { force: true });
        writeFileSync(
          path.join(root, 'plugin', 'tsconfig.base.json'),
          `{\n  // JSONC comment & trailing comma\n  "compilerOptions": { "jsx": "react-jsx", },\n}\n`,
        );
        writeFileSync(
          path.join(root, 'plugin', 'tsconfig.json'),
          `{\n  /* inherits automatic JSX */\n  "extends": "./tsconfig.base.json",\n}\n`,
        );
      }

      const workA = path.join(tmp, 'work-a');
      const workB = path.join(tmp, 'work-b');
      const builtA = await buildApp({
        appJsonPath: path.join(dirA, 'app.json'),
        workDir: workA,
        pluginDirs: { 'z14-repro-plugin': path.join(dirA, 'plugin') },
      });
      const builtB = await buildApp({
        appJsonPath: path.join(dirB, 'app.json'),
        workDir: workB,
        pluginDirs: { 'z14-repro-plugin': path.join(dirB, 'plugin') },
      });

      expect(builtA.releaseId).toBe(builtB.releaseId);
      const viewA = builtA.lock.artifacts.find((a) => a.role === 'view-module:main')!;
      const viewB = builtB.lock.artifacts.find((a) => a.role === 'view-module:main')!;
      expect(viewA.digest).toBe(viewB.digest);
      expect(viewA.byteSize).toBe(viewB.byteSize);

      const viewBytes = readFileSync(
        path.join(workA, 'artifacts', viewA.digest.slice('sha256:'.length)),
      );
      expect(viewBytes.toString('utf8').match(/React\.createElement/g) ?? []).toHaveLength(0);

      const runDir = path.join(tmp, 'run');
      mkdirSync(runDir, { recursive: true });
      const check = runBundledModuleInCleanNode(
        viewBytes,
        runDir,
        'det.mjs',
        `const tree = mod.createTree('portable');
         console.log(JSON.stringify({ hasGlobalReact: 'React' in globalThis, type: tree.type, mounted: tree.props['data-view-mounted'] }));`,
      );
      expect(check.ok).toBe(true);
      if (check.ok) {
        expect(JSON.parse(check.stdout)).toEqual({
          hasGlobalReact: false,
          type: 'section',
          mounted: 'true',
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('5. zero-drift artifact identity on examples/hello, examples/hello:views, and examples/react-first-screen', async () => {
    const tmp = makeTempDir('aiapp-z14-zerodrift-');
    try {
      const hello = await buildApp({
        appJsonPath: path.join(REPO_ROOT, 'examples', 'hello', 'app.json'),
        workDir: path.join(tmp, 'hello'),
        pluginDirs: { 'hello-plugin': path.join(REPO_ROOT, 'examples', 'hello', 'plugin') },
      });
      expect(hello.releaseId).toBe(
        'sha256:42cd078ef3e1a66af896726f6a290e0159dddf3cf4776ba6313dceaea8768569',
      );

      const helloViews = await buildApp({
        appJsonPath: path.join(REPO_ROOT, 'examples', 'hello', 'views.app.json'),
        workDir: path.join(tmp, 'hello-views'),
        pluginDirs: {
          'hello-plugin': path.join(REPO_ROOT, 'examples', 'hello', 'plugin'),
          'hello-view-host': path.join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-host'),
          'hello-view-alpha': path.join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-alpha'),
          'hello-view-beta': path.join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-beta'),
          'hello-view-broken': path.join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-broken'),
        },
      });
      expect(helloViews.releaseId).toBe(
        'sha256:0cfd0cffe5ecb0350958398e20015a66bd970e94d41b5c046b5541fc56012128',
      );

      if (existsSync(path.join(RFS_NODE_MODULES, 'react'))) {
        const rfs1 = await buildApp({
          appJsonPath: path.join(RFS_DIR, 'app.json'),
          workDir: path.join(tmp, 'rfs-1'),
          pluginDirs: {
            'react-first-screen-shell': path.join(RFS_DIR, 'shell'),
            'react-first-screen-client': path.join(RFS_DIR, 'client'),
            'react-first-screen-deferred': path.join(RFS_DIR, 'deferred'),
            'react-first-screen-host': path.join(RFS_DIR, 'host'),
          },
        });
        const rfs2 = await buildApp({
          appJsonPath: path.join(RFS_DIR, 'app.json'),
          workDir: path.join(tmp, 'rfs-2'),
          pluginDirs: {
            'react-first-screen-shell': path.join(RFS_DIR, 'shell'),
            'react-first-screen-client': path.join(RFS_DIR, 'client'),
            'react-first-screen-deferred': path.join(RFS_DIR, 'deferred'),
            'react-first-screen-host': path.join(RFS_DIR, 'host'),
          },
        });
        expect(rfs1.releaseId).toBe(rfs2.releaseId);

        const clientArtifact = rfs1.lock.artifacts.find((a) => a.role === 'client-script')!;
        expect(clientArtifact.digest).toBe(
          'sha256:42a8a6efa8ca681c7a8e072415033ef12e6b05ad2bf0b3528727806ae3ba795d',
        );
        const hostArtifact = rfs1.lock.artifacts.find((a) => a.role === 'host-module')!;
        expect(hostArtifact.digest).toBe(
          'sha256:0d694666001b52b9c933556b1bf635ed9511d410d95e68ac3ec377381d53eab2',
        );

        const reactAppArtifact = rfs1.lock.artifacts.find(
          (a) => a.role === 'view-module:react-app',
        )!;
        const reactAppBytes = readFileSync(
          path.join(tmp, 'rfs-1', 'artifacts', reactAppArtifact.digest.slice('sha256:'.length)),
        );
        expect(reactAppBytes.toString('utf8').match(/React\.createElement/g) ?? []).toHaveLength(0);

        // When node_modules is a real local install (not a cross-repo symlink), assert exact canonical releaseId.
        // The pin is updated only for deliberate release-surface changes: commit 889f58c added SRI
        // integrity attributes to the assembled index HTML, which changed the release identity
        // (sha256:258410e0... -> sha256:c440e3bb...) without touching any bundled artifact.
        if (!lstatSync(RFS_NODE_MODULES).isSymbolicLink()) {
          expect(rfs1.releaseId).toBe(
            'sha256:c440e3bba9e07c1eb59c99cc129415a52d70f30fe5938f69a12507635a07c340',
          );
          expect(reactAppArtifact.digest).toBe(
            'sha256:d0213885c06046c58eb388375e112492d06ad4057fe15182b59a567be8e05359',
          );
        }

        // Escape-layout identity: build the same example from a synthesized workspace whose
        // node_modules resolves back into this repo's install, so esbuild renders every React
        // module path as a `../` climb that escapes the build root. The climb length and the
        // directory tail in between vary with the machine's checkout location, so the bundle
        // would hash differently per machine unless sanitizeBundleBytes canonicalizes escaped
        // module keys to their node_modules-relative tail. The pinned digest below is
        // machine-independent: it was reproduced byte-identically from two checkouts at
        // different absolute paths with two different process working directories.
        const escapeDir = path.join(tmp, 'escape-workspace');
        mkdirSync(escapeDir, { recursive: true });
        symlinkSync(RFS_NODE_MODULES, path.join(escapeDir, 'node_modules'));
        for (const fileName of ['app.json', 'tsconfig.json', 'package.json']) {
          copyFileSync(path.join(RFS_DIR, fileName), path.join(escapeDir, fileName));
        }
        const escapePluginDirs: Record<string, string> = {};
        for (const [pluginId, pluginRel] of Object.entries({
          'react-first-screen-shell': 'shell',
          'react-first-screen-client': 'client',
          'react-first-screen-deferred': 'deferred',
          'react-first-screen-host': 'host',
        })) {
          cpSync(path.join(RFS_DIR, pluginRel), path.join(escapeDir, pluginRel), {
            recursive: true,
          });
          escapePluginDirs[pluginId] = path.join(escapeDir, pluginRel);
        }
        const escape = await buildApp({
          appJsonPath: path.join(escapeDir, 'app.json'),
          workDir: path.join(tmp, 'escape-work'),
          pluginDirs: escapePluginDirs,
        });
        const escapeReactAppArtifact = escape.lock.artifacts.find(
          (a) => a.role === 'view-module:react-app',
        )!;
        expect(escapeReactAppArtifact.digest).toBe(
          'sha256:da8cb32bffda8f231781f384a96c70d17b7c39df4231b4131ac41f8190dc1667',
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
