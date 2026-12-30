/**
 * Black-box acceptance, round 8 (Z17 / Z01-F5) — single self-hosted instance
 * serving two distinct apps (each with primary + alias entries, distinct public
 * markers, and distinct releases) from one shared read-only workDir & catalog DB.
 *
 * Pure lightweight loopback HTTP + standard `launchDev` (zero browsers,
 * ephemeral ports, isolated temp DB/workDir, never writes runtime DB).
 *
 * Matrix & invariants verified:
 * 1. M1 (Co-hosted dual-app visitor matrix + hot revoke App1 primary + launcher restart):
 *    - App1 (`public-detail-app`, shipped `examples/public-detail/plugin`) and
 *      App2 (`atlas-directory-app`, distinct plugin/brand/detail/release) share
 *      one `workDir` and one `catalog.sqlite`, each registered with primary
 *      (`is_canonical=1`) and alias (`is_canonical=0`) entries (4 entries total).
 *    - Via standard `launchDev({ dbPath, workDir })` + loopback HTTP:
 *      * Every origin serves its OWN app's `/` & `/detail` bytes, `x-aiapp-release`,
 *        `Server-Timing` (`aiapppage`), full-URL `Link` canonical (`<ownPrimary/>`
 *        and `<ownPrimary/detail>`), and `/sitemap.xml` (`[<ownPrimary/>]`) —
 *        never another app's content, release, or canonical origin.
 *      * Launcher per-app summary (`apps`, per-entry `appId`/`environment`/
 *        `canonicalOrigin`/`isCanonical`, `formatLaunchSummary`) groups each app
 *        independently and sets top-level `canonicalOrigin === null` for multi-app
 *        so App1's origin is never mislabeled as a global canonical.
 *      * Zero host dispatch (`hostDispatches === 0`, `hostModuleLoads === 0`,
 *        `loaderBinds === 0`, `businessDispatches === 0`, `serviceDispatches === 0`)
 *        and zero DB mutation (SQLite file SHA-256 unchanged across launch + HTTP).
 *    - Hot revocation of App1 primary (`revokeEntry(app1Primary)`):
 *      * App1 primary immediately answers 410 across `/`, `/detail`, `/sitemap.xml`
 *        with no `x-aiapp-release`, no `Link`, and no cached bytes leaked.
 *      * App1 alias stays 200 with App1 body/release, OMITS `Link` header
 *        (`canonicalOrigin === null`: never revives revoked App1 primary, never
 *        borrows App2 primary, never promotes App1 alias), and falls back
 *        `/sitemap.xml` to `[app1Alias/]`.
 *      * App2 primary AND App2 alias remain 100% unchanged (same body bytes,
 *        same `releaseId`, same `<app2Primary/>` & `<app2Primary/detail>` canonical
 *        `Link`, same `[app2Primary/]` sitemap).
 *      * DB `is_canonical` flags remain untouched.
 *    - Restarting `launchDev` after revoking App1 primary starts ONLY the 3
 *      surviving entries, leaves App1 primary port closed/bindable, keeps
 *      top-level `canonicalOrigin === null`, and groups `[public-detail-app / local]
 *      canonical: (none)` separately from `[atlas-directory-app / local]
 *      canonical: <app2Primary>`.
 * 2. M2 (Single-app CLI compatibility + pre-0002 multi-app fallback):
 *    - Single-app catalog preserves `canonicalOrigin === primary`, `apps.length === 1`,
 *      and byte-identical `formatLaunchSummary` CLI output (both before and after
 *      primary revocation, plus custom `dev-demo` header).
 *    - Legacy pre-0002 schema (without `is_canonical` column) with two apps
 *      resolves each app's canonical origin independently from its own active
 *      release's `lock.app.domains[0]`.
 * 3. M3 (Heterogeneous isolation contrast: App1 has `public-detail`, App2 does not):
 *    - App1 primary & alias serve `GET /detail` 200 with App1 detail + canonical.
 *    - App2 primary & alias answer `GET /detail` 404 (0-byte body, no `Link` header)
 *      while keeping `GET /` 200 and `/sitemap.xml` scoped strictly to App2.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import { canonicalJson } from '../../src/contracts/index.js';
import { resolveRelativeCanonicalLinkBuffer } from '../../src/runtime/public-response.js';
import {
  initHello,
  listEntries as listControlEntries,
  revokeEntry,
} from '../../src/control/index.js';
import {
  formatLaunchSummary,
  launchDev,
  listEntries as listLauncherEntries,
  type LaunchResult,
} from '../../src/launcher/index.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { repoRoot } from '../helpers/modules.js';

const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/gi;
const SERVER_TIMING_PAGE_RE = /aiapppage\s*;\s*desc="([^"]+)"/i;

const SHIPPED_PUBLIC_DETAIL_PLUGIN_DIR = join(repoRoot, 'examples', 'public-detail', 'plugin');

interface ProbeResponse {
  status: number;
  body: Buffer;
  text: string;
  release: string | null;
  link: string | null;
  serverTimingPage: string | null;
  contentType: string | null;
}

function sha256File(filePath: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

function stripDigestPrefix(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function extractSitemapLocs(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(SITEMAP_LOC_RE)) {
    const loc = match[1]?.trim();
    if (loc) locs.push(loc);
  }
  return locs;
}

function parseServerTimingPage(header: string | null): string | null {
  if (header === null) return null;
  return SERVER_TIMING_PAGE_RE.exec(header)?.[1] ?? null;
}

async function pickDistinctPorts(count: number): Promise<number[]> {
  const seen = new Set<number>();
  const ports: number[] = [];
  let attempts = 0;
  while (ports.length < count) {
    attempts += 1;
    if (attempts > count * 16) {
      throw new Error(`failed to pick ${count} distinct free loopback ports`);
    }
    const port = await pickPort();
    if (!seen.has(port)) {
      seen.add(port);
      ports.push(port);
    }
  }
  return ports;
}

async function httpGet(url: string): Promise<ProbeResponse> {
  const res = await fetch(url, { redirect: 'manual' });
  const body = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    body,
    text: body.toString('utf8'),
    release: res.headers.get('x-aiapp-release'),
    link: res.headers.get('link'),
    serverTimingPage: parseServerTimingPage(res.headers.get('server-timing')),
    contentType: res.headers.get('content-type'),
  };
}

function assertZeroHostDispatch(launched: LaunchResult, label: string): void {
  const gw = launched.gatewayStats();
  expect(gw.loaderGets, `${label}: gateway.loaderGets`).toBe(0);
  expect(gw.loaderBinds, `${label}: gateway.loaderBinds`).toBe(0);
  expect(gw.codeFetches, `${label}: gateway.codeFetches`).toBe(0);
  expect(gw.businessDispatches, `${label}: gateway.businessDispatches`).toBe(0);
  expect(gw.unregisteredRejects, `${label}: gateway.unregisteredRejects`).toBe(0);
  for (const entry of launched.entries) {
    const st = entry.stats();
    expect(st.hostDispatches, `${label} (${entry.origin}): hostDispatches`).toBe(0);
    expect(st.hostModuleLoads, `${label} (${entry.origin}): hostModuleLoads`).toBe(0);
    expect(st.loaderBinds, `${label} (${entry.origin}): loaderBinds`).toBe(0);
    expect(st.businessDispatches, `${label} (${entry.origin}): businessDispatches`).toBe(0);
    expect(st.serviceDispatches, `${label} (${entry.origin}): serviceDispatches`).toBe(0);
    expect(st.hostLastDispatch, `${label} (${entry.origin}): hostLastDispatch`).toBeNull();
  }
}

function stageAtlasPublicPlugin(rootDir: string): string {
  const pluginDir = join(rootDir, 'atlas-public-plugin');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'atlas-public-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          detail: { kind: 'public-detail', entry: './detail.html' },
          host: { kind: 'host', entry: './host.ts' },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    join(pluginDir, 'shell.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head><meta charset="utf-8" /><title>Atlas Public Directory — Home</title></head>',
      '  <body>',
      '    <main data-app-marker="PUBLIC-MARKER-ATLAS-ROOT-R8">',
      '      <h1>Atlas Public Directory</h1>',
      '      <p>Independent co-hosted application root for atlas-directory-app (<code>/detail</code>).</p>',
      '    </main>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(pluginDir, 'detail.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head><meta charset="utf-8" /><title>Atlas Public Directory — Public Detail</title></head>',
      '  <body>',
      '    <main data-public-detail="true" data-app-marker="PUBLIC-MARKER-ATLAS-DETAIL-R8">',
      '      <h1>Atlas Public Directory Detail</h1>',
      '      <p>Verified static public detail page for atlas-directory-app (App 2).</p>',
      '      <p>Contact: contact@atlas-directory.example</p>',
      '    </main>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(pluginDir, 'host.ts'),
    [
      'export default {',
      '  async handle(service: string, input: unknown) {',
      '    if (service === "ping") return { app: "atlas-directory-app", ok: true, input };',
      '    return { error: "unknown_service" };',
      '  },',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
  return pluginDir;
}

function stageShellOnlyPeerPlugin(rootDir: string): string {
  const pluginDir = join(rootDir, 'shell-only-peer-plugin');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'shell-only-peer-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    join(pluginDir, 'shell.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head><meta charset="utf-8" /><title>Shell-Only Peer App</title></head>',
      '  <body>',
      '    <main data-app-marker="PUBLIC-MARKER-SHELL-ONLY-PEER-R8">',
      '      <h1>Shell-Only Peer App</h1>',
      '      <p>This app deliberately declares no public-detail export.</p>',
      '    </main>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
  return pluginDir;
}

test.describe('Z17 多 App 同实例访客视角对照与 launcher 启动摘要验收（纯 HTTP）', () => {
  test('M1: 双 App × 双入口矩阵（正文/release/完整 canonical/sitemap）+ 撤销 App1 主入口不波及 App2 + 重启 launcher 摘要', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-z17-m1-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    let launched: LaunchResult | undefined;
    let restarted: LaunchResult | undefined;
    try {
      const [p1Primary, p1Alias, p2Primary, p2Alias] = (await pickDistinctPorts(4)) as [
        number,
        number,
        number,
        number,
      ];
      const app1Primary = `http://127.0.0.1:${p1Primary}`;
      const app1Alias = `http://127.0.0.1:${p1Alias}`;
      const app2Primary = `http://127.0.0.1:${p2Primary}`;
      const app2Alias = `http://127.0.0.1:${p2Alias}`;

      // 1. 构建并登记 App1（出货样例 public-detail-app，主入口 + 别名）
      const app1JsonPath = join(root, 'app1.json');
      writeFileSync(
        app1JsonPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'public-detail-app',
            name: 'Public Detail Showcase',
            environment: 'local',
            domains: [app1Primary, app1Alias],
            plugins: [
              {
                id: 'pd-plugin',
                version: '1.0.0',
                exports: ['shell', 'public-detail', 'client', 'host'],
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const app1Built = await buildApp({
        appJsonPath: app1JsonPath,
        workDir,
        pluginDirs: { 'pd-plugin': SHIPPED_PUBLIC_DETAIL_PLUGIN_DIR },
      });
      const app1Init = initHello({
        dbPath,
        workDir,
        allowedOrigins: [app1Primary, app1Alias],
      });
      expect(app1Init.releaseId).toBe(app1Built.releaseId);
      expect(app1Init.entriesRegistered).toEqual([app1Primary, app1Alias]);

      // 2. 在同一 workDir + 同一 catalog.sqlite 构建并登记 App2（atlas-directory-app，不同发布、不同公开标志、主副入口）
      const app2PluginDir = stageAtlasPublicPlugin(root);
      const app2JsonPath = join(root, 'app2.json');
      writeFileSync(
        app2JsonPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'atlas-directory-app',
            name: 'Atlas Public Directory',
            environment: 'local',
            domains: [app2Primary, app2Alias],
            plugins: [
              {
                id: 'atlas-public-plugin',
                version: '1.0.0',
                exports: ['shell', 'detail', 'host'],
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const app2Built = await buildApp({
        appJsonPath: app2JsonPath,
        workDir,
        pluginDirs: { 'atlas-public-plugin': app2PluginDir },
      });
      const app2Init = initHello({
        dbPath,
        workDir,
        allowedOrigins: [app2Primary, app2Alias],
      });
      expect(app2Init.releaseId).toBe(app2Built.releaseId);
      expect(app2Init.entriesRegistered).toEqual([app2Primary, app2Alias]);
      expect(app2Built.releaseId, '两个 App 必须是不同发布 releaseId').not.toBe(app1Built.releaseId);

      // 读取落盘内容寻址制品字节作为逐字节对照真值
      const readRoleBytes = (lock: typeof app1Built.lock, role: string): Buffer => {
        const rec = lock.artifacts.find((a) => a.role === role);
        expect(rec, `lock 应包含 ${role}`).toBeTruthy();
        return readFileSync(join(workDir, 'artifacts', stripDigestPrefix(rec!.digest)));
      };
      const app1IndexBytes = readRoleBytes(app1Built.lock, 'index-html');
      const app1DetailBytes = readRoleBytes(app1Built.lock, 'public-detail');
      const app2IndexBytes = readRoleBytes(app2Built.lock, 'index-html');
      const app2DetailBytes = readRoleBytes(app2Built.lock, 'public-detail');
      expect(Buffer.compare(app1DetailBytes, app2DetailBytes)).not.toBe(0);

      // 核对控制面 entries 初始状态
      const controlRowsBefore = listControlEntries(dbPath);
      expect(controlRowsBefore).toHaveLength(4);
      expect(
        controlRowsBefore.map((r) => ({
          origin: r.origin,
          appId: r.appId,
          env: r.environment,
          revoked: r.revoked,
          isCanonical: r.isCanonical,
        })),
      ).toEqual([
        { origin: app1Primary, appId: 'public-detail-app', env: 'local', revoked: 0, isCanonical: 1 },
        { origin: app1Alias, appId: 'public-detail-app', env: 'local', revoked: 0, isCanonical: 0 },
        { origin: app2Primary, appId: 'atlas-directory-app', env: 'local', revoked: 0, isCanonical: 1 },
        { origin: app2Alias, appId: 'atlas-directory-app', env: 'local', revoked: 0, isCanonical: 0 },
      ]);

      // 记录启动前目录库哈希，验证运行期只读不写库
      const dbShaBeforeLaunch = sha256File(dbPath);

      // 3. 经标准 launcher（不传 ports，自动按目录全部非撤销入口启动）
      const catalogView = listLauncherEntries(dbPath);
      expect(catalogView.canonicalOrigin, '多 App 目录不得把 App1 标成单一全局 canonicalOrigin').toBeNull();
      expect(catalogView.apps.map((a) => ({ appId: a.appId, canonicalOrigin: a.canonicalOrigin }))).toEqual([
        { appId: 'public-detail-app', canonicalOrigin: app1Primary },
        { appId: 'atlas-directory-app', canonicalOrigin: app2Primary },
      ]);

      launched = await launchDev({ dbPath, workDir });
      expect(launched.entries.map((e) => e.origin)).toEqual([
        app1Primary,
        app1Alias,
        app2Primary,
        app2Alias,
      ]);
      expect(launched.canonicalOrigin, '多 App launchDev.canonicalOrigin 应为 null（避免把 App1 标为全局 canonical）').toBeNull();
      expect(
        launched.entries.map((e) => ({
          origin: e.origin,
          appId: e.appId,
          environment: e.environment,
          canonicalOrigin: e.canonicalOrigin,
          isCanonical: e.isCanonical,
        })),
      ).toEqual([
        {
          origin: app1Primary,
          appId: 'public-detail-app',
          environment: 'local',
          canonicalOrigin: app1Primary,
          isCanonical: true,
        },
        {
          origin: app1Alias,
          appId: 'public-detail-app',
          environment: 'local',
          canonicalOrigin: app1Primary,
          isCanonical: false,
        },
        {
          origin: app2Primary,
          appId: 'atlas-directory-app',
          environment: 'local',
          canonicalOrigin: app2Primary,
          isCanonical: true,
        },
        {
          origin: app2Alias,
          appId: 'atlas-directory-app',
          environment: 'local',
          canonicalOrigin: app2Primary,
          isCanonical: false,
        },
      ]);
      expect(launched.apps).toHaveLength(2);
      expect(launched.apps[0]!.appId).toBe('public-detail-app');
      expect(launched.apps[0]!.canonicalOrigin).toBe(app1Primary);
      expect(launched.apps[0]!.entries.map((e) => e.origin)).toEqual([app1Primary, app1Alias]);
      expect(launched.apps[1]!.appId).toBe('atlas-directory-app');
      expect(launched.apps[1]!.canonicalOrigin).toBe(app2Primary);
      expect(launched.apps[1]!.entries.map((e) => e.origin)).toEqual([app2Primary, app2Alias]);

      const activeSummary = formatLaunchSummary(launched);
      expect(activeSummary).toBe(
        [
          'aiapp-core dev server',
          `[public-detail-app / local] canonical: ${app1Primary}`,
          `  ${app1Primary} (canonical)`,
          `  ${app1Alias}`,
          `[atlas-directory-app / local] canonical: ${app2Primary}`,
          `  ${app2Primary} (canonical)`,
          `  ${app2Alias}`,
          `AIAPP_DEV_URL=${app1Primary}`,
        ].join('\n'),
      );

      // 4. Phase A：2 App × 2 入口完整 loopback HTTP 访客视角矩阵验证
      const matrix = [
        {
          label: 'app1-primary',
          origin: app1Primary,
          ownPrimary: app1Primary,
          ownAlias: app1Alias,
          otherPrimary: app2Primary,
          otherAlias: app2Alias,
          ownRelease: app1Built.releaseId,
          otherRelease: app2Built.releaseId,
          indexBytes: app1IndexBytes,
          detailBytes: app1DetailBytes,
          ownMarker: 'Public Detail Showcase',
          otherMarker: 'PUBLIC-MARKER-ATLAS-DETAIL-R8',
          otherRootMarker: 'PUBLIC-MARKER-ATLAS-ROOT-R8',
        },
        {
          label: 'app1-alias',
          origin: app1Alias,
          ownPrimary: app1Primary,
          ownAlias: app1Alias,
          otherPrimary: app2Primary,
          otherAlias: app2Alias,
          ownRelease: app1Built.releaseId,
          otherRelease: app2Built.releaseId,
          indexBytes: app1IndexBytes,
          detailBytes: app1DetailBytes,
          ownMarker: 'Public Detail Showcase',
          otherMarker: 'PUBLIC-MARKER-ATLAS-DETAIL-R8',
          otherRootMarker: 'PUBLIC-MARKER-ATLAS-ROOT-R8',
        },
        {
          label: 'app2-primary',
          origin: app2Primary,
          ownPrimary: app2Primary,
          ownAlias: app2Alias,
          otherPrimary: app1Primary,
          otherAlias: app1Alias,
          ownRelease: app2Built.releaseId,
          otherRelease: app1Built.releaseId,
          indexBytes: app2IndexBytes,
          detailBytes: app2DetailBytes,
          ownMarker: 'PUBLIC-MARKER-ATLAS-DETAIL-R8',
          otherMarker: 'Public Detail Showcase',
          otherRootMarker: 'Public Detail Showcase',
        },
        {
          label: 'app2-alias',
          origin: app2Alias,
          ownPrimary: app2Primary,
          ownAlias: app2Alias,
          otherPrimary: app1Primary,
          otherAlias: app1Alias,
          ownRelease: app2Built.releaseId,
          otherRelease: app1Built.releaseId,
          indexBytes: app2IndexBytes,
          detailBytes: app2DetailBytes,
          ownMarker: 'PUBLIC-MARKER-ATLAS-DETAIL-R8',
          otherMarker: 'Public Detail Showcase',
          otherRootMarker: 'Public Detail Showcase',
        },
      ] as const;

      for (const row of matrix) {
        const rootRes = await httpGet(`${row.origin}/`);
        expect(rootRes.status, `${row.label} GET / status`).toBe(200);
        expect(rootRes.release, `${row.label} GET / x-aiapp-release`).toBe(row.ownRelease);
        expect(rootRes.release, `${row.label} GET / release 不得为另一 App`).not.toBe(row.otherRelease);
        expect(rootRes.serverTimingPage, `${row.label} GET / Server-Timing`).toBe(row.ownRelease);
        expect(rootRes.link, `${row.label} GET / canonical Link`).toBe(`<${row.ownPrimary}/>; rel="canonical"`);
        expect(
          Buffer.compare(rootRes.body, resolveRelativeCanonicalLinkBuffer(row.indexBytes, row.ownPrimary)),
          `${row.label} GET / 字节必须匹配本 App 制品`,
        ).toBe(0);
        expect(rootRes.text, `${row.label} GET / 不得含另一 App 标记`).not.toContain(row.otherRootMarker);

        const detailRes = await httpGet(`${row.origin}/detail`);
        expect(detailRes.status, `${row.label} GET /detail status`).toBe(200);
        expect(detailRes.release, `${row.label} GET /detail x-aiapp-release`).toBe(row.ownRelease);
        expect(detailRes.release, `${row.label} GET /detail release 不得为另一 App`).not.toBe(row.otherRelease);
        expect(detailRes.serverTimingPage, `${row.label} GET /detail Server-Timing`).toBe(row.ownRelease);
        expect(detailRes.link, `${row.label} GET /detail 完整路径 canonical Link`).toBe(
          `<${row.ownPrimary}/detail>; rel="canonical"`,
        );
        expect(Buffer.compare(detailRes.body, row.detailBytes), `${row.label} GET /detail 字节必须匹配本 App 制品`).toBe(0);
        expect(detailRes.text, `${row.label} GET /detail 应含本 App 公开标识`).toContain(row.ownMarker);
        expect(detailRes.text, `${row.label} GET /detail 不得含另一 App 公开标识`).not.toContain(row.otherMarker);

        const sitemapRes = await httpGet(`${row.origin}/sitemap.xml`);
        expect(sitemapRes.status, `${row.label} GET /sitemap.xml status`).toBe(200);
        expect(sitemapRes.release, `${row.label} GET /sitemap.xml x-aiapp-release`).toBe(row.ownRelease);
        const locs = extractSitemapLocs(sitemapRes.text);
        const expectedLocs = row.label.startsWith('app1-') ? [] : [`${row.ownPrimary}/`];
        expect(locs, `${row.label} sitemap 应符合各 App 自身的索引策略`).toEqual(expectedLocs);
        expect(sitemapRes.text, `${row.label} sitemap 不得包含 /detail`).not.toContain('/detail');
        expect(sitemapRes.text, `${row.label} sitemap 不得包含本 App 别名`).not.toContain(row.ownAlias);
        expect(sitemapRes.text, `${row.label} sitemap 不得包含另一 App 主入口`).not.toContain(row.otherPrimary);
        expect(sitemapRes.text, `${row.label} sitemap 不得包含另一 App 别名`).not.toContain(row.otherAlias);

        const missingRes = await httpGet(`${row.origin}/nonexistent-z17-route`);
        expect(missingRes.status, `${row.label} 未知路径应 404`).toBe(404);
        expect(missingRes.body.byteLength, `${row.label} 404 应为空体`).toBe(0);
      }

      assertZeroHostDispatch(launched, 'Phase A (all 4 active)');
      expect(sha256File(dbPath), '运行期与 launcher 不得改写目录库').toBe(dbShaBeforeLaunch);

      // 5. Phase B：热缓存状态下撤销 App1 主入口 -> App1 主入口 410、App1 别名无 Link 且 sitemap 回退别名、App2 主副入口完全不变
      const revokeRes = revokeEntry({ dbPath, origin: app1Primary });
      expect(revokeRes.revoked).toBe(true);
      expect(revokeRes.bindingGeneration).toBe(1);

      // App1 primary -> 全线 410，不吐缓存正文，无 release/Link
      for (const route of ['/', '/detail', '/sitemap.xml'] as const) {
        const res = await httpGet(`${app1Primary}${route}`);
        expect(res.status, `撤销后 App1 主入口 ${route} 应 410`).toBe(410);
        expect(res.release, `撤销后 App1 主入口 ${route} 不得带 x-aiapp-release`).toBeNull();
        expect(res.link, `撤销后 App1 主入口 ${route} 不得带 Link`).toBeNull();
        expect(res.text, `撤销后 App1 主入口 ${route} 不得泄漏缓存正文`).not.toContain('Public Detail Showcase');
      }

      // App1 alias -> 200，仍为 App1 正文与 release，但无 Link（不复活 App1 主入口，不串用 App2 主入口），sitemap 回退到 App1 别名
      const app1AliasRootAfter = await httpGet(`${app1Alias}/`);
      expect(app1AliasRootAfter.status).toBe(200);
      expect(app1AliasRootAfter.release).toBe(app1Built.releaseId);
      expect(app1AliasRootAfter.link, '撤销 App1 主入口后 App1 别名 / 不得带 Link 头').toBeNull();
      expect(
        Buffer.compare(app1AliasRootAfter.body, resolveRelativeCanonicalLinkBuffer(app1IndexBytes, app1Alias)),
      ).toBe(0);

      const app1AliasDetailAfter = await httpGet(`${app1Alias}/detail`);
      expect(app1AliasDetailAfter.status).toBe(200);
      expect(app1AliasDetailAfter.release).toBe(app1Built.releaseId);
      expect(app1AliasDetailAfter.link, '撤销 App1 主入口后 App1 别名 /detail 不得带 Link 头').toBeNull();
      expect(Buffer.compare(app1AliasDetailAfter.body, app1DetailBytes)).toBe(0);

      const app1AliasSitemapAfter = await httpGet(`${app1Alias}/sitemap.xml`);
      expect(app1AliasSitemapAfter.status).toBe(200);
      expect(app1AliasSitemapAfter.release).toBe(app1Built.releaseId);
      expect(extractSitemapLocs(app1AliasSitemapAfter.text)).toEqual([]);
      expect(app1AliasSitemapAfter.text).not.toContain(app1Primary);
      expect(app1AliasSitemapAfter.text).not.toContain(app2Primary);
      expect(app1AliasSitemapAfter.text).not.toContain(app2Alias);

      // App2 primary & alias -> 入口、正文、release、完整 canonical、sitemap 完全不变！
      for (const [label, origin] of [
        ['app2-primary-after-revoke', app2Primary],
        ['app2-alias-after-revoke', app2Alias],
      ] as const) {
        const rootRes = await httpGet(`${origin}/`);
        expect(rootRes.status, `${label} GET /`).toBe(200);
        expect(rootRes.release, `${label} GET / release`).toBe(app2Built.releaseId);
        expect(rootRes.link, `${label} GET / canonical`).toBe(`<${app2Primary}/>; rel="canonical"`);
        expect(Buffer.compare(rootRes.body, app2IndexBytes), `${label} GET / 字节不变`).toBe(0);

        const detailRes = await httpGet(`${origin}/detail`);
        expect(detailRes.status, `${label} GET /detail`).toBe(200);
        expect(detailRes.release, `${label} GET /detail release`).toBe(app2Built.releaseId);
        expect(detailRes.link, `${label} GET /detail canonical`).toBe(`<${app2Primary}/detail>; rel="canonical"`);
        expect(Buffer.compare(detailRes.body, app2DetailBytes), `${label} GET /detail 字节不变`).toBe(0);
        expect(detailRes.text).toContain('PUBLIC-MARKER-ATLAS-DETAIL-R8');
        expect(detailRes.text).not.toContain('Public Detail Showcase');

        const sitemapRes = await httpGet(`${origin}/sitemap.xml`);
        expect(sitemapRes.status, `${label} GET /sitemap.xml`).toBe(200);
        expect(sitemapRes.release, `${label} GET /sitemap.xml release`).toBe(app2Built.releaseId);
        expect(extractSitemapLocs(sitemapRes.text)).toEqual([`${app2Primary}/`]);
      }

      // 核对 DB is_canonical 旗标未被撤销改写
      const controlRowsAfter = listControlEntries(dbPath);
      expect(
        controlRowsAfter.map((r) => ({
          origin: r.origin,
          appId: r.appId,
          revoked: r.revoked,
          isCanonical: r.isCanonical,
        })),
      ).toEqual([
        { origin: app1Primary, appId: 'public-detail-app', revoked: 1, isCanonical: 1 },
        { origin: app1Alias, appId: 'public-detail-app', revoked: 0, isCanonical: 0 },
        { origin: app2Primary, appId: 'atlas-directory-app', revoked: 0, isCanonical: 1 },
        { origin: app2Alias, appId: 'atlas-directory-app', revoked: 0, isCanonical: 0 },
      ]);
      assertZeroHostDispatch(launched, 'Phase B (after revoking App1 primary)');

      // 6. Phase C：关闭并重启 launcher，仅启动 3 个存活入口，摘要精确按 App 区分 (none) 与 app2Primary
      await launched.close();
      launched = undefined;
      await expectPortBindable(p1Primary);

      const dbShaBeforeRestart = sha256File(dbPath);
      restarted = await launchDev({ dbPath, workDir });
      expect(restarted.entries.map((e) => e.origin)).toEqual([app1Alias, app2Primary, app2Alias]);
      await expectPortBindable(p1Primary);
      expect(
        restarted.canonicalOrigin,
        '撤销 App1 主入口重启后，多 App launchDev.canonicalOrigin 不得静默漂移为 App2 主入口',
      ).toBeNull();
      expect(
        restarted.apps.map((a) => ({
          appId: a.appId,
          environment: a.environment,
          canonicalOrigin: a.canonicalOrigin,
          origins: a.entries.map((e) => ({ origin: e.origin, isCanonical: e.isCanonical })),
          registeredOrigins: a.registeredOrigins,
        })),
      ).toEqual([
        {
          appId: 'public-detail-app',
          environment: 'local',
          canonicalOrigin: null,
          origins: [{ origin: app1Alias, isCanonical: false }],
          registeredOrigins: [app1Primary, app1Alias],
        },
        {
          appId: 'atlas-directory-app',
          environment: 'local',
          canonicalOrigin: app2Primary,
          origins: [
            { origin: app2Primary, isCanonical: true },
            { origin: app2Alias, isCanonical: false },
          ],
          registeredOrigins: [app2Primary, app2Alias],
        },
      ]);

      const restartedSummary = formatLaunchSummary(restarted);
      expect(restartedSummary).toBe(
        [
          'aiapp-core dev server',
          '[public-detail-app / local] canonical: (none)',
          `  ${app1Alias}`,
          `[atlas-directory-app / local] canonical: ${app2Primary}`,
          `  ${app2Primary} (canonical)`,
          `  ${app2Alias}`,
          `AIAPP_DEV_URL=${app1Alias}`,
        ].join('\n'),
      );

      // 重启后再次验证存活入口 HTTP 与零派发 + 目录库只读
      const restartedApp1Alias = await httpGet(`${app1Alias}/detail`);
      expect(restartedApp1Alias.status).toBe(200);
      expect(restartedApp1Alias.release).toBe(app1Built.releaseId);
      expect(restartedApp1Alias.link).toBeNull();

      const restartedApp2Alias = await httpGet(`${app2Alias}/detail`);
      expect(restartedApp2Alias.status).toBe(200);
      expect(restartedApp2Alias.release).toBe(app2Built.releaseId);
      expect(restartedApp2Alias.link).toBe(`<${app2Primary}/detail>; rel="canonical"`);

      assertZeroHostDispatch(restarted, 'Phase C (after launcher restart)');
      expect(sha256File(dbPath)).toBe(dbShaBeforeRestart);
    } finally {
      if (launched) await launched.close().catch(() => {});
      if (restarted) await restarted.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('M2: 单 App CLI 输出逐字节兼容（含撤销后）+ pre-0002 多 App 回退各自 canonical', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-z17-m2-'));
    const singleWorkDir = join(root, 'single-work');
    const singleDbPath = join(root, 'single.sqlite');
    mkdirSync(singleWorkDir, { recursive: true });

    let singleLaunched: LaunchResult | undefined;
    let singleRestarted: LaunchResult | undefined;
    try {
      // 2a. 单 App 双入口兼容校验
      const [pPrimary, pAlias] = (await pickDistinctPorts(2)) as [number, number];
      const primary = `http://127.0.0.1:${pPrimary}`;
      const alias = `http://127.0.0.1:${pAlias}`;

      const appJsonPath = join(root, 'single-app.json');
      writeFileSync(
        appJsonPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            id: 'public-detail-app',
            name: 'Public Detail Showcase',
            environment: 'local',
            domains: [primary, alias],
            plugins: [
              {
                id: 'pd-plugin',
                version: '1.0.0',
                exports: ['shell', 'public-detail', 'client', 'host'],
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      await buildApp({
        appJsonPath,
        workDir: singleWorkDir,
        pluginDirs: { 'pd-plugin': SHIPPED_PUBLIC_DETAIL_PLUGIN_DIR },
      });
      initHello({ dbPath: singleDbPath, workDir: singleWorkDir, allowedOrigins: [primary, alias] });

      const singleCatalog = listLauncherEntries(singleDbPath);
      expect(singleCatalog.canonicalOrigin).toBe(primary);
      expect(singleCatalog.apps).toHaveLength(1);
      expect(singleCatalog.apps[0]!.canonicalOrigin).toBe(primary);

      singleLaunched = await launchDev({ dbPath: singleDbPath, workDir: singleWorkDir });
      expect(singleLaunched.canonicalOrigin, '单 App 保持 canonicalOrigin 向后兼容').toBe(primary);
      expect(singleLaunched.apps).toHaveLength(1);
      expect(singleLaunched.entries.map((e) => e.isCanonical)).toEqual([true, false]);

      // 与既有 scripts/dev.ts 单 App 输出逐字节一致
      expect(formatLaunchSummary(singleLaunched)).toBe(
        [
          'aiapp-core dev server',
          `  ${primary} (canonical)`,
          `  ${alias}`,
          `AIAPP_DEV_URL=${primary}`,
        ].join('\n'),
      );
      // 自定义 header 与 scripts/dev-demo.ts 单 App 输出逐字节一致
      expect(
        formatLaunchSummary(singleLaunched, {
          header: 'aiapp-core dev-demo server (loopback 127.0.0.1 only, user=demo-alice)',
        }),
      ).toBe(
        [
          'aiapp-core dev-demo server (loopback 127.0.0.1 only, user=demo-alice)',
          `  ${primary} (canonical)`,
          `  ${alias}`,
          `AIAPP_DEV_URL=${primary}`,
        ].join('\n'),
      );

      await singleLaunched.close();
      singleLaunched = undefined;

      // 单 App 撤销主入口后重启
      revokeEntry({ dbPath: singleDbPath, origin: primary });
      singleRestarted = await launchDev({ dbPath: singleDbPath, workDir: singleWorkDir });
      expect(singleRestarted.canonicalOrigin).toBeNull();
      expect(singleRestarted.apps).toHaveLength(1);
      expect(singleRestarted.apps[0]!.canonicalOrigin).toBeNull();
      expect(singleRestarted.entries.map((e) => ({ origin: e.origin, isCanonical: e.isCanonical }))).toEqual([
        { origin: alias, isCanonical: false },
      ]);
      expect(formatLaunchSummary(singleRestarted)).toBe(
        ['aiapp-core dev server', `  ${alias}`, `AIAPP_DEV_URL=${alias}`].join('\n'),
      );
      await singleRestarted.close();
      singleRestarted = undefined;

      // 2b. pre-0002 无 is_canonical 列的多 App 历史库回退：每个 App 按各自 lock.app.domains[0] 解析
      const legacyDbPath = join(root, 'legacy-0001.sqlite');
      const legacyWorkDir = join(root, 'legacy-work');
      mkdirSync(legacyWorkDir, { recursive: true });
      const legacySql = readFileSync(join(repoRoot, 'db', 'migrations', '0001_init.sql'), 'utf8');

      const [lp1, lp2, lp3, lp4] = (await pickDistinctPorts(4)) as [number, number, number, number];
      const lo1a = `http://127.0.0.1:${lp1}`;
      const lo1b = `http://127.0.0.1:${lp2}`;
      const lo2a = `http://127.0.0.1:${lp3}`;
      const lo2b = `http://127.0.0.1:${lp4}`;

      const legApp1Path = join(root, 'legacy-app1.json');
      writeFileSync(
        legApp1Path,
        `${JSON.stringify({
          schemaVersion: 1,
          id: 'legacy-alpha',
          name: 'Legacy Alpha',
          environment: 'local',
          domains: [lo1a, lo1b],
          plugins: [{ id: 'pd-plugin', version: '1.0.0', exports: ['shell'] }],
        })}\n`,
        'utf8',
      );
      const legBuilt1 = await buildApp({
        appJsonPath: legApp1Path,
        workDir: legacyWorkDir,
        pluginDirs: { 'pd-plugin': SHIPPED_PUBLIC_DETAIL_PLUGIN_DIR },
      });

      const legApp2Path = join(root, 'legacy-app2.json');
      writeFileSync(
        legApp2Path,
        `${JSON.stringify({
          schemaVersion: 1,
          id: 'legacy-beta',
          name: 'Legacy Beta',
          environment: 'local',
          domains: [lo2a, lo2b],
          plugins: [{ id: 'pd-plugin', version: '1.0.0', exports: ['shell'] }],
        })}\n`,
        'utf8',
      );
      const legBuilt2 = await buildApp({
        appJsonPath: legApp2Path,
        workDir: legacyWorkDir,
        pluginDirs: { 'pd-plugin': SHIPPED_PUBLIC_DETAIL_PLUGIN_DIR },
      });

      const legacyDb = new DatabaseSync(legacyDbPath);
      try {
        legacyDb.exec(legacySql);
        const now = new Date().toISOString();
        for (const built of [legBuilt1, legBuilt2]) {
          legacyDb.prepare('INSERT INTO apps(id, name, created_at) VALUES (?, ?, ?)').run(
            built.lock.app.id,
            built.lock.app.id,
            now,
          );
          legacyDb
            .prepare(
              'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            )
            .run(
              built.releaseId,
              built.lock.app.id,
              built.lock.app.environment,
              built.lock.kernel.version,
              built.releaseId,
              canonicalJson(built.lock),
              now,
            );
          legacyDb
            .prepare(
              'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 0)',
            )
            .run(built.lock.app.id, built.lock.app.environment, built.releaseId);
          for (const domain of built.lock.app.domains) {
            legacyDb
              .prepare(
                'INSERT INTO entries(origin, app_id, environment, revoked, created_at) VALUES (?, ?, ?, 0, ?)',
              )
              .run(domain, built.lock.app.id, built.lock.app.environment, now);
          }
        }
      } finally {
        legacyDb.close();
      }

      const legacyView = listLauncherEntries(legacyDbPath);
      expect(legacyView.canonicalOrigin).toBeNull();
      expect(legacyView.apps.map((a) => ({ appId: a.appId, canonicalOrigin: a.canonicalOrigin }))).toEqual([
        { appId: 'legacy-alpha', canonicalOrigin: lo1a },
        { appId: 'legacy-beta', canonicalOrigin: lo2a },
      ]);
    } finally {
      if (singleLaunched) await singleLaunched.close().catch(() => {});
      if (singleRestarted) await singleRestarted.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('M3: 异构对照 — App1 有 public-detail、App2 无 public-detail 时 App2 /detail 严格 404 且不串 App1 内容/canonical', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aiapp-z17-m3-'));
    const workDir = join(root, 'work');
    const dbPath = join(root, 'catalog.sqlite');
    mkdirSync(workDir, { recursive: true });

    let launched: LaunchResult | undefined;
    try {
      const [p1a, p1b, p2a, p2b] = (await pickDistinctPorts(4)) as [number, number, number, number];
      const app1Primary = `http://127.0.0.1:${p1a}`;
      const app1Alias = `http://127.0.0.1:${p1b}`;
      const app2Primary = `http://127.0.0.1:${p2a}`;
      const app2Alias = `http://127.0.0.1:${p2b}`;

      // App1：含 public-detail
      const app1Json = join(root, 'app1.json');
      writeFileSync(
        app1Json,
        `${JSON.stringify({
          schemaVersion: 1,
          id: 'public-detail-app',
          name: 'Public Detail Showcase',
          environment: 'local',
          domains: [app1Primary, app1Alias],
          plugins: [{ id: 'pd-plugin', version: '1.0.0', exports: ['shell', 'public-detail'] }],
        })}\n`,
        'utf8',
      );
      const b1 = await buildApp({
        appJsonPath: app1Json,
        workDir,
        pluginDirs: { 'pd-plugin': SHIPPED_PUBLIC_DETAIL_PLUGIN_DIR },
      });
      initHello({ dbPath, workDir, allowedOrigins: [app1Primary, app1Alias] });

      // App2：仅 shell，无 public-detail
      const peerPluginDir = stageShellOnlyPeerPlugin(root);
      const app2Json = join(root, 'app2.json');
      writeFileSync(
        app2Json,
        `${JSON.stringify({
          schemaVersion: 1,
          id: 'shell-only-peer-app',
          name: 'Shell-Only Peer App',
          environment: 'local',
          domains: [app2Primary, app2Alias],
          plugins: [{ id: 'shell-only-peer-plugin', version: '1.0.0', exports: ['shell'] }],
        })}\n`,
        'utf8',
      );
      const b2 = await buildApp({
        appJsonPath: app2Json,
        workDir,
        pluginDirs: { 'shell-only-peer-plugin': peerPluginDir },
      });
      initHello({ dbPath, workDir, allowedOrigins: [app2Primary, app2Alias] });

      launched = await launchDev({ dbPath, workDir });
      expect(launched.entries).toHaveLength(4);
      expect(launched.canonicalOrigin).toBeNull();
      expect(launched.apps.map((a) => ({ appId: a.appId, canonicalOrigin: a.canonicalOrigin }))).toEqual([
        { appId: 'public-detail-app', canonicalOrigin: app1Primary },
        { appId: 'shell-only-peer-app', canonicalOrigin: app2Primary },
      ]);

      // App1 主副入口 /detail 均 200 且 canonical 为 app1Primary/detail
      for (const origin of [app1Primary, app1Alias]) {
        const detail = await httpGet(`${origin}/detail`);
        expect(detail.status).toBe(200);
        expect(detail.release).toBe(b1.releaseId);
        expect(detail.link).toBe(`<${app1Primary}/detail>; rel="canonical"`);
        expect(detail.text).toContain('Public Detail Showcase');
      }

      // App2 主副入口 /detail 严格 404 空响应体、无 Link；GET / 与 sitemap 仅归属 App2
      for (const origin of [app2Primary, app2Alias]) {
        const detail = await httpGet(`${origin}/detail`);
        expect(detail.status, `App2 (${origin}) 无 public-detail 时 /detail 必须 404`).toBe(404);
        expect(detail.body.byteLength, `App2 (${origin}) /detail 404 必须 0 字节`).toBe(0);
        expect(detail.link, `App2 (${origin}) /detail 404 不得带 Link 头`).toBeNull();

        const rootRes = await httpGet(`${origin}/`);
        expect(rootRes.status).toBe(200);
        expect(rootRes.release).toBe(b2.releaseId);
        expect(rootRes.link).toBe(`<${app2Primary}/>; rel="canonical"`);
        expect(rootRes.text).toContain('PUBLIC-MARKER-SHELL-ONLY-PEER-R8');
        expect(rootRes.text).not.toContain('Public Detail Showcase');

        const sitemapRes = await httpGet(`${origin}/sitemap.xml`);
        expect(sitemapRes.status).toBe(200);
        expect(extractSitemapLocs(sitemapRes.text)).toEqual([`${app2Primary}/`]);
      }

      assertZeroHostDispatch(launched, 'M3 heterogeneous contrast');
    } finally {
      if (launched) await launched.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});
