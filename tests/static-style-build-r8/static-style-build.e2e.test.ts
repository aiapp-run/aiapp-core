/**
 * R8 build-level verification for Z18 (Z01-F6: shell-only local static CSS).
 *
 * Verifies the build-time static CSS inlining slice without changing contracts
 * or runtime routing:
 * 1. CX reproduction turned green: shell-only plugin referencing local `brand.css`
 *    inlines validated CSS into `index-html` as `<style>`, serves HTTP 200 with
 *    zero broken links and zero host dispatches, does not expose `/brand.css`,
 *    changes `index-html` digest & `releaseId` when only CSS bytes change, and
 *    stops delivering after release revocation.
 * 2. Multi-stylesheet ordering, subdirectory/relative resolution, `media`/`type`
 *    handling, HTML comment immunity, cross-path determinism, 1-byte sensitivity,
 *    and `buildPackageExport` + `assembledExports` support.
 * 3. Undeliverable local resources (even when files exist inside `pluginDir`)
 *    and unsupported/external/dynamic/escaping/unsafe CSS constructs fail closed
 *    at build time with `ContractError` and leave no `lock.json`.
 * 4. Zero regression and exact bit-for-bit `releaseId` preservation on
 *    `examples/hello` (full + shell-only) and `examples/public-detail`.
 */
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
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import { assembleShellStylesheets, validateStaticCss } from '../../src/build/shell.js';
import { ContractError } from '../../src/contracts/index.js';
import { initHello, revokeRelease } from '../../src/control/index.js';
import type { LoaderGateway, LoaderGatewayStats } from '../../src/runtime/execute.js';
import { startDevServer, stripDigestPrefix } from '../../src/runtime/server.js';
import { pickPort } from '../helpers/pickPort.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');

