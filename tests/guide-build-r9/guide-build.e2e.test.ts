/**
 * R9 build-level acceptance suite for Z28 (F11: author-selected publicPages
 * static assembly in `buildApp` and `buildPackageExport`).
 *
 * Covers every required acceptance dimension:
 * 1. Legal assembly: `public-detail` static exports mapped via `app.publicPages`,
 *    lock `artifacts` roles (`public-page:<normalized-path>`), `lock.publicPages`
 *    (`{ path, artifactDigest }`), independent SHA-256 recomputation on disk,
 *    Z18 CSS + Z23 PNG inlining inside page bodies, declared same-origin
 *    `<a href>` navigation links, zero script/manifest/marker injection even in
 *    full client+host apps, shared `public-detail` + `publicPages` same-export
 *    dual-role identity, `MAX_PUBLIC_PAGES` (4) cap, and `device` target support.
 * 2. Unselected exports emit zero placeholders (neither in `lock.artifacts`,
 *    `lock.publicPages`, nor `lock.exportDeps`, and mutating unselected files
 *    never changes `releaseId`); missing `exportName` fails closed with
 *    `ContractError`.
 * 3. Static HTML / CSS / PNG / path / kind constraints fail closed with
 *    `ContractError` and leave no `lock.json`: `<script>`, inline `on*=`,
 *    `javascript:`, external `https://`/`//`, undeclared routes, local `.html`
 *    links, CSS `@import`/`url(...)`, author `data:` URLs, `exported-shell-png`
 *    markers in source, symlink/path escapes, unsupported export kinds, module
 *    dependency imports, and invalid/reserved/duplicate `publicPages` paths.
 * 4. Preserved behavior: exact zero `releaseId` drift on `examples/hello`
 *    (full, shell-only, views) and `examples/public-detail` against the HEAD
 *    `915ba04` measured baselines, with `lock.publicPages === undefined`.
 * 5. Cross-path determinism (`rootA` vs `rootB` yield identical `releaseId`,
 *    `lock`, and artifact digests) and 1-byte sensitivity for HTML, CSS, and PNG.
 * 6. Closed-source `buildPackageExport` reassembly for `publicPages` after
 *    physically deleting provider source directories, plus unambiguous
 *    source-vs-export distinction, tamper rejection, and multi-package
 *    ambiguity/disambiguation checks.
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
import { deflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';

import {
  MAX_PUBLIC_PAGES,
  buildApp,
  buildPackageExport,
  publicPageArtifactRole,
  validatePublicPagePath,
} from '../../src/build/index.js';
import { hasExportedShellPngMarker } from '../../src/build/shell.js';
import { ContractError, digestOf, digestOfJson } from '../../src/contracts/index.js';
import type { PublishedExportInput } from '../../src/contracts/index.js';
import { stripDigestPrefix } from '../../src/runtime/server.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Buf(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Buf(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function makeSolidRgbaPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      raw[p + 3] = rgba[3];
    }
  }
  const compressed = deflateSync(raw);
  return Buffer.concat([
    PNG_MAGIC,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeFiles(baseDir: string, files: Record<string, string | Buffer>): void {
  mkdirSync(baseDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.resolve(baseDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

async function expectContractError(
  fn: () => Promise<unknown>,
  pattern: RegExp,
  label: string,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `${label}: must throw ContractError`).toBeInstanceOf(ContractError);
  expect((caught as Error).message, `${label}: error message`).toMatch(pattern);
}

test.describe('Z28 guide-build-r9: F11 publicPages static assembly', () => {
  test('1. Legal assembly: roles, lock.publicPages, disk SHA-256 recomputation, CSS/PNG inlining, same-origin nav links, and zero script injection', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z28-legal-'));
    try {
      const origin = 'http://127.0.0.1:43101';
      const bluePng = makeSolidRgbaPng(16, 16, [20, 95, 220, 255]);
      const greenPng = makeSolidRgbaPng(16, 16, [20, 175, 85, 255]);
      const pluginDir = join(scratch, 'plugin');

      writeFiles(pluginDir, {
        'shell.html': [
          '<!doctype html>',
          '<html lang="en">',
          '<head><meta charset="utf-8"><title>Guide App</title></head>',
          '<body>',
          '  <nav><a href="/guide/start">Start</a> <a href="/guide/faq">FAQ</a></nav>',
          '  <main id="app">Root shell</main>',
          '</body>',
          '</html>',
        ].join('\n'),
        'pages/start.html': [
          '<!doctype html>',
          '<html lang="en">',
          '<head>',
          '  <meta charset="utf-8">',
          '  <title>Quick Start</title>',
          '  <link rel="icon" type="image/png" sizes="16x16" href="../assets/mark.png">',
          '  <link rel="stylesheet" href="../styles/guide.css">',
          '</head>',
          '<body>',
          '  <header>',
          '    <img src="../assets/mark.png" alt="Guide Mark" width="16" height="16" class="mark" loading="eager" decoding="async">',
          '    <nav><a href="/">Home</a> <a href="/guide/faq#q1">FAQ</a></nav>',
          '  </header>',
          '  <main><h1>Getting Started</h1><p>Static guide page body.</p></main>',
          '</body>',
          '</html>',
        ].join('\n'),
        'pages/faq.html': [
          '<!doctype html>',
          '<html lang="en">',
          '<head><meta charset="utf-8"><title>Guide FAQ</title><style>h1 { font-size: 1.5rem; }</style></head>',
          '<body>',
          '  <nav><a href="/">Home</a> <a href="/guide/start">Start</a></nav>',
          '  <main id="q1"><h1>FAQ</h1><p>Pure static FAQ copy.</p></main>',
          '</body>',
          '</html>',
        ].join('\n'),
        'styles/guide.css': 'main { color: #102a43; }\n',
        'assets/mark.png': bluePng,
        'client.ts': 'export const booted = true;\nconsole.log(booted);\n',
        'host.ts':
          'export default { services: { ping: async () => ({ ok: true }) } };\n',
      });

      writeJson(join(pluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'guide-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          start: { kind: 'public-detail', entry: './pages/start.html' },
          faq: { kind: 'public-detail', entry: './pages/faq.html' },
          client: { kind: 'client', entry: './client.ts' },
          host: { kind: 'host', entry: './host.ts' },
        },
      });

      const appJsonPath = join(scratch, 'app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'guide-app',
        name: 'Guide App',
        environment: 'local',
        domains: [origin],
        plugins: [
          { id: 'guide-plugin', version: '1.0.0', exports: ['shell', 'client', 'host'] },
        ],
        publicPages: [
          { path: '/guide/start', exportName: 'start' },
          { path: '/guide/faq', exportName: 'faq' },
        ],
      });

      const workDir = join(scratch, 'out');
      const result = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { 'guide-plugin': pluginDir },
      });

      // Exact roles & independent releaseId verification
      expect(result.lock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-page:/guide/start',
        'public-page:/guide/faq',
        'client-script',
        'host-module',
      ]);
      expect(result.releaseId).toBe(digestOfJson(result.lock));

      // lock.publicPages entries match lock.artifacts 1-to-1 and re-hash on disk
      expect(result.lock.publicPages).toHaveLength(2);
      const startArtifact = result.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/start'),
      )!;
      const faqArtifact = result.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/faq'),
      )!;
      expect(startArtifact.mediaType).toBe('text/html');
      expect(faqArtifact.mediaType).toBe('text/html');
      expect(result.lock.publicPages).toEqual([
        { path: '/guide/start', artifactDigest: startArtifact.digest },
        { path: '/guide/faq', artifactDigest: faqArtifact.digest },
      ]);

      // Independent SHA-256 recomputation on written artifacts
      const startBytes = readFileSync(
        join(workDir, 'artifacts', stripDigestPrefix(startArtifact.digest)),
      );
      const faqBytes = readFileSync(
        join(workDir, 'artifacts', stripDigestPrefix(faqArtifact.digest)),
      );
      expect(digestOf(startBytes)).toBe(startArtifact.digest);
      expect(startBytes.byteLength).toBe(startArtifact.byteSize);
      expect(digestOf(faqBytes)).toBe(faqArtifact.digest);
      expect(faqBytes.byteLength).toBe(faqArtifact.byteSize);

      // CSS + PNG inlined into /guide/start; attributes preserved; NO scripts / NO assembled marker
      const startHtml = startBytes.toString('utf8');
      const blueDataUrl = `data:image/png;base64,${bluePng.toString('base64')}`;
      expect(startHtml).toContain('<style>main { color: #102a43; }\n</style>');
      expect(startHtml).toContain(
        `<link rel="icon" type="image/png" sizes="16x16" href="${blueDataUrl}">`,
      );
      expect(startHtml).toContain(
        `<img src="${blueDataUrl}" alt="Guide Mark" width="16" height="16" class="mark" loading="eager" decoding="async">`,
      );
      expect(startHtml).not.toContain('../styles/guide.css');
      expect(startHtml).not.toContain('../assets/mark.png');
      expect(startHtml.toLowerCase()).not.toContain('<script');
      expect(startHtml).not.toContain('aiapp-core assembled from shell');
      expect(hasExportedShellPngMarker(startHtml)).toBe(false);

      // Plain /guide/faq stays bit-for-bit identical to raw source file, with zero script injection
      const rawFaqBytes = readFileSync(join(pluginDir, 'pages/faq.html'));
      expect(faqBytes.equals(rawFaqBytes)).toBe(true);
      expect(faqBytes.toString('utf8').toLowerCase()).not.toContain('<script');

      // Meanwhile index-html DID get the client script (proving client injection stays isolated to index-html)
      const indexArtifact = result.lock.artifacts.find((a) => a.role === 'index-html')!;
      const indexHtml = readFileSync(
        join(workDir, 'artifacts', stripDigestPrefix(indexArtifact.digest)),
        'utf8',
      );
      expect(indexHtml).toContain('<script type="module" src="/assets/');

      // exportDeps includes direct static entries for both public pages
      expect(
        result.lock.exportDeps?.some(
          (d) =>
            d.packageId === 'guide-plugin' &&
            d.exportName === 'start' &&
            d.scope === 'static' &&
            d.direct === true &&
            d.artifactDigest === startArtifact.digest,
        ),
      ).toBe(true);
      expect(
        result.lock.exportDeps?.some(
          (d) =>
            d.packageId === 'guide-plugin' &&
            d.exportName === 'faq' &&
            d.scope === 'static' &&
            d.direct === true &&
            d.artifactDigest === faqArtifact.digest,
        ),
      ).toBe(true);

      // Mutating ONLY the page's PNG changes public-page:/guide/start digest, lock.publicPages, and releaseId
      writeFileSync(join(pluginDir, 'assets/mark.png'), greenPng);
      const result2 = await buildApp({
        appJsonPath,
        workDir: join(scratch, 'out-png-mutated'),
        pluginDirs: { 'guide-plugin': pluginDir },
      });
      const start2 = result2.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/start'),
      )!;
      const faq2 = result2.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/faq'),
      )!;
      expect(start2.digest).not.toBe(startArtifact.digest);
      expect(result2.lock.publicPages![0]!.artifactDigest).toBe(start2.digest);
      expect(faq2.digest).toBe(faqArtifact.digest);
      expect(result2.releaseId).not.toBe(result.releaseId);

      // Device target still emits public-page:* static HTML artifacts while excluding cloud host-module
      const deviceRes = await buildApp({
        appJsonPath,
        workDir: join(scratch, 'out-device'),
        pluginDirs: { 'guide-plugin': pluginDir },
        target: 'device',
      });
      expect(deviceRes.lock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-page:/guide/start',
        'public-page:/guide/faq',
        'client-script',
      ]);
      expect(deviceRes.lock.publicPages).toEqual(result2.lock.publicPages);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('2. Dual reference (same export in both public-detail and publicPages) & MAX_PUBLIC_PAGES boundary (4 allowed, 5 rejected)', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z28-dual-ref-'));
    try {
      const origin = 'http://127.0.0.1:43102';
      const pluginDir = join(scratch, 'plugin');
      writeFiles(pluginDir, {
        'shell.html':
          '<!doctype html><html><body><a href="/detail">Detail</a> <a href="/guide/about">About</a></body></html>',
        'detail.html':
          '<!doctype html><html><head><style>body { color: #222; }</style></head><body><h1>Shared Copy</h1><a href="/">Home</a></body></html>',
        'p2.html': '<!doctype html><html><body><h1>Page 2</h1></body></html>',
        'p3.html': '<!doctype html><html><body><h1>Page 3</h1></body></html>',
        'p4.html': '<!doctype html><html><body><h1>Page 4</h1></body></html>',
        'p5.html': '<!doctype html><html><body><h1>Page 5</h1></body></html>',
      });
      writeJson(join(pluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'shared-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          detail: { kind: 'public-detail', entry: './detail.html' },
          p2: { kind: 'public-detail', entry: './p2.html' },
          p3: { kind: 'public-detail', entry: './p3.html' },
          p4: { kind: 'public-detail', entry: './p4.html' },
          p5: { kind: 'public-detail', entry: './p5.html' },
        },
      });

      const appJsonPath = join(scratch, 'app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'dual-ref-app',
        name: 'Dual Ref App',
        environment: 'local',
        domains: [origin],
        // Selecting `detail` for /detail slot while also mapping 4 publicPages (including `detail`)
        plugins: [{ id: 'shared-plugin', version: '1.0.0', exports: ['shell', 'detail'] }],
        publicPages: [
          { path: '/guide/about', exportName: 'detail' },
          { path: '/guide/p2', exportName: 'p2' },
          { path: '/guide/p3', exportName: 'p3' },
          { path: '/guide/p4', exportName: 'p4' },
        ],
      });

      const workDir = join(scratch, 'out');
      const result = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { 'shared-plugin': pluginDir },
      });

      expect(MAX_PUBLIC_PAGES).toBe(4);
      expect(result.lock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-detail',
        'public-page:/guide/about',
        'public-page:/guide/p2',
        'public-page:/guide/p3',
        'public-page:/guide/p4',
      ]);

      const detailRec = result.lock.artifacts.find((a) => (a.role as string) === 'public-detail')!;
      const aboutRec = result.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/about'),
      )!;
      const p2Rec = result.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/p2'),
      )!;
      const p3Rec = result.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/p3'),
      )!;
      const p4Rec = result.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/p4'),
      )!;
      const rawDetail = readFileSync(join(pluginDir, 'detail.html'));

      // Same export referenced by public-detail and publicPages: distinct roles, identical digest & bytes
      expect(detailRec.digest).toBe(digestOf(rawDetail));
      expect(aboutRec.digest).toBe(detailRec.digest);
      expect(aboutRec.byteSize).toBe(detailRec.byteSize);
      expect(result.lock.publicPages).toEqual([
        { path: '/guide/about', artifactDigest: detailRec.digest },
        { path: '/guide/p2', artifactDigest: p2Rec.digest },
        { path: '/guide/p3', artifactDigest: p3Rec.digest },
        { path: '/guide/p4', artifactDigest: p4Rec.digest },
      ]);

      // exportDeps must not duplicate (static, shared-plugin@1.0.0#detail)
      const detailDeps = result.lock.exportDeps!.filter(
        (d) => d.packageId === 'shared-plugin' && d.exportName === 'detail',
      );
      expect(detailDeps).toHaveLength(1);

      // 5 publicPages exceeds MAX_PUBLIC_PAGES (4) and fails closed
      const overCapApp = join(scratch, 'over-cap.app.json');
      writeJson(overCapApp, {
        schemaVersion: 1,
        id: 'dual-ref-app',
        name: 'Dual Ref App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'shared-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [
          { path: '/guide/about', exportName: 'detail' },
          { path: '/guide/p2', exportName: 'p2' },
          { path: '/guide/p3', exportName: 'p3' },
          { path: '/guide/p4', exportName: 'p4' },
          { path: '/guide/p5', exportName: 'p5' },
        ],
      });
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: overCapApp,
            workDir: join(scratch, 'out-over-cap'),
            pluginDirs: { 'shared-plugin': pluginDir },
          }),
        /at most 4 publicPages may be declared per app \(got 5\)/i,
        'exceeding MAX_PUBLIC_PAGES (4)',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('3. Unselected exports emit zero placeholders and never affect releaseId', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z28-unselected-'));
    try {
      const origin = 'http://127.0.0.1:43103';
      const pluginDir = join(scratch, 'plugin');
      writeFiles(pluginDir, {
        'shell.html': '<!doctype html><html><body><h1>Home</h1></body></html>',
        'start.html': '<!doctype html><html><body><h1>Start</h1></body></html>',
        'unused-detail.html':
          '<!doctype html><html><body><script>alert("unselected-should-not-run")</script></body></html>',
        'unused-draft.html': '<!doctype html><html><body><h1>Draft v1</h1></body></html>',
      });
      writeJson(join(pluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'select-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          start: { kind: 'public-detail', entry: './start.html' },
          unusedDetail: { kind: 'public-detail', entry: './unused-detail.html' },
          unusedDraft: { kind: 'public-detail', entry: './unused-draft.html' },
        },
      });

      const appJsonPath = join(scratch, 'app.json');
      writeJson(appJsonPath, {
        schemaVersion: 1,
        id: 'select-app',
        name: 'Select App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'select-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/guide/start', exportName: 'start' }],
      });

      const res1 = await buildApp({
        appJsonPath,
        workDir: join(scratch, 'out1'),
        pluginDirs: { 'select-plugin': pluginDir },
      });
      expect(res1.lock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-page:/guide/start',
      ]);
      expect(res1.lock.publicPages).toHaveLength(1);
      expect(res1.lock.exportDeps!.map((d) => d.exportName)).toEqual(['shell', 'start']);

      // Mutate unselected export file -> releaseId MUST stay byte-identical
      writeFileSync(
        join(pluginDir, 'unused-draft.html'),
        '<!doctype html><html><body><h1>Draft v2 changed</h1></body></html>',
        'utf8',
      );
      const res2 = await buildApp({
        appJsonPath,
        workDir: join(scratch, 'out2'),
        pluginDirs: { 'select-plugin': pluginDir },
      });
      expect(res2.releaseId).toBe(res1.releaseId);

      // Missing exportName referenced in publicPages fails closed with no lock.json
      const badAppJson = join(scratch, 'bad-missing.app.json');
      writeJson(badAppJson, {
        schemaVersion: 1,
        id: 'select-app',
        name: 'Select App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'select-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/guide/missing', exportName: 'doesNotExist' }],
      });
      const badWork = join(scratch, 'out-bad');
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: badAppJson,
            workDir: badWork,
            pluginDirs: { 'select-plugin': pluginDir },
          }),
        /was not found/i,
        'missing exportName in publicPages',
      );
      expect(existsSync(join(badWork, 'lock.json'))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('4. Static HTML/CSS/PNG, path, kind, and dependency constraints reject invalid publicPages with no lock.json written', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z28-reject-'));
    try {
      const origin = 'http://127.0.0.1:43104';
      const validPng = makeSolidRgbaPng(8, 8, [50, 120, 200, 255]);
      const validPngDataUrl = `data:image/png;base64,${validPng.toString('base64')}`;
      const outsideDir = join(scratch, 'outside');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'secret.css'), 'body { color: red; }\n', 'utf8');
      writeFileSync(join(outsideDir, 'secret.html'), '<!doctype html><html><body>secret</body></html>', 'utf8');

      // 4a. Static HTML / CSS / PNG violations on a selected public page
      const htmlBadCases: { label: string; pageHtml: string; extraFiles?: Record<string, string | Buffer>; match: RegExp }[] = [
        {
          label: 'inline <script> tag',
          pageHtml: '<!doctype html><html><body><script>alert(1)</script></body></html>',
          match: /<script>/i,
        },
        {
          label: 'commented <script> tag',
          pageHtml: '<!doctype html><html><body><!-- <script>bad()</script> --></body></html>',
          match: /<script>/i,
        },
        {
          label: 'inline onclick handler',
          pageHtml: '<!doctype html><html><body><button onclick="x()">Go</button></body></html>',
          match: /inline event handler/i,
        },
        {
          label: 'javascript: URL',
          pageHtml: '<!doctype html><html><body><a href="javascript:alert(1)">Bad</a></body></html>',
          match: /forbidden script URL scheme/i,
        },
        {
          label: 'external https stylesheet',
          pageHtml:
            '<!doctype html><html><head><link rel="stylesheet" href="https://cdn.example/a.css"></head><body>Hi</body></html>',
          match: /external resource/i,
        },
        {
          label: 'protocol-relative // external image',
          pageHtml: '<!doctype html><html><body><img src="//cdn.example/a.png" alt="ext"></body></html>',
          match: /external resource/i,
        },
        {
          label: 'external https anchor link',
          pageHtml: '<!doctype html><html><body><a href="https://external.example/docs">Ext</a></body></html>',
          match: /external resource/i,
        },
        {
          label: 'undeclared same-origin route link',
          pageHtml: '<!doctype html><html><body><a href="/guide/undeclared">Nope</a></body></html>',
          match: /escapes the plugin directory|cannot be delivered/i,
        },
        {
          label: 'local relative HTML link',
          pageHtml: '<!doctype html><html><body><a href="other.html">Other</a></body></html>',
          extraFiles: { 'other.html': '<!doctype html><html><body>other</body></html>' },
          match: /cannot be delivered/i,
        },
        {
          label: 'CSS @import inside local stylesheet',
          pageHtml:
            '<!doctype html><html><head><link rel="stylesheet" href="./bad.css"></head><body>Hi</body></html>',
          extraFiles: { 'bad.css': '@import "https://cdn.example/x.css";\n' },
          match: /@import/i,
        },
        {
          label: 'CSS url() inside local stylesheet',
          pageHtml:
            '<!doctype html><html><head><link rel="stylesheet" href="./bad.css"></head><body>Hi</body></html>',
          extraFiles: { 'bad.css': 'body { background: url("./mark.png"); }\n' },
          match: /url\(\.\.\.\)/i,
        },
        {
          label: 'author-handwritten data:image/png URL in source page',
          pageHtml: `<!doctype html><html><body><img src="${validPngDataUrl}" alt="forged"></body></html>`,
          match: /non-local URI scheme|data:/i,
        },
        {
          label: 'unsupported SVG image format',
          pageHtml: '<!doctype html><html><body><img src="./logo.svg" alt="svg"></body></html>',
          extraFiles: { 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
          match: /not a "\.png" file/i,
        },
        {
          label: 'CSS path escape ../outside/secret.css',
          pageHtml:
            '<!doctype html><html><head><link rel="stylesheet" href="../outside/secret.css"></head><body>Hi</body></html>',
          match: /escapes the plugin directory/i,
        },
      ];

      for (const [idx, c] of htmlBadCases.entries()) {
        const caseDir = join(scratch, `case-html-${idx}`);
        const pDir = join(caseDir, 'plugin');
        writeFiles(pDir, {
          'shell.html': '<!doctype html><html><body>Home</body></html>',
          'page.html': c.pageHtml,
          ...(c.extraFiles ?? {}),
        });
        writeJson(join(pDir, 'plugin.json'), {
          schemaVersion: 1,
          id: 'bad-page-plugin',
          version: '1.0.0',
          exports: {
            shell: { kind: 'shell', entry: './shell.html' },
            page: { kind: 'public-detail', entry: './page.html' },
          },
        });
        const appJson = join(caseDir, 'app.json');
        writeJson(appJson, {
          schemaVersion: 1,
          id: 'bad-page-app',
          name: 'Bad Page App',
          environment: 'local',
          domains: [origin],
          plugins: [{ id: 'bad-page-plugin', version: '1.0.0', exports: ['shell'] }],
          publicPages: [{ path: '/guide/start', exportName: 'page' }],
        });
        const outDir = join(caseDir, 'out');
        await expectContractError(
          () => buildApp({ appJsonPath: appJson, workDir: outDir, pluginDirs: { 'bad-page-plugin': pDir } }),
          c.match,
          c.label,
        );
        expect(existsSync(join(outDir, 'lock.json')), `${c.label}: no lock.json`).toBe(false);
      }

      // 4b. Entry symlink escaping pluginDir rejected
      const symCaseDir = join(scratch, 'case-symlink');
      const symPluginDir = join(symCaseDir, 'plugin');
      writeFiles(symPluginDir, {
        'shell.html': '<!doctype html><html><body>Home</body></html>',
      });
      symlinkSync(join(outsideDir, 'secret.html'), join(symPluginDir, 'escape.html'));
      writeJson(join(symPluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'sym-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          page: { kind: 'public-detail', entry: './escape.html' },
        },
      });
      const symApp = join(symCaseDir, 'app.json');
      writeJson(symApp, {
        schemaVersion: 1,
        id: 'sym-app',
        name: 'Sym App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'sym-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/guide/escape', exportName: 'page' }],
      });
      await expectContractError(
        () => buildApp({ appJsonPath: symApp, workDir: join(symCaseDir, 'out'), pluginDirs: { 'sym-plugin': symPluginDir } }),
        /symlink outside the plugin directory/i,
        'symlink escape on publicPage entry',
      );

      // 4c. Invalid, non-canonical, reserved, and duplicate publicPages paths
      const badPaths: { path: unknown; match: RegExp }[] = [
        { path: '', match: /non-empty string/i },
        { path: '/', match: /reserved/i },
        { path: 'guide/start', match: /must start with "\/"/i },
        { path: '/guide/start/', match: /trailing "\/"/i },
        { path: '/guide//start', match: /empty segments/i },
        { path: '/guide/../start', match: /dot-prefixed segments/i },
        { path: '/guide/.hidden', match: /dot-prefixed segments/i },
        { path: '/guide/start?a=1', match: /normalized URL pathname/i },
        { path: '/guide/start#top', match: /normalized URL pathname/i },
        { path: '/guide/%2e%2e/start', match: /normalized URL pathname/i },
        { path: '/detail', match: /reserved/i },
        { path: '/sitemap.xml', match: /reserved/i },
        { path: '/assets/abc.js', match: /reserved/i },
        { path: '/_aiapp/stats', match: /reserved/i },
        { path: '/host/ping', match: /reserved/i },
        { path: '/service/ping', match: /reserved/i },
        { path: '/Guide/start', match: /\^\[a-z0-9-\]\+\$/i },
        { path: '/guide/quick_start', match: /\^\[a-z0-9-\]\+\$/i },
        { path: '/guide/v1.0', match: /\^\[a-z0-9-\]\+\$/i },
      ];
      for (const bp of badPaths) {
        expect(() => validatePublicPagePath(bp.path, 'test.path')).toThrow(ContractError);
        expect(() => validatePublicPagePath(bp.path, 'test.path')).toThrow(bp.match);
      }

      // Duplicate path, duplicate exportName, wrong export kind (client), and non-importable public-detail dep
      const kindDir = join(scratch, 'case-kind');
      const kindPlugin = join(kindDir, 'plugin');
      writeFiles(kindPlugin, {
        'shell.html': '<!doctype html><html><body>Home</body></html>',
        'page.html': '<!doctype html><html><body>Page</body></html>',
        'page2.html': '<!doctype html><html><body>Page 2</body></html>',
        'client.ts': 'export const ok = 1;\n',
        'importer.ts': 'import x from "aiapp:dep/kind-plugin/page"; console.log(x);\n',
      });
      writeJson(join(kindPlugin, 'plugin.json'), {
        schemaVersion: 1,
        id: 'kind-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          page: { kind: 'public-detail', entry: './page.html' },
          page2: { kind: 'public-detail', entry: './page2.html' },
          client: { kind: 'client', entry: './client.ts' },
          importer: {
            kind: 'client',
            entry: './importer.ts',
            dependencies: [{ packageId: 'kind-plugin', version: '1.0.0', exportName: 'page' }],
          },
        },
      });

      const dupPathApp = join(kindDir, 'dup.app.json');
      writeJson(dupPathApp, {
        schemaVersion: 1,
        id: 'dup-app',
        name: 'Dup App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'kind-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [
          { path: '/guide/start', exportName: 'page' },
          { path: '/guide/start', exportName: 'page2' },
        ],
      });
      await expectContractError(
        () => buildApp({ appJsonPath: dupPathApp, workDir: join(kindDir, 'out-dup'), pluginDirs: { 'kind-plugin': kindPlugin } }),
        /duplicate publicPages path/i,
        'duplicate path',
      );

      const dupExportApp = join(kindDir, 'dup-export.app.json');
      writeJson(dupExportApp, {
        schemaVersion: 1,
        id: 'dup-export-app',
        name: 'Dup Export App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'kind-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [
          { path: '/guide/start', exportName: 'page' },
          { path: '/guide/alt', exportName: 'page' },
        ],
      });
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: dupExportApp,
            workDir: join(kindDir, 'out-dup-export'),
            pluginDirs: { 'kind-plugin': kindPlugin },
          }),
        /duplicate publicPages exportName/i,
        'duplicate exportName in publicPages',
      );

      const wrongKindApp = join(kindDir, 'wrong-kind.app.json');
      writeJson(wrongKindApp, {
        schemaVersion: 1,
        id: 'wrong-kind-app',
        name: 'Wrong Kind App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'kind-plugin', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/guide/bad', exportName: 'client' }],
      });
      await expectContractError(
        () => buildApp({ appJsonPath: wrongKindApp, workDir: join(kindDir, 'out-kind'), pluginDirs: { 'kind-plugin': kindPlugin } }),
        /has kind "client", expected "public-detail"/i,
        'non-static kind referenced in publicPages',
      );

      // public-detail export cannot be imported via aiapp:dep/... in a JS bundle
      const pubPage = await buildPackageExport({ pluginDir: kindPlugin, exportName: 'page' });
      await expectContractError(
        () =>
          buildPackageExport({
            pluginDir: kindPlugin,
            exportName: 'importer',
            publishedDeps: [pubPage],
          }),
        /cannot import public-detail export/i,
        'importing public-detail as JS module dependency',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('5. Zero releaseId drift on hello (full, shell-only, views) and public-detail against HEAD 915ba04 baseline', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z28-zero-drift-'));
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
      const views = await buildApp({
        appJsonPath: join(REPO_ROOT, 'examples', 'hello', 'views.app.json'),
        workDir: join(scratch, 'hello-views'),
        pluginDirs: {
          'hello-plugin': join(REPO_ROOT, 'examples', 'hello', 'plugin'),
          'hello-view-host': join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-host'),
          'hello-view-alpha': join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-alpha'),
          'hello-view-beta': join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-beta'),
          'hello-view-broken': join(REPO_ROOT, 'examples', 'hello', 'plugins', 'view-broken'),
        },
      });
      const pubDetail = await buildApp({
        appJsonPath: join(REPO_ROOT, 'examples', 'public-detail', 'app.json'),
        workDir: join(scratch, 'public-detail'),
        pluginDirs: { 'pd-plugin': join(REPO_ROOT, 'examples', 'public-detail', 'plugin') },
      });

      // Exact baselines; the hello-full value moves when the assembled
      // index.html byte format changes (P20: client script SRI integrity
      // attribute), the client-less builds pin their own bytes.
      expect(full.releaseId).toBe(
        'sha256:42cd078ef3e1a66af896726f6a290e0159dddf3cf4776ba6313dceaea8768569',
      );
      expect(shellOnly.releaseId).toBe(
        'sha256:98d47e1d89ff96ee9f4971f11cf4d4067925099c084c52b1b9e1b07d9b46a2e2',
      );
      expect(views.releaseId).toBe(
        'sha256:0cfd0cffe5ecb0350958398e20015a66bd970e94d41b5c046b5541fc56012128',
      );
      expect(pubDetail.releaseId).toBe(
        'sha256:6c5cad84e1c7068162aeee0cc1c77e462eca32cfdcd2385caab0be0ae65f4a8e',
      );

      for (const res of [full, shellOnly, views, pubDetail]) {
        expect(res.lock.publicPages).toBeUndefined();
        expect(res.lock.artifacts.some((a) => (a.role as string).startsWith('public-page:'))).toBe(
          false,
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('6. Cross-path determinism and 1-byte sensitivity across HTML, CSS, and PNG inputs', async () => {
    const rootA = mkdtempSync(join(tmpdir(), 'z28-det-a-'));
    const rootB = mkdtempSync(join(tmpdir(), 'z28-det-b-'));
    try {
      const origin = 'http://127.0.0.1:43106';
      const iconPng = makeSolidRgbaPng(12, 12, [90, 140, 210, 255]);
      const files: Record<string, string | Buffer> = {
        'shell.html':
          '<!doctype html><html><body><a href="/guide/start">Start</a></body></html>',
        'start.html': [
          '<!doctype html>',
          '<html><head><link rel="stylesheet" href="./guide.css"></head>',
          '<body><img src="./icon.png" alt="Icon" width="12" height="12"><p>Hello Guide</p></body></html>',
        ].join('\n'),
        'guide.css': 'p { color: #2b6cb0; }\n',
        'icon.png': iconPng,
      };
      const manifest = {
        schemaVersion: 1,
        id: 'det-guide',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          start: { kind: 'public-detail', entry: './start.html' },
        },
      };
      const appDecl = {
        schemaVersion: 1,
        id: 'det-guide-app',
        name: 'Det Guide App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'det-guide', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/guide/start', exportName: 'start' }],
      };

      const pluginA = join(rootA, 'nested-a', 'plugin');
      const pluginB = join(rootB, 'other-dir-b', 'plugin');
      writeFiles(pluginA, files);
      writeFiles(pluginB, files);
      writeJson(join(pluginA, 'plugin.json'), manifest);
      writeJson(join(pluginB, 'plugin.json'), manifest);
      const appA = join(rootA, 'app.json');
      const appB = join(rootB, 'app.json');
      writeJson(appA, appDecl);
      writeJson(appB, appDecl);

      const resA = await buildApp({
        appJsonPath: appA,
        workDir: join(rootA, 'out'),
        pluginDirs: { 'det-guide': pluginA },
      });
      const resB = await buildApp({
        appJsonPath: appB,
        workDir: join(rootB, 'out'),
        pluginDirs: { 'det-guide': pluginB },
      });

      expect(resA.releaseId).toBe(resB.releaseId);
      expect(resA.lock).toEqual(resB.lock);

      // 1-byte CSS mutation -> releaseId and artifactDigest MUST change
      writeFileSync(join(pluginB, 'guide.css'), 'p { color: #2b6cb1; }\n', 'utf8');
      const resCss = await buildApp({
        appJsonPath: appB,
        workDir: join(rootB, 'out-css'),
        pluginDirs: { 'det-guide': pluginB },
      });
      expect(resCss.releaseId).not.toBe(resB.releaseId);
      expect(resCss.lock.publicPages![0]!.artifactDigest).not.toBe(
        resB.lock.publicPages![0]!.artifactDigest,
      );

      // 1-byte PNG mutation -> releaseId and artifactDigest MUST change again
      writeFileSync(join(pluginB, 'icon.png'), makeSolidRgbaPng(12, 12, [91, 140, 210, 255]));
      const resPng = await buildApp({
        appJsonPath: appB,
        workDir: join(rootB, 'out-png'),
        pluginDirs: { 'det-guide': pluginB },
      });
      expect(resPng.releaseId).not.toBe(resCss.releaseId);
      expect(resPng.lock.publicPages![0]!.artifactDigest).not.toBe(
        resCss.lock.publicPages![0]!.artifactDigest,
      );
    } finally {
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });

  test('7. Closed-source buildPackageExport publicPages reassembly after source deletion + unambiguous source/export/package distinction', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z28-closed-source-'));
    try {
      const origin = 'http://127.0.0.1:43107';
      const brandPng = makeSolidRgbaPng(24, 24, [15, 110, 190, 255]);
      const brandPngV2 = makeSolidRgbaPng(24, 24, [15, 175, 110, 255]);
      const providerDir = join(scratch, 'provider-src');
      const rawStartSource = [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <link rel="icon" type="image/png" sizes="24x24" href="./brand.png">',
        '  <link rel="stylesheet" href="./guide.css">',
        '</head>',
        '<body>',
        '  <img src="./brand.png" alt="Vendor Brand" width="24" height="24" class="logo">',
        '  <a href="/">Home</a> <a href="/guide/faq">FAQ</a>',
        '  <h1>Closed Guide Start</h1>',
        '</body>',
        '</html>',
      ].join('\n');

      writeFiles(providerDir, {
        'shell.html': '<!doctype html><html><body><a href="/guide/start">Start</a></body></html>',
        'plain-shell.html': '<!doctype html><html><body>Plain Shell</body></html>',
        'start.html': rawStartSource,
        'faq.html':
          '<!doctype html><html><head><link rel="stylesheet" href="./guide.css"></head><body><h1>Closed FAQ</h1></body></html>',
        'plain-detail.html': '<!doctype html><html><body><h1>Closed Plain Detail</h1></body></html>',
        'unused.html': '<!doctype html><html><body><h1>Unused Closed Page</h1></body></html>',
        'guide.css': 'h1 { color: #0f6ebe; }\n',
        'brand.png': brandPng,
      });
      writeJson(join(providerDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'vendor-guide-pkg',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          plainShell: { kind: 'shell', entry: './plain-shell.html' },
          start: { kind: 'public-detail', entry: './start.html' },
          faq: { kind: 'public-detail', entry: './faq.html' },
          plainDetail: { kind: 'public-detail', entry: './plain-detail.html' },
          unused: { kind: 'public-detail', entry: './unused.html' },
        },
      });

      // Unambiguous source vs export distinction:
      // 1. Author source has NO exported-shell-png marker and NO data URL.
      expect(hasExportedShellPngMarker(rawStartSource)).toBe(false);
      expect(rawStartSource).not.toContain('data:image/png;base64,');

      // 2. buildPackageExport emits marker + inlined PNG/CSS for PNG-bearing page,
      //    NO marker for CSS-only or plain exports, and reflects PNG byte changes in digest.
      const pubShell = await buildPackageExport({
        pluginDir: providerDir,
        exportName: 'shell',
        allowedNavigationPaths: ['/', '/guide/start'],
      });
      const pubPlainShell = await buildPackageExport({
        pluginDir: providerDir,
        exportName: 'plainShell',
      });
      const pubStartV1 = await buildPackageExport({
        pluginDir: providerDir,
        exportName: 'start',
        allowedNavigationPaths: ['/', '/guide/faq'],
      });
      const pubStartV1Html = pubStartV1.bytes.toString('utf8');
      expect(hasExportedShellPngMarker(pubStartV1Html)).toBe(true);
      expect(pubStartV1Html).toContain(`data:image/png;base64,${brandPng.toString('base64')}`);
      expect(pubStartV1Html).toContain('<style>h1 { color: #0f6ebe; }\n</style>');

      writeFileSync(join(providerDir, 'brand.png'), brandPngV2);
      const pubStartV2 = await buildPackageExport({
        pluginDir: providerDir,
        exportName: 'start',
        allowedNavigationPaths: ['/', '/guide/faq'],
      });
      expect(pubStartV2.artifactDigest).not.toBe(pubStartV1.artifactDigest);

      const pubFaq = await buildPackageExport({ pluginDir: providerDir, exportName: 'faq' });
      expect(hasExportedShellPngMarker(pubFaq.bytes.toString('utf8'))).toBe(false);
      expect(pubFaq.bytes.toString('utf8')).toContain('<style>h1 { color: #0f6ebe; }\n</style>');

      const pubPlain = await buildPackageExport({
        pluginDir: providerDir,
        exportName: 'plainDetail',
      });
      expect(hasExportedShellPngMarker(pubPlain.bytes.toString('utf8'))).toBe(false);
      expect(pubPlain.bytes.toString('utf8')).toBe(
        '<!doctype html><html><body><h1>Closed Plain Detail</h1></body></html>',
      );

      const pubUnused = await buildPackageExport({ pluginDir: providerDir, exportName: 'unused' });

      // 3. Physically DELETE provider source directory before consumer assembly!
      rmSync(providerDir, { recursive: true, force: true });
      expect(existsSync(providerDir)).toBe(false);

      // 4. Consumer reassembles purely from closed-source publishedExports (`pluginDirs: {}`, `plugins: []`).
      //    Includes pubUnused in publishedExports pool -> MUST produce zero placeholder.
      //    Also references `plainDetail` in BOTH `public-detail` slot and `publicPages` -> identical digest.
      const consumerAppJson = join(scratch, 'consumer.app.json');
      writeJson(consumerAppJson, {
        schemaVersion: 1,
        id: 'consumer-guide-app',
        name: 'Consumer Guide App',
        environment: 'local',
        domains: [origin],
        plugins: [],
        assembledExports: [
          { packageId: 'vendor-guide-pkg', version: '1.0.0', exportName: 'shell', asRole: 'shell' },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'plainDetail',
            asRole: 'public-detail',
          },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'start',
            asRole: 'public-page',
          },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'faq',
            asRole: 'public-page',
          },
        ],
        publicPages: [
          { path: '/guide/start', exportName: 'start' },
          { path: '/guide/faq', exportName: 'faq' },
          { path: '/guide/detail-copy', exportName: 'plainDetail' },
        ],
      });

      const consumerWork = join(scratch, 'consumer-out');
      const consumerRes = await buildApp({
        appJsonPath: consumerAppJson,
        workDir: consumerWork,
        pluginDirs: {},
        publishedExports: [pubShell, pubStartV2, pubFaq, pubPlain, pubUnused],
      });

      expect(consumerRes.lock.artifacts.map((a) => a.role)).toEqual([
        'shell-source',
        'index-html',
        'public-detail',
        'public-page:/guide/start',
        'public-page:/guide/faq',
        'public-page:/guide/detail-copy',
      ]);
      expect(consumerRes.lock.publicPages).toEqual([
        { path: '/guide/start', artifactDigest: pubStartV2.artifactDigest },
        { path: '/guide/faq', artifactDigest: pubFaq.artifactDigest },
        { path: '/guide/detail-copy', artifactDigest: pubPlain.artifactDigest },
      ]);
      const closedDetailRec = consumerRes.lock.artifacts.find(
        (a) => (a.role as string) === 'public-detail',
      )!;
      const closedDetailCopyRec = consumerRes.lock.artifacts.find(
        (a) => a.role === publicPageArtifactRole('/guide/detail-copy'),
      )!;
      expect(closedDetailRec.digest).toBe(pubPlain.artifactDigest);
      expect(closedDetailCopyRec.digest).toBe(closedDetailRec.digest);

      // Unused published export produced ZERO placeholder in artifacts, publicPages, or exportDeps
      expect(consumerRes.lock.exportDeps!.some((d) => d.exportName === 'unused')).toBe(false);

      // Written artifact bytes match pubStartV2 byte-for-byte
      const writtenStart = readFileSync(
        join(consumerWork, 'artifacts', stripDigestPrefix(pubStartV2.artifactDigest)),
      );
      expect(writtenStart.equals(pubStartV2.bytes)).toBe(true);

      // 5. Feeding closed-source PNG export bytes back as a local source file is strictly REJECTED
      const fakeSourceDir = join(scratch, 'fake-source');
      writeFiles(fakeSourceDir, {
        'shell.html': '<!doctype html><html><body>Home</body></html>',
        'start.html': pubStartV2.bytes,
      });
      writeJson(join(fakeSourceDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'fake-source-pkg',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          start: { kind: 'public-detail', entry: './start.html' },
        },
      });
      const fakeSourceApp = join(scratch, 'fake-source.app.json');
      writeJson(fakeSourceApp, {
        schemaVersion: 1,
        id: 'fake-source-app',
        name: 'Fake Source App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'fake-source-pkg', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/guide/start', exportName: 'start' }],
      });
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: fakeSourceApp,
            workDir: join(scratch, 'fake-source-out'),
            pluginDirs: { 'fake-source-pkg': fakeSourceDir },
          }),
        /must not contain an exported-shell-png marker/i,
        'feeding closed-source export back as local source',
      );

      // 6. Tampered closed-source export (stripped marker, un-inlined local CSS, or injected script) is REJECTED
      const makeForgedPub = (html: string): PublishedExportInput => {
        const buf = Buffer.from(html, 'utf8');
        return {
          sourceKind: 'local',
          packageId: 'vendor-guide-pkg',
          version: '1.0.0',
          exportName: 'start',
          exportKind: 'public-detail',
          interfaceVersion: null,
          artifactDigest: digestOf(buf),
          mediaType: 'text/html',
          byteSize: buf.byteLength,
          dependencies: [],
          bytes: buf,
        };
      };
      const forgedCases: { label: string; html: string; match: RegExp }[] = [
        {
          label: 'unmarked data:image/png in closed-source export',
          html: `<!doctype html><html><body><img src="data:image/png;base64,${brandPngV2.toString('base64')}" alt="forged"></body></html>`,
          match: /without a valid buildPackageExport exported-shell-png marker/i,
        },
        {
          label: 'un-inlined local stylesheet in closed-source export',
          html: '<!doctype html><html><head><link rel="stylesheet" href="./guide.css"></head><body>Hi</body></html>',
          match: /cannot be delivered in an assembled shell export/i,
        },
        {
          label: 'injected <script> in closed-source export',
          html: '<!doctype html><html><body><script>evil()</script></body></html>',
          match: /<script>/i,
        },
        {
          label: 'dangling navigation link to route omitted by consumer',
          html: '<!doctype html><html><body><a href="/guide/not-selected-by-consumer">Link</a></body></html>',
          match: /cannot be delivered/i,
        },
      ];
      const singlePageConsumer = join(scratch, 'single-consumer.app.json');
      writeJson(singlePageConsumer, {
        schemaVersion: 1,
        id: 'single-consumer',
        name: 'Single Consumer',
        environment: 'local',
        domains: [origin],
        plugins: [],
        assembledExports: [
          { packageId: 'vendor-guide-pkg', version: '1.0.0', exportName: 'shell', asRole: 'shell' },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'start',
            asRole: 'public-page',
          },
        ],
        publicPages: [{ path: '/guide/start', exportName: 'start' }],
      });
      for (const fc of forgedCases) {
        await expectContractError(
          () =>
            buildApp({
              appJsonPath: singlePageConsumer,
              workDir: join(scratch, 'forged-out'),
              pluginDirs: {},
              publishedExports: [pubShell, makeForgedPub(fc.html)],
            }),
          fc.match,
          fc.label,
        );
      }

      // 7. PNG-bearing closed-source export rejected on verbatim asRole:"public-detail" slot
      const pngOnDetailApp = join(scratch, 'png-on-detail.app.json');
      writeJson(pngOnDetailApp, {
        schemaVersion: 1,
        id: 'png-on-detail',
        name: 'PNG on Detail',
        environment: 'local',
        domains: [origin],
        plugins: [],
        assembledExports: [
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'plainShell',
            asRole: 'shell',
          },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'start',
            asRole: 'public-detail',
          },
        ],
      });
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: pngOnDetailApp,
            workDir: join(scratch, 'png-on-detail-out'),
            pluginDirs: {},
            publishedExports: [pubPlainShell, pubStartV2],
          }),
        /exported-shell-png marker.*verbatim public-detail slot/i,
        'PNG-bearing closed-source export on verbatim public-detail slot',
      );

      // 8. Ambiguity between local plugin and closed-source assembledExport with same exportName
      //    is rejected fail-closed; distinct exportNames from local + closed-source coexist cleanly!
      const localPluginDir = join(scratch, 'local-pkg');
      writeFiles(localPluginDir, {
        'shell.html': '<!doctype html><html><body>Local Shell</body></html>',
        'faq.html': '<!doctype html><html><body><h1>Local FAQ</h1></body></html>',
        'local-notes.html': '<!doctype html><html><body><h1>Local Notes</h1></body></html>',
      });
      writeJson(join(localPluginDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'local-guide-pkg',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          faq: { kind: 'public-detail', entry: './faq.html' },
          localNotes: { kind: 'public-detail', entry: './local-notes.html' },
        },
      });

      const ambiguousApp = join(scratch, 'ambiguous.app.json');
      writeJson(ambiguousApp, {
        schemaVersion: 1,
        id: 'ambiguous-app',
        name: 'Ambiguous App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'local-guide-pkg', version: '1.0.0', exports: ['shell'] }],
        assembledExports: [
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'faq',
            asRole: 'public-page',
          },
        ],
        publicPages: [{ path: '/guide/faq', exportName: 'faq' }],
      });
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: ambiguousApp,
            workDir: join(scratch, 'ambiguous-out'),
            pluginDirs: { 'local-guide-pkg': localPluginDir },
            publishedExports: [pubFaq],
          }),
        /ambiguous between local plugins.*and assembledExports/i,
        'ambiguous exportName across local plugin and assembledExport',
      );

      // Distinct exportNames (local `localNotes` + closed-source `faq`, no colliding export name) coexist cleanly!
      const localCleanDir = join(scratch, 'local-clean-pkg');
      writeFiles(localCleanDir, {
        'shell.html': '<!doctype html><html><body>Local Clean Shell</body></html>',
        'local-notes.html': '<!doctype html><html><body><h1>Local Notes</h1></body></html>',
      });
      writeJson(join(localCleanDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'local-clean-pkg',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          localNotes: { kind: 'public-detail', entry: './local-notes.html' },
        },
      });
      const mixedApp = join(scratch, 'mixed.app.json');
      writeJson(mixedApp, {
        schemaVersion: 1,
        id: 'mixed-app',
        name: 'Mixed App',
        environment: 'local',
        domains: [origin],
        plugins: [{ id: 'local-clean-pkg', version: '1.0.0', exports: ['shell'] }],
        assembledExports: [
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'faq',
            asRole: 'public-page',
          },
        ],
        publicPages: [
          { path: '/guide/local-notes', exportName: 'localNotes' },
          { path: '/guide/vendor-faq', exportName: 'faq' },
        ],
      });
      const mixedRes = await buildApp({
        appJsonPath: mixedApp,
        workDir: join(scratch, 'mixed-out'),
        pluginDirs: { 'local-clean-pkg': localCleanDir },
        publishedExports: [pubFaq],
      });
      expect(mixedRes.lock.publicPages).toEqual([
        {
          path: '/guide/local-notes',
          artifactDigest: digestOf(readFileSync(join(localCleanDir, 'local-notes.html'))),
        },
        {
          path: '/guide/vendor-faq',
          artifactDigest: pubFaq.artifactDigest,
        },
      ]);

      // 9. Unreferenced assembled asRole:"public-page" fails closed (no silent orphan)
      const orphanAssembledApp = join(scratch, 'orphan-assembled.app.json');
      writeJson(orphanAssembledApp, {
        schemaVersion: 1,
        id: 'orphan-assembled',
        name: 'Orphan Assembled',
        environment: 'local',
        domains: [origin],
        plugins: [],
        assembledExports: [
          { packageId: 'vendor-guide-pkg', version: '1.0.0', exportName: 'shell', asRole: 'shell' },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'start',
            asRole: 'public-page',
          },
          {
            packageId: 'vendor-guide-pkg',
            version: '1.0.0',
            exportName: 'faq',
            asRole: 'public-page',
          },
        ],
        publicPages: [{ path: '/guide/start', exportName: 'start' }],
      });
      await expectContractError(
        () =>
          buildApp({
            appJsonPath: orphanAssembledApp,
            workDir: join(scratch, 'orphan-assembled-out'),
            pluginDirs: {},
            publishedExports: [pubShell, pubStartV2, pubFaq],
          }),
        /assembled public-page export "faq".*not referenced by any entry in app\.publicPages/i,
        'unreferenced assembled public-page export',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
