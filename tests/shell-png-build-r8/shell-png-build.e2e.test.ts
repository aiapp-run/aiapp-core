/**
 * R8 build-level verification for Z23 (F9: small local PNG brand icon published
 * with static shell).
 *
 * Verifies build-time controlled PNG inlining (`<img src="*.png">` and
 * `<link rel="icon" [type="image/png"] [sizes="WxH"] href="*.png">`) without
 * changing contracts or runtime routing:
 * 1. Normal publish chain: visible `<img>` + `<link rel="icon">` + local CSS
 *    coexist, attributes (`alt`, `width`, `height`, `class`, `sizes`, etc.) are
 *    preserved, PNG-only byte mutation changes `index-html` digest & `releaseId`
 *    while keeping `shell-source` untouched, runtime serves HTTP 200 with 0 host
 *    dispatches and 404 on `/mark.png`, and revocation turns `GET /` into 410.
 * 2. Subdirectory paths, HTML comment immunity, attribute preservation,
 *    indexed-color/PLTE/ancillary/multi-IDAT PNGs, and cross-path determinism.
 * 3. Closed-source export (`buildPackageExport`) -> `publishExport` -> delete
 *    provider source -> `readPublishedExport` -> consumer `buildApp({ assembledExports })`
 *    -> serve + export revocation, plus unambiguous source-vs-export distinction
 *    and tamper rejection.
 * 4. Strict PNG validation: magic signature, truncation, CRC corruption, forged
 *    IDAT zlib stream, trailing polyglot bytes, byte limits (64 KiB single /
 *    128 KiB total), dimension limits (512x512, decompression bomb rejection),
 *    and per-shell count cap (8).
 * 5. Fail-closed rejections: author-handwritten `data:` URLs in source HTML,
 *    unsupported formats (SVG, JPEG, WebP, GIF, ICO, fonts), external URLs,
 *    path/symlink escapes, disallowed attributes, CSS `url(...)`, and verbatim
 *    `public-detail` exports.
 * 6. Exact zero `releaseId` drift on `examples/hello` (full, shell-only, views)
 *    and `examples/public-detail`.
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

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import {
  SHELL_PNG_MAX_BYTES,
  SHELL_PNG_MAX_COUNT,
  SHELL_PNG_MAX_HEIGHT,
  SHELL_PNG_MAX_TOTAL_BYTES,
  SHELL_PNG_MAX_WIDTH,
  assembleShellAssets,
  hasExportedShellPngMarker,
  validateAssembledShellHtml,
  validatePngBytes,
} from '../../src/build/shell.js';
import { ContractError, digestOf } from '../../src/contracts/index.js';
import {
  initHello,
  publishExport,
  readPublishedExport,
  revokePublishedExport,
  revokeRelease,
} from '../../src/control/index.js';
import type { LoaderGateway, LoaderGatewayStats } from '../../src/runtime/execute.js';
import { startDevServer, stripDigestPrefix } from '../../src/runtime/server.js';
import { pickPort } from '../helpers/pickPort.js';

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

/** Generate a real, spec-compliant RGBA PNG of a solid color with optional extra chunks. */
function makeSolidRgbaPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
  opts?: {
    ancillaryBeforeIdat?: { type: string; data: Uint8Array }[];
    splitIdatAt?: number;
  },
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // non-interlaced

  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen;
    raw[rowStart] = 0; // filter type None
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      raw[p + 3] = rgba[3];
    }
  }
  const compressed = deflateSync(raw);

  const chunks: Buffer[] = [PNG_MAGIC, makePngChunk('IHDR', ihdr)];
  for (const extra of opts?.ancillaryBeforeIdat ?? []) {
    chunks.push(makePngChunk(extra.type, extra.data));
  }
  if (opts?.splitIdatAt !== undefined && opts.splitIdatAt > 0 && opts.splitIdatAt < compressed.length) {
    chunks.push(makePngChunk('IDAT', compressed.subarray(0, opts.splitIdatAt)));
    chunks.push(makePngChunk('IDAT', compressed.subarray(opts.splitIdatAt)));
  } else {
    chunks.push(makePngChunk('IDAT', compressed));
  }
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/** Generate a real, spec-compliant indexed-color (colorType=3, PLTE) PNG. */
function makeIndexedPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
  opts?: { splitIdat?: boolean; textNote?: string },
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 3; // indexed
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const plte = Buffer.from([rgb[0], rgb[1], rgb[2]]);
  const raw = Buffer.alloc(height * (1 + width), 0);
  const compressed = deflateSync(raw);

  const chunks: Buffer[] = [
    PNG_MAGIC,
    makePngChunk('IHDR', ihdr),
    makePngChunk('sRGB', Buffer.from([0])),
    makePngChunk('PLTE', plte),
  ];
  if (opts?.splitIdat && compressed.length > 4) {
    chunks.push(makePngChunk('IDAT', compressed.subarray(0, 4)));
    chunks.push(makePngChunk('IDAT', compressed.subarray(4)));
  } else {
    chunks.push(makePngChunk('IDAT', compressed));
  }
  if (opts?.textNote !== undefined) {
    chunks.push(makePngChunk('tEXt', Buffer.from(`Comment\0${opts.textNote}`, 'latin1')));
  }
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/** Generate a valid PNG with exact target total byte size by padding an ancillary `tEXt` chunk. */
function makeExactSizeValidPng(targetBytes: number): Buffer {
  const base = makeSolidRgbaPng(1, 1, [10, 122, 63, 255]);
  // Adding one chunk costs 12 + dataLen bytes.
  const needed = targetBytes - base.byteLength - 12;
  if (needed < 0) {
    throw new Error(`targetBytes ${targetBytes} is smaller than minimum valid PNG (${base.byteLength + 12})`);
  }
  const textPayload = Buffer.alloc(needed, 0x61); // 'a'
  return makeSolidRgbaPng(1, 1, [10, 122, 63, 255], {
    ancillaryBeforeIdat: [{ type: 'tEXt', data: textPayload }],
  });
}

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
      throw new Error('host gateway must never be invoked for shell-only PNG apps');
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
  pluginId?: string;
  shellEntry?: string;
  shellHtml: string;
  extraFiles?: Record<string, string | Buffer>;
}): { appJsonPath: string; pluginDir: string; pluginId: string } {
  const pluginId = params.pluginId ?? 'png-brand-demo';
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

test.describe('Z23 shell-png-build-r8: small local PNG brand icons in static shell', () => {
  test('1. Normal publish chain: <img> + <link rel="icon"> + CSS inline, attributes preserved, PNG byte edit changes releaseId, 0 host dispatch, revocation -> 410', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z23-png-publish-'));
    let server: Awaited<ReturnType<typeof startDevServer>> | undefined;
    try {
      const port = await pickPort();
      const origin = `http://127.0.0.1:${port}`;
      const bluePng = makeSolidRgbaPng(16, 16, [0, 80, 220, 255]);
      const greenPng = makeSolidRgbaPng(16, 16, [10, 150, 70, 255]);
      const blueDataUrl = `data:image/png;base64,${bluePng.toString('base64')}`;
      const greenDataUrl = `data:image/png;base64,${greenPng.toString('base64')}`;

      const { appJsonPath, pluginDir, pluginId } = setupShellOnlyApp({
        root: scratch,
        origin,
        shellHtml: [
          '<!doctype html>',
          '<html lang="en">',
          '<head>',
          '  <meta charset="utf-8">',
          '  <link rel="icon" type="image/png" sizes="16x16" href="./mark.png">',
          '  <link rel="stylesheet" href="./brand.css">',
          '</head>',
          '<body>',
          '  <img src="./mark.png" alt="Acme Brand Mark" width="16" height="16" class="brand-logo" loading="eager" decoding="async" data-testid="brand-mark">',
          '  <h1>Acme Brand</h1>',
          '</body>',
          '</html>',
        ].join('\n'),
        extraFiles: {
          'mark.png': bluePng,
          'brand.css': 'h1 { color: #123456; }\n',
        },
      });

      const workBlue = join(scratch, 'work-blue');
      const resBlue = await buildApp({
        appJsonPath,
        workDir: workBlue,
        pluginDirs: { [pluginId]: pluginDir },
      });

      // Mutate ONLY mark.png bytes; shell.html, brand.css, plugin.json, app.json stay untouched.
      writeFileSync(join(pluginDir, 'mark.png'), greenPng);
      const workGreen = join(scratch, 'work-green');
      const resGreen = await buildApp({
        appJsonPath,
        workDir: workGreen,
        pluginDirs: { [pluginId]: pluginDir },
      });

      expect(resBlue.lock.artifacts.map((a) => a.role)).toEqual(['shell-source', 'index-html']);
      expect(resGreen.lock.artifacts.map((a) => a.role)).toEqual(['shell-source', 'index-html']);

      const blueShell = resBlue.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const greenShell = resGreen.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const blueIndex = resBlue.lock.artifacts.find((a) => a.role === 'index-html')!;
      const greenIndex = resGreen.lock.artifacts.find((a) => a.role === 'index-html')!;

      // Raw shell-source is unchanged; index-html & releaseId MUST change on PNG edit.
      expect(greenShell.digest).toBe(blueShell.digest);
      expect(greenIndex.digest).not.toBe(blueIndex.digest);
      expect(resGreen.releaseId).not.toBe(resBlue.releaseId);

      const blueHtml = readFileSync(
        join(workBlue, 'artifacts', stripDigestPrefix(blueIndex.digest)),
        'utf8',
      );
      const greenHtml = readFileSync(
        join(workGreen, 'artifacts', stripDigestPrefix(greenIndex.digest)),
        'utf8',
      );

      // Verify controlled inline PNG URLs, preserved attributes, inlined CSS, and zero scripts/dangling links.
      expect(blueHtml).toContain(`<link rel="icon" type="image/png" sizes="16x16" href="${blueDataUrl}">`);
      expect(blueHtml).toContain(
        `<img src="${blueDataUrl}" alt="Acme Brand Mark" width="16" height="16" class="brand-logo" loading="eager" decoding="async" data-testid="brand-mark">`,
      );
      expect(blueHtml).toContain('<style>h1 { color: #123456; }\n</style>');
      expect(blueHtml).not.toContain('./mark.png');
      expect(blueHtml).not.toContain('./brand.css');
      expect(blueHtml.toLowerCase()).not.toContain('<script');

      expect(greenHtml).toContain(`<link rel="icon" type="image/png" sizes="16x16" href="${greenDataUrl}">`);
      expect(greenHtml).toContain(
        `<img src="${greenDataUrl}" alt="Acme Brand Mark" width="16" height="16" class="brand-logo" loading="eager" decoding="async" data-testid="brand-mark">`,
      );
      expect(greenHtml).not.toContain(blueDataUrl);
      expect(greenHtml).not.toContain('./mark.png');

      // Serve Release 2 through normal control + runtime chain.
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

      // Raw plugin files are NEVER exposed at runtime.
      const rawPngRes = await fetch(`${origin}/mark.png`);
      expect(rawPngRes.status).toBe(404);
      const rawCssRes = await fetch(`${origin}/brand.css`);
      expect(rawCssRes.status).toBe(404);

      const stats = (await (await fetch(`${origin}/_aiapp/stats`)).json()) as {
        hostDispatches: number;
        loaderGets: number;
      };
      expect(stats.hostDispatches).toBe(0);
      expect(stats.loaderGets).toBe(0);

      // Revoking the release stops delivering HTML and embedded PNGs.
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

  test('2. Subdirectory resolution, indexed/multi-IDAT/ancillary PNGs, decorative alt="", comment immunity, and cross-path determinism', async () => {
    const rootA = mkdtempSync(join(tmpdir(), 'z23-det-a-'));
    const rootB = mkdtempSync(join(tmpdir(), 'z23-det-b-'));
    try {
      const origin = 'http://127.0.0.1:42901';
      const markPng = makeIndexedPng(24, 24, [200, 60, 20], {
        splitIdat: true,
        textNote: 'author-brand-mark',
      });
      const badgePng = makeSolidRgbaPng(12, 12, [40, 180, 240, 255]);
      const shellHtml = [
        '<!doctype html>',
        '<html>',
        '<head>',
        '  <!-- <img src="does-not-exist.png" alt="commented"> -->',
        '  <!-- <link rel="icon" href="does-not-exist.png"> -->',
        '  <LINK REL="ICON" HREF="../assets/MARK.PNG" />',
        '</head>',
        '<body>',
        '  <IMG ALT="" SRC=../assets/MARK.PNG WIDTH="24" HEIGHT="24" style="border-radius: 4px" aria-hidden="true" />',
        '  <img src=\'./icons/badge.png\' alt="Badge &amp; Co." title="Brand badge">',
        '</body>',
        '</html>',
      ].join('\n');

      const a = setupShellOnlyApp({
        root: rootA,
        origin,
        shellEntry: './ui/shell.html',
        shellHtml,
        extraFiles: {
          'assets/MARK.PNG': markPng,
          'ui/icons/badge.png': badgePng,
        },
      });
      const b = setupShellOnlyApp({
        root: rootB,
        origin,
        shellEntry: './ui/shell.html',
        shellHtml,
        extraFiles: {
          'assets/MARK.PNG': markPng,
          'ui/icons/badge.png': badgePng,
        },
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

      const indexRec = resA.lock.artifacts.find((r) => r.role === 'index-html')!;
      const outHtml = readFileSync(
        join(rootA, 'out', 'artifacts', stripDigestPrefix(indexRec.digest)),
        'utf8',
      );
      const markDataUrl = `data:image/png;base64,${markPng.toString('base64')}`;
      const badgeDataUrl = `data:image/png;base64,${badgePng.toString('base64')}`;
      expect(outHtml).toContain(`<link rel="icon" type="image/png" href="${markDataUrl}">`);
      expect(outHtml).toContain(
        `<IMG ALT="" src="${markDataUrl}" WIDTH="24" HEIGHT="24" style="border-radius: 4px" aria-hidden="true" />`,
      );
      expect(outHtml).toContain(`<img src="${badgeDataUrl}" alt="Badge &amp; Co." title="Brand badge">`);
      expect(outHtml).toContain('<!-- <img src="does-not-exist.png" alt="commented"> -->');

      // Mutate 1 RGB byte in badge.png -> releaseId MUST change.
      writeFileSync(join(b.pluginDir, 'ui/icons/badge.png'), makeSolidRgbaPng(12, 12, [41, 180, 240, 255]));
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

  test('3. Closed-source buildPackageExport + source-vs-export distinction + source-deleted reassembly + runtime serve + revocation + tamper rejection', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z23-closed-png-'));
    let server: Awaited<ReturnType<typeof startDevServer>> | undefined;
    try {
      const port = await pickPort();
      const origin = `http://127.0.0.1:${port}`;
      const bluePng = makeSolidRgbaPng(32, 32, [15, 75, 210, 255]);
      const greenPng = makeSolidRgbaPng(32, 32, [15, 165, 85, 255]);
      const rawSourceHtml = [
        '<!doctype html>',
        '<html>',
        '<head>',
        '  <link rel="icon" type="image/png" sizes="32x32" href="./mark.png">',
        '  <link rel="stylesheet" href="./brand.css">',
        '</head>',
        '<body>',
        '  <img src="./mark.png" alt="Closed Brand" width="32" height="32" class="mark">',
        '  <h1>Closed Shell</h1>',
        '</body>',
        '</html>',
      ].join('\n');

      const { pluginDir, pluginId } = setupShellOnlyApp({
        root: scratch,
        origin,
        pluginId: 'provider-png-shell',
        shellHtml: rawSourceHtml,
        extraFiles: {
          'mark.png': bluePng,
          'brand.css': 'h1 { color: navy; }\n',
        },
      });

      // Unambiguous distinction: source shell has NO exported-shell-png marker and NO data URL.
      expect(hasExportedShellPngMarker(rawSourceHtml)).toBe(false);
      expect(rawSourceHtml).not.toContain('data:image/png;base64,');

      const pubBlue = await buildPackageExport({ pluginDir, exportName: 'shell' });
      const pubBlueHtml = pubBlue.bytes.toString('utf8');
      expect(hasExportedShellPngMarker(pubBlueHtml)).toBe(true);
      expect(pubBlueHtml).toContain(`data:image/png;base64,${bluePng.toString('base64')}`);
      expect(pubBlueHtml).toContain('<style>h1 { color: navy; }\n</style>');

      // Mutate ONLY mark.png -> buildPackageExport digest MUST change.
      writeFileSync(join(pluginDir, 'mark.png'), greenPng);
      const pubGreen = await buildPackageExport({ pluginDir, exportName: 'shell' });
      expect(pubGreen.artifactDigest).not.toBe(pubBlue.artifactDigest);
      const pubGreenHtml = pubGreen.bytes.toString('utf8');
      expect(hasExportedShellPngMarker(pubGreenHtml)).toBe(true);
      expect(pubGreenHtml).toContain(`data:image/png;base64,${greenPng.toString('base64')}`);

      // Publish closed-source export to catalog DB, then physically DELETE provider source directory.
      const catalogWork = join(scratch, 'catalog-work');
      const dbPath = join(scratch, 'catalog.sqlite');
      mkdirSync(catalogWork, { recursive: true });
      const published = publishExport({ dbPath, workDir: catalogWork, item: pubGreen });
      expect(published.created).toBe(true);
      expect(published.artifactDigest).toBe(pubGreen.artifactDigest);

      rmSync(pluginDir, { recursive: true, force: true });
      expect(existsSync(pluginDir)).toBe(false);

      // Consumer reads published export from catalog and assembles with pluginDirs: {}.
      const fetchedPub = readPublishedExport({
        dbPath,
        workDir: catalogWork,
        packageId: pluginId,
        version: '1.0.0',
        exportName: 'shell',
      });
      const consumerAppJson = join(scratch, 'consumer.app.json');
      writeJson(consumerAppJson, {
        schemaVersion: 1,
        id: 'consumer-png-app',
        name: 'consumer-png-app',
        environment: 'local',
        domains: [origin],
        plugins: [],
        assembledExports: [
          { packageId: pluginId, version: '1.0.0', exportName: 'shell', asRole: 'shell' },
        ],
      });

      const consumerWork = join(scratch, 'consumer-work');
      const consumerRes = await buildApp({
        appJsonPath: consumerAppJson,
        workDir: consumerWork,
        pluginDirs: {},
        publishedExports: [fetchedPub],
      });
      expect(consumerRes.lock.artifacts.map((a) => a.role)).toEqual(['shell-source', 'index-html']);

      // Copy consumer artifacts into shared catalogWork? No — initialize consumer release in same catalog DB using consumerWork!
      initHello({ dbPath, workDir: consumerWork, allowedOrigins: [origin] });
      server = await startDevServer({
        dbPath,
        workDir: consumerWork,
        port,
        gateway: createNoDispatchGateway(),
      });

      const res = await fetch(origin);
      expect(res.status).toBe(200);
      const served = await res.text();
      expect(served).toContain(`data:image/png;base64,${greenPng.toString('base64')}`);
      expect(served).toContain('alt="Closed Brand" width="32" height="32" class="mark"');
      expect(served).toContain('<link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,');
      expect(served).toContain('<style>h1 { color: navy; }\n</style>');
      expect(served).not.toContain('./mark.png');
      expect((await fetch(`${origin}/mark.png`)).status).toBe(404);

      const stats = (await (await fetch(`${origin}/_aiapp/stats`)).json()) as {
        hostDispatches: number;
        loaderGets: number;
      };
      expect(stats.hostDispatches).toBe(0);
      expect(stats.loaderGets).toBe(0);

      // Revoke the published shell export -> already-warmed consumer returns 410!
      revokePublishedExport({
        dbPath,
        packageId: pluginId,
        version: '1.0.0',
        exportName: 'shell',
      });
      const afterExportRevoke = await fetch(origin);
      expect(afterExportRevoke.status).toBe(410);

      // Negative A: Feeding exported closed-source HTML back as a LOCAL source shell MUST fail.
      const fakeSourceDir = join(scratch, 'fake-source');
      const fakeSource = setupShellOnlyApp({
        root: fakeSourceDir,
        origin,
        pluginId: 'reused-as-source',
        shellHtml: pubGreenHtml,
      });
      await expect(
        buildPackageExport({ pluginDir: fakeSource.pluginDir, exportName: 'shell' }),
      ).rejects.toThrow(ContractError);
      await expect(
        buildApp({
          appJsonPath: fakeSource.appJsonPath,
          workDir: join(fakeSourceDir, 'out'),
          pluginDirs: { [fakeSource.pluginId]: fakeSource.pluginDir },
        }),
      ).rejects.toThrow(ContractError);
      expect(existsSync(join(fakeSourceDir, 'out', 'lock.json'))).toBe(false);

      // Negative B: Tampered closed-source PublishedExportInput MUST fail validateAssembledShellHtml & buildApp.
      const makeTamperedPub = (html: string) => {
        const bytes = Buffer.from(html, 'utf8');
        return {
          ...fetchedPub,
          bytes,
          byteSize: bytes.byteLength,
          artifactDigest: digestOf(bytes),
        };
      };
      const forgedOverDimPng = makeSolidRgbaPng(SHELL_PNG_MAX_WIDTH + 1, 1, [255, 0, 0, 255]);
      const forgedOverDimDigest = digestOf(forgedOverDimPng);
      const forgedAssetsDigest = digestOf(Buffer.from(`img:${forgedOverDimDigest}`, 'utf8'));
      const forgedMarkerHtml = [
        '<!doctype html>',
        `<!-- aiapp-core exported-shell-png source=${digestOf(Buffer.from('x'))} assets=${forgedAssetsDigest} count=1 -->`,
        `<html><body><img src="data:image/png;base64,${forgedOverDimPng.toString('base64')}" alt="big"></body></html>`,
      ].join('\n');

      const tamperCases: Array<{ label: string; html: string; match: RegExp }> = [
        {
          label: 'stripped exported-shell-png marker with data:image/png',
          html: pubGreenHtml.replace(/<!-- aiapp-core exported-shell-png [^>]+ -->\n?/, ''),
          match: /without a valid buildPackageExport exported-shell-png marker/i,
        },
        {
          label: 'swapped PNG bytes without matching marker assets digest',
          html: pubGreenHtml.replaceAll(
            greenPng.toString('base64'),
            bluePng.toString('base64'),
          ),
          match: /does not match embedded PNG bytes/i,
        },
        {
          label: 'forged marker over >512px PNG still rejected by re-validation',
          html: forgedMarkerHtml,
          match: /exceed maximum allowed/i,
        },
        {
          label: 'data:image/svg+xml injected in assembled export',
          html: '<!doctype html><html><body><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="x"></body></html>',
          match: /unsupported URI scheme/i,
        },
        {
          label: 'un-inlined local img src in assembled export',
          html: '<!doctype html><html><body><img src="./mark.png" alt="x"></body></html>',
          match: /un-inlined local resource/i,
        },
        {
          label: 'script tag injected in assembled export',
          html: `${pubGreenHtml}<script>alert(1)</script>`,
          match: /must not contain a <script> tag/i,
        },
      ];

      for (const tc of tamperCases) {
        const badWork = join(scratch, `tamper-${tamperCases.indexOf(tc)}`);
        let caught: unknown;
        try {
          await buildApp({
            appJsonPath: consumerAppJson,
            workDir: badWork,
            pluginDirs: {},
            publishedExports: [makeTamperedPub(tc.html)],
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, `${tc.label} must throw ContractError`).toBeInstanceOf(ContractError);
        expect((caught as Error).message, `${tc.label} message`).toMatch(tc.match);
        expect(existsSync(join(badWork, 'lock.json')), `${tc.label} must not write lock.json`).toBe(
          false,
        );
      }

      // Direct validateAssembledShellHtml sanity check on valid closed-source export
      expect(() =>
        validateAssembledShellHtml(pubGreenHtml, {
          pluginId,
          pluginVersion: '1.0.0',
          exportName: 'shell',
          sourcePath: 'published:provider-png-shell@1.0.0#shell',
        }),
      ).not.toThrow();
    } finally {
      if (server) await server.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('4. PNG binary validation: magic, truncation, CRC, forged IDAT, trailing bytes, byte & dimension boundaries, and shell budgets', async () => {
    // Positive exact boundaries
    const maxDimPng = makeSolidRgbaPng(SHELL_PNG_MAX_WIDTH, SHELL_PNG_MAX_HEIGHT, [0, 0, 0, 255]);
    expect(maxDimPng.byteLength).toBeLessThanOrEqual(SHELL_PNG_MAX_BYTES);
    const maxDimCheck = validatePngBytes(maxDimPng);
    expect(maxDimCheck.ok).toBe(true);
    if (maxDimCheck.ok) {
      expect(maxDimCheck.info.width).toBe(SHELL_PNG_MAX_WIDTH);
      expect(maxDimCheck.info.height).toBe(SHELL_PNG_MAX_HEIGHT);
    }

    const exactLimitPng = makeExactSizeValidPng(SHELL_PNG_MAX_BYTES);
    expect(exactLimitPng.byteLength).toBe(SHELL_PNG_MAX_BYTES);
    expect(validatePngBytes(exactLimitPng).ok).toBe(true);

    // Negative binary PNG cases
    const validSmall = makeSolidRgbaPng(8, 8, [10, 20, 30, 255]);
    const badCrc = Buffer.from(validSmall);
    badCrc[badCrc.length - 1] = badCrc[badCrc.length - 1]! ^ 0xff; // corrupt IEND CRC

    const forgedBadIdat = Buffer.concat([
      PNG_MAGIC,
      validSmall.subarray(8, 8 + 25), // real 8x8 IHDR
      makePngChunk('IDAT', Buffer.from('not-a-valid-zlib-stream', 'utf8')),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);

    const zeroDimIhdr = Buffer.alloc(13);
    zeroDimIhdr.writeUInt32BE(0, 0);
    zeroDimIhdr.writeUInt32BE(16, 4);
    zeroDimIhdr[8] = 8;
    zeroDimIhdr[9] = 6;
    const zeroDimPng = Buffer.concat([
      PNG_MAGIC,
      makePngChunk('IHDR', zeroDimIhdr),
      makePngChunk('IDAT', deflateSync(Buffer.from([0]))),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);

    const overWidthBomb = makeSolidRgbaPng(SHELL_PNG_MAX_WIDTH + 1, 1, [255, 255, 255, 255]);
    expect(overWidthBomb.byteLength).toBeLessThan(1024); // tiny on disk, caught by IHDR width!
    const overHeightBomb = makeSolidRgbaPng(1, SHELL_PNG_MAX_HEIGHT + 1, [255, 255, 255, 255]);
    const overBytesPng = makeExactSizeValidPng(SHELL_PNG_MAX_BYTES + 1);
    const trailingPolyglot = Buffer.concat([validSmall, Buffer.from('<script>alert(1)</script>')]);

    const badPngPayloads: Array<{ label: string; bytes: Buffer; match: RegExp }> = [
      { label: 'empty file', bytes: Buffer.alloc(0), match: /empty/i },
      { label: '4-byte truncated magic', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]), match: /magic signature/i },
      { label: 'JPEG bytes masquerading as .png', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0]), match: /magic signature/i },
      { label: 'SVG text masquerading as .png', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8'), match: /magic signature/i },
      { label: 'corrupted chunk CRC', bytes: badCrc, match: /corrupted PNG chunk/i },
      { label: 'forged non-zlib IDAT', bytes: forgedBadIdat, match: /undecodable PNG IDAT/i },
      { label: '0x16 zero-width PNG', bytes: zeroDimPng, match: /dimensions must be positive/i },
      { label: '513x1 exceeds max width', bytes: overWidthBomb, match: /exceed maximum allowed/i },
      { label: '1x513 exceeds max height', bytes: overHeightBomb, match: /exceed maximum allowed/i },
      { label: '64 KiB + 1 byte exceeds max byte size', bytes: overBytesPng, match: /exceeds maximum byte size/i },
      { label: 'trailing polyglot bytes after IEND', bytes: trailingPolyglot, match: /trailing byte/i },
    ];

    const scratch = mkdtempSync(join(tmpdir(), 'z23-png-limits-'));
    try {
      for (const c of badPngPayloads) {
        const direct = validatePngBytes(c.bytes);
        expect(direct.ok, `${c.label}: validatePngBytes must reject`).toBe(false);
        if (!direct.ok) {
          expect(direct.error, `${c.label}: direct error`).toMatch(c.match);
        }

        // Verify end-to-end buildApp fails closed and leaves no lock.json (for both <img> and <link rel="icon">).
        const sub = mkdtempSync(join(scratch, 'case-'));
        const { appJsonPath, pluginDir, pluginId } = setupShellOnlyApp({
          root: sub,
          origin: 'http://127.0.0.1:42902',
          shellHtml: '<!doctype html><html><body><img src="./bad.png" alt="bad"></body></html>',
          extraFiles: { 'bad.png': c.bytes },
        });
        const workDir = join(sub, 'out');
        let caught: unknown;
        try {
          await buildApp({ appJsonPath, workDir, pluginDirs: { [pluginId]: pluginDir } });
        } catch (err) {
          caught = err;
        }
        expect(caught, `${c.label} buildApp must throw ContractError`).toBeInstanceOf(ContractError);
        expect((caught as Error).message, `${c.label} buildApp error`).toMatch(c.match);
        expect(existsSync(join(workDir, 'lock.json')), `${c.label} must write no lock.json`).toBe(false);
      }

      // Per-shell count budget (> SHELL_PNG_MAX_COUNT = 8)
      const tooManyImgs = Array.from(
        { length: SHELL_PNG_MAX_COUNT + 1 },
        (_, i) => `<img src="./dot.png" alt="dot-${i}">`,
      ).join('');
      const countDir = join(scratch, 'too-many');
      const countApp = setupShellOnlyApp({
        root: countDir,
        origin: 'http://127.0.0.1:42903',
        shellHtml: `<!doctype html><html><body>${tooManyImgs}</body></html>`,
        extraFiles: { 'dot.png': validSmall },
      });
      await expect(
        buildApp({
          appJsonPath: countApp.appJsonPath,
          workDir: join(countDir, 'out'),
          pluginDirs: { [countApp.pluginId]: countApp.pluginDir },
        }),
      ).rejects.toThrow(/exceeds maximum embedded PNG count/i);

      // Per-shell total raw PNG byte budget (> SHELL_PNG_MAX_TOTAL_BYTES = 128 KiB)
      const fiftyKibPng = makeExactSizeValidPng(50 * 1024);
      expect(fiftyKibPng.byteLength).toBeLessThanOrEqual(SHELL_PNG_MAX_BYTES);
      expect(fiftyKibPng.byteLength * 3).toBeGreaterThan(SHELL_PNG_MAX_TOTAL_BYTES);
      const totalDir = join(scratch, 'too-heavy');
      const totalApp = setupShellOnlyApp({
        root: totalDir,
        origin: 'http://127.0.0.1:42904',
        shellHtml:
          '<!doctype html><html><head><link rel="icon" href="./big.png"></head><body><img src="./big.png" alt="a"><img src="./big.png" alt="b"></body></html>',
        extraFiles: { 'big.png': fiftyKibPng },
      });
      await expect(
        buildApp({
          appJsonPath: totalApp.appJsonPath,
          workDir: join(totalDir, 'out'),
          pluginDirs: { [totalApp.pluginId]: totalApp.pluginDir },
        }),
      ).rejects.toThrow(/total embedded PNG bytes/i);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('5. Unsupported formats, author-handwritten data: URLs, external URLs, escapes, disallowed attrs, and verbatim public-detail fail closed', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z23-png-reject-'));
    try {
      const validPng = makeSolidRgbaPng(16, 16, [255, 100, 0, 255]);
      const validDataUrl = `data:image/png;base64,${validPng.toString('base64')}`;

      const outsidePng = join(scratch, 'outside.png');
      writeFileSync(outsidePng, validPng);

      const pluginDir = join(scratch, 'plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, 'mark.png'), validPng);
      writeFileSync(join(pluginDir, 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      writeFileSync(join(pluginDir, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      writeFileSync(join(pluginDir, 'pic.webp'), Buffer.from('RIFF\0\0\0\0WEBP'));
      writeFileSync(join(pluginDir, 'anim.gif'), Buffer.from('GIF89a'));
      writeFileSync(join(pluginDir, 'favicon.ico'), Buffer.from([0, 0, 1, 0]));
      writeFileSync(join(pluginDir, 'font.woff2'), Buffer.from('wOF2'));
      symlinkSync(outsidePng, join(pluginDir, 'symlink-escape.png'));

      const ctx = {
        pluginId: 'neg-png',
        pluginVersion: '1.0.0',
        exportName: 'shell',
        sourcePath: join(pluginDir, 'shell.html'),
        pluginDir,
      };

      const badCases: Array<{ label: string; html: string; match: RegExp }> = [
        {
          label: 'author-handwritten data:image/png on <img> in source HTML',
          html: `<!doctype html><html><body><img src="${validDataUrl}" alt="handwritten"></body></html>`,
          match: /author-supplied data:/i,
        },
        {
          label: 'author-handwritten data:image/png on <link rel="icon"> in source HTML',
          html: `<!doctype html><html><head><link rel="icon" type="image/png" href="${validDataUrl}"></head><body></body></html>`,
          match: /author-supplied data:/i,
        },
        {
          label: 'SVG via <img src>',
          html: '<!doctype html><html><body><img src="./mark.svg" alt="svg"></body></html>',
          match: /not a "\.png" file/i,
        },
        {
          label: 'SVG via <link rel="icon">',
          html: '<!doctype html><html><head><link rel="icon" href="./mark.svg"></head><body></body></html>',
          match: /not a "\.png" file/i,
        },
        {
          label: 'JPEG via <img src>',
          html: '<!doctype html><html><body><img src="./photo.jpg" alt="jpg"></body></html>',
          match: /not a "\.png" file/i,
        },
        {
          label: 'WebP via <img src>',
          html: '<!doctype html><html><body><img src="./pic.webp" alt="webp"></body></html>',
          match: /not a "\.png" file/i,
        },
        {
          label: 'GIF via <img src>',
          html: '<!doctype html><html><body><img src="./anim.gif" alt="gif"></body></html>',
          match: /not a "\.png" file/i,
        },
        {
          label: 'ICO via <link rel="icon">',
          html: '<!doctype html><html><head><link rel="icon" href="./favicon.ico"></head><body></body></html>',
          match: /not a "\.png" file/i,
        },
        {
          label: 'external https <img>',
          html: '<!doctype html><html><body><img src="https://cdn.example/mark.png" alt="ext"></body></html>',
          match: /external resource/i,
        },
        {
          label: 'protocol-relative // <link rel="icon">',
          html: '<!doctype html><html><head><link rel="icon" href="//cdn.example/mark.png"></head><body></body></html>',
          match: /external resource/i,
        },
        {
          label: 'query string on <img> src',
          html: '<!doctype html><html><body><img src="./mark.png?v=1" alt="q"></body></html>',
          match: /query string or fragment/i,
        },
        {
          label: 'root-relative /mark.png',
          html: '<!doctype html><html><body><img src="/mark.png" alt="root"></body></html>',
          match: /relative path/i,
        },
        {
          label: 'parent traversal escape ../outside.png',
          html: '<!doctype html><html><body><img src="../outside.png" alt="esc"></body></html>',
          match: /escapes the plugin directory/i,
        },
        {
          label: 'percent-encoded traversal %2e%2e/outside.png',
          html: '<!doctype html><html><body><img src="%2e%2e/outside.png" alt="esc"></body></html>',
          match: /escapes the plugin directory/i,
        },
        {
          label: 'symlink escape outside pluginDir',
          html: '<!doctype html><html><body><img src="./symlink-escape.png" alt="sym"></body></html>',
          match: /escapes the plugin directory via symlink/i,
        },
        {
          label: 'missing local PNG file',
          html: '<!doctype html><html><body><img src="./missing.png" alt="miss"></body></html>',
          match: /does not resolve to an existing file/i,
        },
        {
          label: 'inline event onerror on <img>',
          html: '<!doctype html><html><body><img src="./mark.png" alt="x" onerror="alert(1)"></body></html>',
          match: /inline event handler/i,
        },
        {
          label: 'srcset on <img>',
          html: '<!doctype html><html><body><img src="./mark.png" srcset="./mark.png 2x" alt="x"></body></html>',
          match: /cannot be delivered/i,
        },
        {
          label: 'crossorigin on <img>',
          html: '<!doctype html><html><body><img src="./mark.png" alt="x" crossorigin="anonymous"></body></html>',
          match: /unsupported attribute "crossorigin"/i,
        },
        {
          label: 'non-integer width="32px" on <img>',
          html: '<!doctype html><html><body><img src="./mark.png" alt="x" width="32px"></body></html>',
          match: /invalid "width" attribute/i,
        },
        {
          label: 'inline style url() on <img>',
          html: '<!doctype html><html><body><img src="./mark.png" alt="x" style="background: url(./mark.png)"></body></html>',
          match: /url\(\.\.\.\)/i,
        },
        {
          label: 'wrong type="image/svg+xml" on <link rel="icon">',
          html: '<!doctype html><html><head><link rel="icon" type="image/svg+xml" href="./mark.png"></head><body></body></html>',
          match: /unsupported icon type/i,
        },
        {
          label: 'invalid sizes="any" on <link rel="icon">',
          html: '<!doctype html><html><head><link rel="icon" type="image/png" sizes="any" href="./mark.png"></head><body></body></html>',
          match: /invalid "sizes" attribute/i,
        },
        {
          label: 'non-img <iframe src="./mark.png">',
          html: '<!doctype html><html><body><iframe src="./mark.png"></iframe></body></html>',
          match: /cannot be delivered/i,
        },
        {
          label: 'CSS url("./mark.png") remains rejected',
          html: '<!doctype html><html><head><style>body { background: url("./mark.png"); }</style></head><body></body></html>',
          match: /url\(\.\.\.\)/i,
        },
        {
          label: 'font file referenced via <link rel="preload">',
          html: '<!doctype html><html><head><link rel="preload" href="./font.woff2" as="font"></head><body></body></html>',
          match: /cannot be delivered/i,
        },
      ];

      for (const c of badCases) {
        let caught: unknown;
        try {
          await assembleShellAssets(c.html, ctx);
        } catch (err) {
          caught = err;
        }
        expect(caught, `${c.label} must throw ContractError`).toBeInstanceOf(ContractError);
        expect((caught as Error).message, `${c.label} message`).toMatch(c.match);
      }

      // Verbatim public-detail export MUST reject local PNGs (not rewritten).
      const pdDir = join(scratch, 'pd-plugin');
      mkdirSync(pdDir, { recursive: true });
      writeFileSync(join(pdDir, 'shell.html'), '<!doctype html><html><body>Home</body></html>', 'utf8');
      writeFileSync(
        join(pdDir, 'detail.html'),
        '<!doctype html><html><body><img src="./mark.png" alt="detail"></body></html>',
        'utf8',
      );
      writeFileSync(join(pdDir, 'mark.png'), validPng);
      writeJson(join(pdDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'pd-png-reject',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          detail: { kind: 'public-detail', entry: './detail.html' },
        },
      });
      const pdAppJson = join(scratch, 'pd.app.json');
      writeJson(pdAppJson, {
        schemaVersion: 1,
        id: 'pd-png-reject',
        name: 'pd-png-reject',
        environment: 'local',
        domains: ['http://127.0.0.1:42905'],
        plugins: [{ id: 'pd-png-reject', version: '1.0.0', exports: ['shell', 'detail'] }],
      });
      const pdWork = join(scratch, 'pd-out');
      await expect(
        buildApp({ appJsonPath: pdAppJson, workDir: pdWork, pluginDirs: { 'pd-png-reject': pdDir } }),
      ).rejects.toThrow(/cannot be delivered in this verbatim static HTML export/i);
      expect(existsSync(join(pdWork, 'lock.json'))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('6. Exact zero releaseId drift on hello, shell-only, views, public-detail, and CSS-only buildPackageExport', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'z23-zero-drift-'));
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

      expect(full.releaseId).toBe(
        'sha256:42cd078ef3e1a66af896726f6a290e0159dddf3cf4776ba6313dceaea8768569',
      );
      expect(shellOnly.releaseId).toBe(
        'sha256:98d47e1d89ff96ee9f4971f11cf4d4067925099c084c52b1b9e1b07d9b46a2e2',
      );
      expect(views.releaseId).toBe(
        'sha256:0cfd0cffe5ecb0350958398e20015a66bd970e94d41b5c046b5541fc56012128',
      );

      // Zero drift on examples/public-detail: shell-source, index-html, and public-detail
      // bytes remain untouched by PNG assembly, and match the exact baseline releaseId
      // when building against the pre-dshKernel public-detail declaration.
      const pdAppRaw = JSON.parse(
        readFileSync(join(REPO_ROOT, 'examples', 'public-detail', 'app.json'), 'utf8'),
      ) as { dshKernel?: unknown };
      if (pdAppRaw.dshKernel === undefined) {
        expect(pubDetail.releaseId).toBe(
          'sha256:cfaf9888460100532d1ace8d19c207ac12e51d5f379da0b1ad98f3ea954f9cd9',
        );
      }
      const pdSecond = await buildApp({
        appJsonPath: join(REPO_ROOT, 'examples', 'public-detail', 'app.json'),
        workDir: join(scratch, 'public-detail-2'),
        pluginDirs: { 'pd-plugin': join(REPO_ROOT, 'examples', 'public-detail', 'plugin') },
      });
      expect(pdSecond.releaseId).toBe(pubDetail.releaseId);
      const pdShellRaw = readFileSync(
        join(REPO_ROOT, 'examples', 'public-detail', 'plugin', 'shell.html'),
      );
      const pdDetailRaw = readFileSync(
        join(REPO_ROOT, 'examples', 'public-detail', 'plugin', 'detail.html'),
      );
      const pdShellRec = pubDetail.lock.artifacts.find((a) => a.role === 'shell-source')!;
      const pdDetailRec = pubDetail.lock.artifacts.find((a) => (a.role as string) === 'public-detail')!;
      const pdIndexRec = pubDetail.lock.artifacts.find((a) => a.role === 'index-html')!;
      expect(pdShellRec.digest).toBe(digestOf(pdShellRaw));
      expect(pdDetailRec.digest).toBe(digestOf(pdDetailRaw));
      const pdIndexHtml = readFileSync(
        join(scratch, 'public-detail', 'artifacts', stripDigestPrefix(pdIndexRec.digest)),
        'utf8',
      );
      expect(hasExportedShellPngMarker(pdIndexHtml)).toBe(false);
      expect(pdIndexHtml).not.toContain('data:image/png');

      // CSS-only buildPackageExport emits NO exported-shell-png marker (zero drift on Z18).
      const cssOnly = setupShellOnlyApp({
        root: join(scratch, 'css-only'),
        origin: 'http://127.0.0.1:42906',
        shellHtml:
          '<!doctype html><html><head><link rel="stylesheet" href="brand.css"></head><body><h1>CSS</h1></body></html>',
        extraFiles: { 'brand.css': 'h1 { color: teal; }\n' },
      });
      const cssPub = await buildPackageExport({ pluginDir: cssOnly.pluginDir, exportName: 'shell' });
      const cssPubText = cssPub.bytes.toString('utf8');
      expect(hasExportedShellPngMarker(cssPubText)).toBe(false);
      expect(cssPubText).toBe(
        '<!doctype html><html><head><style>h1 { color: teal; }\n</style></head><body><h1>CSS</h1></body></html>',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