function createNoDispatchGateway(): LoaderGateway {
  const zeroStats: LoaderGatewayStats = {
    loaderGets: 0,
    loaderBinds: 0,
    codeFetches: 0,
    boundKeys: [],
    businessDispatches: 0,
    unregisteredRejects: 0,
    contractViolations: 0,
    digestFailures: 0,
    lastDispatchAudit: null,
  };
  return {
    async dispatch() {
      throw new Error('host gateway must never be invoked for shell-only apps');
    },
    stats() {
      return { ...zeroStats, boundKeys: [] };
    },
    lastDispatchModuleSample() {
      return null;
    },
    async dispose() {},
  };
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function setupShellOnlyApp(params: {
  root: string;
  origin: string;
  shellEntry?: string;
  shellHtml: string;
  extraFiles?: Record<string, string | Buffer>;
}): { appJsonPath: string; pluginDir: string; pluginId: string } {
  const pluginId = 'css-demo';
  const pluginDir = join(params.root, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  const shellEntry = params.shellEntry ?? './shell.html';
  const shellAbs = path.resolve(pluginDir, shellEntry);
  mkdirSync(path.dirname(shellAbs), { recursive: true });
  writeFileSync(shellAbs, params.shellHtml, 'utf8');

  for (const [rel, content] of Object.entries(params.extraFiles ?? {})) {
    const abs = path.resolve(pluginDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }

  writeJson(join(pluginDir, 'plugin.json'), {
    schemaVersion: 1,
    id: pluginId,
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: shellEntry },
    },
  });

  const appJsonPath = join(params.root, 'app.json');
  writeJson(appJsonPath, {
    schemaVersion: 1,
    id: pluginId,
    name: pluginId,
    environment: 'local',
    domains: [params.origin],
    plugins: [{ id: pluginId, version: '1.0.0', exports: ['shell'] }],
  });

  return { appJsonPath, pluginDir, pluginId };
}

test.describe('Z18 static-style-build-r8: shell-only local static CSS', () => {
  test('1. CX scenario turned green: brand.css inlined, ID sensitive to CSS-only edit, 0 host dispatch, revoked stops serving', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z18-cx-green-'));
    let server: Awaited<ReturnType<typeof startDevServer>> | undefined;
    try {
      const port = await pickPort();
      const origin = `http://127.0.0.1:${port}`;
      const { appJsonPath, pluginDir, pluginId } = setupShellOnlyApp({
        root: scratch,
        origin,
        shellHtml:
          '<!doctype html><html><head><link rel="stylesheet" href="brand.css"></head><body><h1>Friendly theme sample</h1></body></html>',
        extraFiles: {
          'brand.css': 'h1 { color: blue; }\n',
        },
      });

      const workBlue = join(scratch, 'work-blue');
      const resBlue = await buildApp({
        appJsonPath,
        workDir: workBlue,
        pluginDirs: { [pluginId]: pluginDir },
      });

      // Mutate ONLY brand.css bytes; shell.html, plugin.json, app.json stay untouched.
      writeFileSync(join(pluginDir, 'brand.css'), 'h1 { color: green; }\n', 'utf8');
      const workGreen = join(scratch, 'work-green');
      const resGreen = await buildApp({
        appJsonPath,
        workDir: workGreen,
        pluginDirs: { [pluginId]: pluginDir },
      });

      // Lock roles stay minimal ['shell-source', 'index-html']
      expect(resBlue.lock.artifacts.map((a) => a.role)).toEqual(['shell-source', 'index-html']);
      expect(resGreen.lock.artifacts.map((a) => a.role)).toEqual(['shell-source', 'index-html']);

      // shell-source is raw shell.html (unchanged); index-html & releaseId MUST change!
      const blueShell = resBlue.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const greenShell = resGreen.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const blueIndex = resBlue.lock.artifacts.find((a) => a.role === 'index-html')!;
      const greenIndex = resGreen.lock.artifacts.find((a) => a.role === 'index-html')!;

      expect(greenShell.digest).toBe(blueShell.digest);
      expect(greenIndex.digest).not.toBe(blueIndex.digest);
      expect(resGreen.releaseId).not.toBe(resBlue.releaseId);

      // Verify inlined CSS bytes in both artifacts and absence of <script> or broken <link>
      const blueHtml = readFileSync(
        join(workBlue, 'artifacts', stripDigestPrefix(blueIndex.digest)),
        'utf8',
      );
      const greenHtml = readFileSync(
        join(workGreen, 'artifacts', stripDigestPrefix(greenIndex.digest)),
        'utf8',
      );
      expect(blueHtml).toContain('<style>h1 { color: blue; }\n</style>');
      expect(blueHtml).not.toContain('href="brand.css"');
      expect(blueHtml.toLowerCase()).not.toContain('<script');

      expect(greenHtml).toContain('<style>h1 { color: green; }\n</style>');
      expect(greenHtml).not.toContain('href="brand.css"');
      expect(greenHtml.toLowerCase()).not.toContain('<script');

      // Serve green release through normal control + runtime path
      const dbPath = join(workGreen, 'db.sqlite');
      const init = initHello({ dbPath, workDir: workGreen, allowedOrigins: [origin] });
      expect(init.releaseId).toBe(resGreen.releaseId);

      server = await startDevServer({
        dbPath,
        workDir: workGreen,
        port,
        gateway: createNoDispatchGateway(),
      });

      const pageRes = await fetch(origin);
      expect(pageRes.status).toBe(200);
      const servedHtml = await pageRes.text();
      expect(servedHtml).toBe(greenHtml);
      expect(servedHtml).toContain('<style>h1 { color: green; }\n</style>');
      expect(servedHtml).not.toMatch(/<link\b[^>]*\bhref=/i);

      // Plugin directory files are NOT exposed arbitrarily at runtime
      const rawCssRes = await fetch(`${origin}/brand.css`);
      expect(rawCssRes.status).toBe(404);

      const stats = (await (await fetch(`${origin}/_aiapp/stats`)).json()) as {
        hostDispatches: number;
        loaderGets: number;
      };
      expect(stats.hostDispatches).toBe(0);
      expect(stats.loaderGets).toBe(0);

      // Revoking the release stops delivering HTML and its inlined CSS
      revokeRelease({
        dbPath,
        appId: pluginId,
        environment: 'local',
        releaseId: resGreen.releaseId,
      });
      const afterRevoke = await fetch(origin);
      expect(afterRevoke.status).toBe(410);
    } finally {
      if (server) await server.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('2. Multiple stylesheets preserve order, subdirectory/media/type work, HTML comments ignored', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z18-multi-css-'));
    try {
      const origin = 'http://127.0.0.1:41901';
      const { appJsonPath, pluginDir, pluginId } = setupShellOnlyApp({
        root: scratch,
        origin,
        shellEntry: './ui/shell.html',
        shellHtml: [
          '<!doctype html>',
          '<html>',
          '<head>',
          '  <!-- <link rel="stylesheet" href="does-not-exist.css"> -->',
          '  <LINK REL="STYLESHEET" TYPE="text/css" HREF="./reset.css" />',
          '  <link href="../styles/brand.css" rel="stylesheet" media="screen and (min-width: 600px)">',
          '</head>',
          '<body><h1>Layered</h1></body>',
          '</html>',
        ].join('\n'),
        extraFiles: {
          'ui/reset.css': '/* reset */ body { margin: 0; }',
          'styles/brand.css': 'h1 { color: #0a7a3f; }',
        },
      });

      const workDir = join(scratch, 'work');
      const res = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { [pluginId]: pluginDir },
      });
      const indexRec = res.lock.artifacts.find((a) => a.role === 'index-html')!;
      const html = readFileSync(join(workDir, 'artifacts', stripDigestPrefix(indexRec.digest)), 'utf8');

      const resetIdx = html.indexOf('<style>/* reset */ body { margin: 0; }</style>');
      const brandIdx = html.indexOf(
        '<style media="screen and (min-width: 600px)">h1 { color: #0a7a3f; }</style>',
      );
      expect(resetIdx).toBeGreaterThan(-1);
      expect(brandIdx).toBeGreaterThan(resetIdx);
      expect(html).toContain('<!-- <link rel="stylesheet" href="does-not-exist.css"> -->');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('3. Cross-path determinism and 1-byte CSS sensitivity', async () => {
    const rootA = mkdtempSync(join(tmpdir(), 'z18-det-a-'));
    const rootB = mkdtempSync(join(tmpdir(), 'z18-det-b-'));
    try {
      const origin = 'http://127.0.0.1:41902';
      const shellHtml =
        '<!doctype html><html><head><link rel="stylesheet" href="theme.css"></head><body><h1>Det</h1></body></html>';
      const css = 'h1 { color: #112233; }\n';

      const a = setupShellOnlyApp({
        root: rootA,
        origin,
        shellHtml,
        extraFiles: { 'theme.css': css },
      });
      const b = setupShellOnlyApp({
        root: rootB,
        origin,
        shellHtml,
        extraFiles: { 'theme.css': css },
      });

      const resA = await buildApp({
        appJsonPath: a.appJsonPath,
        workDir: join(rootA, 'out'),
        pluginDirs: { [a.pluginId]: a.pluginDir },
      });
      const resB = await buildApp({
        appJsonPath: b.appJsonPath,
        workDir: join(rootB, 'out'),
        pluginDirs: { [b.pluginId]: b.pluginDir },
      });

      expect(resA.releaseId).toBe(resB.releaseId);
      expect(resA.lock).toEqual(resB.lock);

      // 1-byte mutation in theme.css (#112233 -> #112234) MUST change releaseId
      writeFileSync(join(b.pluginDir, 'theme.css'), 'h1 { color: #112234; }\n', 'utf8');
      const resB2 = await buildApp({
        appJsonPath: b.appJsonPath,
        workDir: join(rootB, 'out2'),
        pluginDirs: { [b.pluginId]: b.pluginDir },
      });
      expect(resB2.releaseId).not.toBe(resB.releaseId);
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });

  test('4. buildPackageExport + assembledExports carries inlined static CSS without source pluginDir', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z18-pkg-export-'));
    try {
      const origin = 'http://127.0.0.1:41903';
      const { pluginDir, pluginId } = setupShellOnlyApp({
        root: scratch,
        origin,
        shellHtml:
          '<!doctype html><html><head><link rel="stylesheet" href="brand.css"></head><body><h1>Pkg</h1></body></html>',
        extraFiles: { 'brand.css': 'h1 { color: navy; }\n' },
      });

      const pub1 = await buildPackageExport({ pluginDir, exportName: 'shell' });
      expect(pub1.bytes.toString('utf8')).toContain('<style>h1 { color: navy; }\n</style>');

      writeFileSync(join(pluginDir, 'brand.css'), 'h1 { color: teal; }\n', 'utf8');
      const pub2 = await buildPackageExport({ pluginDir, exportName: 'shell' });
      expect(pub2.artifactDigest).not.toBe(pub1.artifactDigest);

      const appJsonPath = join(scratch, 'assembled.app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'assembled-css-app',
        name: 'assembled-css-app',
        environment: 'local',
        domains: [origin],
        plugins: [],
        assembledExports: [
          { packageId: pluginId, version: '1.0.0', exportName: 'shell', asRole: 'shell' },
        ],
      });

      const workDir = join(scratch, 'assembled-out');
      const res = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: {},
        publishedExports: [pub2],
      });
      const indexRec = res.lock.artifacts.find((a) => a.role === 'index-html')!;
      const html = readFileSync(join(workDir, 'artifacts', stripDigestPrefix(indexRec.digest)), 'utf8');
      expect(html).toContain('<style>h1 { color: teal; }\n</style>');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('5. Undeliverable local resources fail at build time (even when files exist) and write no lock.json', async () => {
    const cases: Array<{ label: string; shellHtml: string; extraFiles: Record<string, string | Buffer>; match: RegExp }> = [
      {
        label: 'local PNG <img src>',
        shellHtml: '<!doctype html><html><body><img src="logo.png" alt="logo"></body></html>',
        extraFiles: { 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
        match: /cannot be delivered/i,
      },
      {
        label: 'local icon <link rel="icon">',
        shellHtml: '<!doctype html><html><head><link rel="icon" href="favicon.ico"></head><body>Hi</body></html>',
        extraFiles: { 'favicon.ico': 'ico' },
        match: /cannot be delivered/i,
      },
      {
        label: '<link rel="preload" as="style">',
        shellHtml:
          '<!doctype html><html><head><link rel="preload" href="brand.css" as="style"></head><body>Hi</body></html>',
        extraFiles: { 'brand.css': 'h1 { color: red; }' },
        match: /cannot be delivered/i,
      },
      {
        label: '<link rel="alternate stylesheet">',
        shellHtml:
          '<!doctype html><html><head><link rel="alternate stylesheet" href="brand.css"></head><body>Hi</body></html>',
        extraFiles: { 'brand.css': 'h1 { color: red; }' },
        match: /cannot be delivered/i,
      },
      {
        label: 'local HTML link <a href="other.html">',
        shellHtml: '<!doctype html><html><body><a href="other.html">Other</a></body></html>',
        extraFiles: { 'other.html': '<!doctype html><html><body>Other</body></html>' },
        match: /cannot be delivered/i,
      },
      {
        label: '<img srcset>',
        shellHtml: '<!doctype html><html><body><img srcset="a.png 1x, b.png 2x" alt="x"></body></html>',
        extraFiles: { 'a.png': 'x', 'b.png': 'y' },
        match: /cannot be delivered/i,
      },
      {
        label: '<video poster>',
        shellHtml: '<!doctype html><html><body><video poster="thumb.png"></video></body></html>',
        extraFiles: { 'thumb.png': 'x' },
        match: /cannot be delivered/i,
      },
      {
        label: '<object data>',
        shellHtml: '<!doctype html><html><body><object data="doc.pdf"></object></body></html>',
        extraFiles: { 'doc.pdf': 'x' },
        match: /cannot be delivered/i,
      },
      {
        label: '<base href>',
        shellHtml: '<!doctype html><html><head><base href="./"></head><body>Hi</body></html>',
        extraFiles: {},
        match: /<base href=/i,
      },
    ];

    for (const c of cases) {
      const scratch = mkdtempSync(join(tmpdir(), 'z18-undeliverable-'));
      try {
        const origin = 'http://127.0.0.1:41904';
        const { appJsonPath, pluginDir, pluginId } = setupShellOnlyApp({
          root: scratch,
          origin,
          shellHtml: c.shellHtml,
          extraFiles: c.extraFiles,
        });
        const workDir = join(scratch, 'out');
        let caught: unknown;
        try {
          await buildApp({ appJsonPath, workDir, pluginDirs: { [pluginId]: pluginDir } });
        } catch (err) {
          caught = err;
        }
        expect(caught, `${c.label} should throw ContractError`).toBeInstanceOf(ContractError);
        expect((caught as Error).message, `${c.label} message`).toMatch(c.match);
        expect(existsSync(join(workDir, 'lock.json')), `${c.label} must not leave lock.json`).toBe(
          false,
        );
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  });

  test('6. External, dynamic, escaping, symlink-escaping, non-CSS, and unsafe CSS constructs are rejected', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z18-reject-css-'));
    try {
      const outsideCss = join(scratch, 'outside.css');
      writeFileSync(outsideCss, 'h1 { color: purple; }\n', 'utf8');

      const pluginDir = join(scratch, 'plugin');
      mkdirSync(pluginDir, { recursive: true });
      const sourcePath = join(pluginDir, 'shell.html');
      const ctx = {
        pluginId: 'neg-plugin',
        pluginVersion: '1.0.0',
        exportName: 'shell',
        sourcePath,
        pluginDir,
      };

      // Create fixture files inside pluginDir
      writeFileSync(join(pluginDir, 'valid.css'), 'h1 { color: black; }\n', 'utf8');
      writeFileSync(join(pluginDir, 'plain.txt'), 'h1 { color: black; }\n', 'utf8');
      writeFileSync(join(pluginDir, 'binary.css'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]));
      symlinkSync(outsideCss, join(pluginDir, 'symlink-escape.css'));

      const badHtmlCases: Array<{ label: string; html: string; match: RegExp }> = [
        {
          label: 'https external stylesheet',
          html: '<!doctype html><html><head><link rel="stylesheet" href="https://cdn.example/a.css"></head><body></body></html>',
          match: /external resource/i,
        },
        {
          label: 'protocol-relative external stylesheet',
          html: '<!doctype html><html><head><link rel="stylesheet" href="//cdn.example/a.css"></head><body></body></html>',
          match: /external resource/i,
        },
        {
          label: 'data: stylesheet URI',
          html: '<!doctype html><html><head><link rel="stylesheet" href="data:text/css,h1{color:red}"></head><body></body></html>',
          match: /non-local URI scheme/i,
        },
        {
          label: 'query string on stylesheet href',
          html: '<!doctype html><html><head><link rel="stylesheet" href="valid.css?v=1"></head><body></body></html>',
          match: /query string or fragment/i,
        },
        {
          label: 'root-relative stylesheet href',
          html: '<!doctype html><html><head><link rel="stylesheet" href="/valid.css"></head><body></body></html>',
          match: /relative path/i,
        },
        {
          label: 'non-.css file extension',
          html: '<!doctype html><html><head><link rel="stylesheet" href="plain.txt"></head><body></body></html>',
          match: /not a "\.css" file/i,
        },
        {
          label: 'parent traversal escape',
          html: '<!doctype html><html><head><link rel="stylesheet" href="../outside.css"></head><body></body></html>',
          match: /escapes the plugin directory/i,
        },
        {
          label: 'percent-encoded traversal escape',
          html: '<!doctype html><html><head><link rel="stylesheet" href="%2e%2e/outside.css"></head><body></body></html>',
          match: /escapes the plugin directory/i,
        },
        {
          label: 'symlink escape outside pluginDir',
          html: '<!doctype html><html><head><link rel="stylesheet" href="symlink-escape.css"></head><body></body></html>',
          match: /escapes the plugin directory via symlink/i,
        },
        {
          label: 'missing stylesheet file',
          html: '<!doctype html><html><head><link rel="stylesheet" href="missing.css"></head><body></body></html>',
          match: /does not resolve to an existing file/i,
        },
        {
          label: 'binary non-UTF-8 masquerading as .css',
          html: '<!doctype html><html><head><link rel="stylesheet" href="binary.css"></head><body></body></html>',
          match: /not valid UTF-8/i,
        },
        {
          label: 'unsupported attribute disabled',
          html: '<!doctype html><html><head><link rel="stylesheet" href="valid.css" disabled></head><body></body></html>',
          match: /unsupported attribute "disabled"/i,
        },
        {
          label: 'unsupported attribute integrity',
          html: '<!doctype html><html><head><link rel="stylesheet" href="valid.css" integrity="sha384-abc"></head><body></body></html>',
          match: /unsupported attribute "integrity"/i,
        },
        {
          label: 'unsupported type="text/less"',
          html: '<!doctype html><html><head><link rel="stylesheet" href="valid.css" type="text/less"></head><body></body></html>',
          match: /unsupported stylesheet type/i,
        },
        {
          label: 'inline <style> with @import',
          html: '<!doctype html><html><head><style>@import "valid.css";</style></head><body></body></html>',
          match: /@import/i,
        },
        {
          label: 'inline <style> with url()',
          html: '<!doctype html><html><head><style>body { background: url("bg.png"); }</style></head><body></body></html>',
          match: /url\(\.\.\.\)/i,
        },
        {
          label: 'inline style= attribute with url()',
          html: '<!doctype html><html><body><div style="background: url(bg.png)">x</div></body></html>',
          match: /url\(\.\.\.\)/i,
        },
      ];

      for (const c of badHtmlCases) {
        let caught: unknown;
        try {
          await assembleShellStylesheets(c.html, ctx);
        } catch (err) {
          caught = err;
        }
        expect(caught, `${c.label} must throw ContractError`).toBeInstanceOf(ContractError);
        expect((caught as Error).message, `${c.label} error message`).toMatch(c.match);
      }

      // CSS static subset direct rejection checks (including escape obfuscation & breakout)
      const badCssSnippets: Array<{ label: string; css: string; match: RegExp }> = [
        { label: '@import local', css: '@import "other.css";', match: /@import/i },
        { label: '@import external', css: '@import url("https://cdn.example/a.css");', match: /@import/i },
        { label: 'escaped @import', css: '@\\69 mport "other.css";', match: /@import/i },
        { label: 'url() PNG', css: 'body { background-image: url("logo.png"); }', match: /url\(\.\.\.\)/i },
        {
          label: '@font-face url() font',
          css: '@font-face { font-family: Brand; src: url("brand.woff2") format("woff2"); }',
          match: /url\(\.\.\.\)/i,
        },
        { label: 'escaped url()', css: 'body { background: \\75\\72\\6c("logo.png"); }', match: /url\(\.\.\.\)/i },
        { label: 'image-set()', css: 'body { background: image-set("a.png" 1x); }', match: /image-set/i },
        { label: 'CSS Values src()', css: 'body { background: src("a.png"); }', match: /src\(\.\.\.\)/i },
        { label: 'IE expression()', css: 'body { width: expression(alert(1)); }', match: /expression/i },
        { label: 'IE behavior:', css: 'body { behavior: none; }', match: /behavior:/i },
        { label: '-moz-binding:', css: 'body { -moz-binding: none; }', match: /-moz-binding:/i },
        { label: '</style> breakout', css: 'h1 { color: red; } </style><script>alert(1)</script><style>', match: /<\/style/i },
        { label: '</style> inside comment', css: '/* </style> */ h1 { color: red; }', match: /<\/style/i },
        { label: 'unclosed comment', css: '/* unterminated comment', match: /unclosed/i },
      ];

      for (const s of badCssSnippets) {
        const err = validateStaticCss(s.css);
        expect(err, `${s.label} should be rejected by validateStaticCss`).not.toBeNull();
        expect(err!, `${s.label} message`).toMatch(s.match);

        // Also verify full build rejection when placed in brand.css
        writeFileSync(join(pluginDir, 'bad.css'), s.css, 'utf8');
        let caught: unknown;
        try {
          await assembleShellStylesheets(
            '<!doctype html><html><head><link rel="stylesheet" href="bad.css"></head><body></body></html>',
            ctx,
          );
        } catch (e) {
          caught = e;
        }
        expect(caught, `${s.label} in bad.css must throw ContractError`).toBeInstanceOf(ContractError);
      }

      // Safe CSS constructs (custom properties, @media, @keyframes, strings mentioning url) still pass
      expect(
        validateStaticCss(
          ':root { --accent: #0a7a3f; } @media (prefers-color-scheme: dark) { h1 { color: var(--accent); } } .note::after { content: "plain url(text) inside string"; }',
        ),
      ).toBeNull();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('7. public-detail verbatim export rejects <link rel="stylesheet"> instead of shipping broken link', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z18-pd-reject-'));
    try {
      const origin = 'http://127.0.0.1:41905';
      const pluginDir = join(scratch, 'plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, 'shell.html'), '<!doctype html><html><body><h1>Home</h1></body></html>', 'utf8');
      writeFileSync(
        join(pluginDir, 'detail.html'),
        '<!doctype html><html><head><link rel="stylesheet" href="brand.css"></head><body><h1>Detail</h1></body></html>',
        'utf8',
      );
      writeFileSync(join(pluginDir, 'brand.css'), 'h1 { color: blue; }\n', 'utf8');
      writeJson(join(pluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'pd-css-test',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          detail: { kind: 'public-detail', entry: './detail.html' },
        },
      });
      const appJsonPath = join(scratch, 'app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'pd-css-test',
        name: 'pd-css-test',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'pd-css-test', version: '1.0.0', exports: ['shell', 'detail'] }],
      });

      const workDir = join(scratch, 'out');
      let caught: unknown;
      try {
        await buildApp({ appJsonPath, workDir, pluginDirs: { 'pd-css-test': pluginDir } });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ContractError);
      expect((caught as Error).message).toMatch(/cannot be delivered/i);
      expect(existsSync(join(workDir, 'lock.json'))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('8. Zero releaseId drift on examples/hello (full & shell-only) and examples/public-detail', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z18-zero-drift-'));
    try {
      const full = await buildApp({
        appJsonPath: join(REPO_ROOT, 'examples', 'hello', 'app.json'),
        workDir: join(scratch, 'hello-full'),
        pluginDirs: { 'hello-plugin': join(REPO_ROOT, 'examples', 'hello', 'plugin') },
      });
      const shellOnly = await buildApp({
        appJsonPath: join(REPO_ROOT, 'examples', 'hello', 'shell-only.app.json'),
        workDir: join(scratch, 'hello-shell'),
        pluginDirs: { 'hello-plugin': join(REPO_ROOT, 'examples', 'hello', 'plugin') },
      });
      const pubDetail = await buildApp({
        appJsonPath: join(REPO_ROOT, 'examples', 'public-detail', 'app.json'),
        workDir: join(scratch, 'public-detail'),
        pluginDirs: { 'pd-plugin': join(REPO_ROOT, 'examples', 'public-detail', 'plugin') },
      });

      expect(full.releaseId).toBe(
        'sha256:42cd078ef3e1a66af896726f6a290e0159dddf3cf4776ba6313dceaea8768569',
      );
      expect(shellOnly.releaseId).toBe(
        'sha256:98d47e1d89ff96ee9f4971f11cf4d4067925099c084c52b1b9e1b07d9b46a2e2',
      );
      // Cross-pinned by guide-build-r9 test 5 against the current tutorial example HTML.
      expect(pubDetail.releaseId).toBe(
        'sha256:6c5cad84e1c7068162aeee0cc1c77e462eca32cfdcd2385caab0be0ae65f4a8e',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
