/**
 * Black-box browser acceptance, round 9 (Z31 / F11) — author-selected static
 * public pages (`publicPages` -> `/guide/start` + distinct second page), dual
 * loopback entries, full-URL canonical Link, JS-disabled rendering, zero host
 * dispatch, exact-path 404, hot-cache revocation (410), legacy `/detail`
 * control (both absent and coexisting), and unchanged `sitemap.xml` rules.
 *
 * Exclusive scope: `tests/public-guide-route-r9/**`.
 * Verified discovered by `playwright.config.ts` (`testDir: 'tests'`, recursive).
 *
 * Fixture resolution policy ("按应然写，允许先红"):
 * - When Z30's shipped example (`examples/public-guide/app.json`) exists in
 *   `repoRoot`, the suite builds and serves that real shipped example directly.
 * - While running in an isolated pre-integration tree where Z30 has not yet
 *   landed, the suite falls back explicitly to the isomorphic fixture under
 *   `tests/public-guide-route-r9/fixture/` (real declaration + two distinct
 *   `public-page` static HTML exports + dual loopback entries) and records the
 *   active source in Playwright test annotations.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { ServerStats } from '../helpers/contracts.js';
import { listEntriesViaModule, revokeViaAdminCommand } from '../helpers/adminCommand.js';
import {
  launchScenarioServers,
  type LaunchedServers,
  type ScenarioServer,
} from '../helpers/launchScenario.js';
import {
  loadBuildModule,
  loadControlModule,
  loadKernelAdminModule,
  repoRoot,
} from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(THIS_DIR, 'fixture');
const SHIPPED_GUIDE_EXAMPLE_DIR = join(repoRoot, 'examples', 'public-guide');

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;
const SERVER_TIMING_PAGE_RE = /aiapppage\s*;\s*desc="([^"]+)"/i;
const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/gi;

interface ResolvedPublicPageSpec {
  path: string;
  exportName: string;
  pluginId: string;
  htmlPath: string;
}

interface GuideSourceBundle {
  sourceKind: 'shipped-z30' | 'isomorphic-fixture';
  sourceLabel: string;
  appJsonPath: string;
  pluginDirs: Record<string, string>;
  usesDshKernel: boolean;
  dshKernelVersion?: string;
  publicPages: ResolvedPublicPageSpec[];
  startPage: ResolvedPublicPageSpec;
  secondPage: ResolvedPublicPageSpec;
  hasPublicDetail: boolean;
}

interface GuideScenario {
  root: string;
  workDir: string;
  dbPath: string;
  appJsonPath: string;
  pluginDirs: Record<string, string>;
  origins: [string, string];
  ports: [number, number];
  usesDshKernel: boolean;
  dshKernelVersion?: string;
  sourceKind: 'shipped-z30' | 'isomorphic-fixture';
  sourceLabel: string;
  startPage: ResolvedPublicPageSpec;
  secondPage: ResolvedPublicPageSpec;
  detailHtmlPath?: string;
}

function parseCanonicalLink(header: string | undefined): { rawUrl: string; url: URL } | undefined {
  if (!header) return undefined;
  const match = LINK_CANONICAL_RE.exec(header);
  if (match === null || match[1] === undefined) return undefined;
  try {
    return { rawUrl: match[1], url: new URL(match[1]) };
  } catch {
    return undefined;
  }
}

function parseServerTimingPageRelease(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = SERVER_TIMING_PAGE_RE.exec(header);
  return match?.[1];
}

function extractSitemapLocs(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(SITEMAP_LOC_RE)) {
    if (match[1] !== undefined) {
      locs.push(match[1].trim());
    }
  }
  return locs;
}

function statsOf(server: ScenarioServer): ServerStats {
  if (server.stats === undefined) {
    throw new Error('当前启动路径不提供进程内 stats()，需要 requireProcessStats 启动');
  }
  return server.stats();
}

function assertZeroHostDispatchStats(stats: ServerStats | Record<string, unknown>, label: string): void {
  const rec = stats as Record<string, unknown>;
  expect(rec['hostDispatches'], `${label}: hostDispatches 必须为 0`).toBe(0);
  expect(rec['hostModuleLoads'], `${label}: hostModuleLoads 必须为 0`).toBe(0);
  expect(rec['loaderBinds'] ?? 0, `${label}: loaderBinds 必须为 0`).toBe(0);
  expect(rec['businessDispatches'] ?? 0, `${label}: businessDispatches 必须为 0`).toBe(0);
  expect(rec['serviceDispatches'] ?? 0, `${label}: serviceDispatches 必须为 0`).toBe(0);
  expect(rec['hostLastDispatch'], `${label}: hostLastDispatch 必须为 null`).toBeNull();
}

function rawHttpGet(
  port: number,
  reqPath: string,
  hostHeader: string,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: reqPath,
        headers: { host: hostHeader },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function allocateTwoDistinctPorts(): Promise<[number, number]> {
  const portA = await pickPort();
  let portB = await pickPort();
  while (portB === portA) {
    portB = await pickPort();
  }
  return [portA, portB];
}

/**
 * Resolve either the shipped Z30 example (`examples/public-guide/`) when present
 * or the isomorphic fallback fixture (`tests/public-guide-route-r9/fixture/`).
 */
function resolveGuideSourceBundle(): GuideSourceBundle {
  const shippedAppJson = join(SHIPPED_GUIDE_EXAMPLE_DIR, 'app.json');
  const useShipped = existsSync(shippedAppJson);
  const baseDir = useShipped ? SHIPPED_GUIDE_EXAMPLE_DIR : FIXTURE_DIR;
  const sourceKind: GuideSourceBundle['sourceKind'] = useShipped
    ? 'shipped-z30'
    : 'isomorphic-fixture';
  const sourceLabel = useShipped
    ? 'examples/public-guide/app.json (Z30 shipped example)'
    : 'tests/public-guide-route-r9/fixture/app.json (isomorphic fallback; Z30 not yet present)';

  const appJsonPath = join(baseDir, 'app.json');
  const parsed = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
    dshKernel?: { version?: string } | null;
    plugins?: Array<{ id?: string; version?: string; exports?: string[] }>;
    publicPages?: Array<{
      path?: string;
      exportName?: string;
      export?: string;
      plugin?: string;
      pluginId?: string;
    }>;
  };

  const candidates: string[] = [];
  const singlePluginDir = join(baseDir, 'plugin');
  if (existsSync(join(singlePluginDir, 'plugin.json'))) {
    candidates.push(singlePluginDir);
  }
  const pluginsSubdir = join(baseDir, 'plugins');
  if (existsSync(pluginsSubdir)) {
    for (const entry of readdirSync(pluginsSubdir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dir = join(pluginsSubdir, entry.name);
        if (existsSync(join(dir, 'plugin.json'))) {
          candidates.push(dir);
        }
      }
    }
  }

  const byId = new Map<
    string,
    { dir: string; exports: Record<string, { kind?: string; entry?: string }> }
  >();
  for (const dir of candidates) {
    const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')) as {
      id?: string;
      exports?: Record<string, { kind?: string; entry?: string }>;
    };
    if (typeof manifest.id === 'string' && !byId.has(manifest.id)) {
      byId.set(manifest.id, { dir, exports: manifest.exports ?? {} });
    }
  }

  const pluginDirs: Record<string, string> = {};
  let hasPublicDetail = false;
  for (const ref of parsed.plugins ?? []) {
    if (typeof ref.id !== 'string') continue;
    const found = byId.get(ref.id);
    if (found === undefined) {
      throw new Error(`${sourceLabel} 引用了未知插件 "${ref.id}"`);
    }
    pluginDirs[ref.id] = found.dir;
    for (const expName of ref.exports ?? []) {
      if (found.exports[expName]?.kind === 'public-detail') {
        hasPublicDetail = true;
      }
    }
  }

  const resolvedPages: ResolvedPublicPageSpec[] = [];
  for (const pageDecl of parsed.publicPages ?? []) {
    const pagePath = pageDecl.path;
    const exportName = pageDecl.exportName ?? pageDecl.export;
    if (typeof pagePath !== 'string' || typeof exportName !== 'string') continue;
    const explicitPlugin = pageDecl.plugin ?? pageDecl.pluginId;
    let matchedPluginId: string | undefined;
    let htmlPath: string | undefined;

    for (const ref of parsed.plugins ?? []) {
      if (typeof ref.id !== 'string') continue;
      if (explicitPlugin !== undefined && ref.id !== explicitPlugin) continue;
      const found = byId.get(ref.id);
      const exportDecl = found?.exports[exportName];
      if (found !== undefined && exportDecl !== undefined && typeof exportDecl.entry === 'string') {
        matchedPluginId = ref.id;
        htmlPath = join(found.dir, exportDecl.entry);
        break;
      }
    }
    if (matchedPluginId === undefined || htmlPath === undefined || !existsSync(htmlPath)) {
      throw new Error(
        `${sourceLabel} 的 publicPages 项 (${pagePath} -> ${exportName}) 未找到对应静态 HTML 文件`,
      );
    }
    resolvedPages.push({
      path: pagePath,
      exportName,
      pluginId: matchedPluginId,
      htmlPath,
    });
  }

  const startPage = resolvedPages.find((p) => p.path === '/guide/start');
  const secondPage = resolvedPages.find((p) => p.path !== '/guide/start');
  if (startPage === undefined || secondPage === undefined) {
    throw new Error(
      `${sourceLabel} 必须至少声明 /guide/start 与另一个互异公开页，实际：${resolvedPages.map((p) => p.path).join(', ')}`,
    );
  }

  return {
    sourceKind,
    sourceLabel,
    appJsonPath,
    pluginDirs,
    usesDshKernel: parsed.dshKernel !== undefined && parsed.dshKernel !== null,
    dshKernelVersion:
      parsed.dshKernel && typeof parsed.dshKernel.version === 'string'
        ? parsed.dshKernel.version
        : undefined,
    publicPages: resolvedPages,
    startPage,
    secondPage,
    hasPublicDetail,
  };
}

function createGuideScenario(opts: {
  name: string;
  ports: [number, number];
  withPublicDetail: boolean;
}): GuideScenario {
  const source = resolveGuideSourceBundle();
  const root = mkdtempSync(join(tmpdir(), `aiapp-r9-guide-${opts.name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const origins: [string, string] = [
    `http://127.0.0.1:${opts.ports[0]}`,
    `http://127.0.0.1:${opts.ports[1]}`,
  ];

  const appDecl = JSON.parse(readFileSync(source.appJsonPath, 'utf8')) as {
    id?: string;
    domains?: string[];
    plugins?: Array<{ id: string; version: string; exports: string[] }>;
    [key: string]: unknown;
  };
  appDecl.domains = [...origins];

  let pluginDirs: Record<string, string> = { ...source.pluginDirs };
  let detailHtmlPath: string | undefined;

  if (opts.withPublicDetail) {
    // Derive the combined public-detail + publicPages declaration directly from
    // the active source (Z30 or isomorphic fixture) in an isolated temp copy so
    // the publicPages schema stays 100% aligned with Z30/Z27.
    const primaryPlugin = appDecl.plugins?.[0];
    if (primaryPlugin === undefined) {
      throw new Error(`${source.sourceLabel} 缺少 plugins[0]，无法构造 public-detail 共存对照`);
    }
    const origPluginDir = source.pluginDirs[primaryPlugin.id];
    if (origPluginDir === undefined) {
      throw new Error(`未找到插件目录：${primaryPlugin.id}`);
    }
    const stagedPluginDir = join(root, 'plugin-with-detail');
    cpSync(origPluginDir, stagedPluginDir, { recursive: true });

    detailHtmlPath = join(stagedPluginDir, 'detail.html');
    cpSync(join(FIXTURE_DIR, 'detail.html'), detailHtmlPath);

    const manifestPath = join(stagedPluginDir, 'plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      exports: Record<string, { kind: string; entry: string }>;
      [key: string]: unknown;
    };
    const detailExportName = manifest.exports['detail'] ? 'r9-control-detail' : 'detail';
    manifest.exports[detailExportName] = { kind: 'public-detail', entry: './detail.html' };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    if (!primaryPlugin.exports.includes(detailExportName)) {
      primaryPlugin.exports = [...primaryPlugin.exports, detailExportName];
    }
    appDecl.id = `${String(appDecl.id ?? 'public-guide')}-with-detail`;
    pluginDirs = { ...pluginDirs, [primaryPlugin.id]: stagedPluginDir };
  }

  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, `${JSON.stringify(appDecl, null, 2)}\n`, 'utf8');

  return {
    root,
    workDir,
    dbPath,
    appJsonPath,
    pluginDirs,
    origins,
    ports: opts.ports,
    usesDshKernel: source.usesDshKernel,
    dshKernelVersion: source.dshKernelVersion,
    sourceKind: source.sourceKind,
    sourceLabel: source.sourceLabel,
    startPage: source.startPage,
    secondPage: source.secondPage,
    detailHtmlPath,
  };
}

function cleanupDir(dir: string | undefined): void {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.describe('R9 自选公开页面主链路黑盒验收（items 1–4, 5a, 6）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: GuideScenario | undefined;
  let launched: LaunchedServers | undefined;
  let serverA: ScenarioServer | undefined;
  let serverB: ScenarioServer | undefined;
  let releaseId = '';
  let startBytesA: Buffer | undefined;
  let secondBytesA: Buffer | undefined;
  let startH1Text = '';

  test.afterAll(async () => {
    if (launched) await launched.close().catch(() => {});
    cleanupDir(scenario?.root);
  });

  test('R9.0 构建自选公开页面声明并初始化双入口（优先 Z30，未就绪回落同形夹具）', async () => {
    const ports = await allocateTwoDistinctPorts();
    scenario = createGuideScenario({
      name: 'main',
      ports,
      withPublicDetail: false,
    });

    test.info().annotations.push({
      type: 'fixture-source',
      description: `${scenario.sourceKind}: ${scenario.sourceLabel}`,
    });

    const sourceStartBytes = readFileSync(scenario.startPage.htmlPath);
    const sourceSecondBytes = readFileSync(scenario.secondPage.htmlPath);
    expect(
      sourceStartBytes.equals(sourceSecondBytes),
      '前置校验：两个公开页面导出源文件正文必须互异',
    ).toBe(false);

    const { buildApp } = await loadBuildModule();
    const built = await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: scenario.pluginDirs,
    });
    releaseId = built.releaseId;
    expect(releaseId, `releaseId 应为 sha256 内容摘要，实际：${releaseId}`).toMatch(DIGEST_RE);

    if (scenario.usesDshKernel) {
      const { prepareDshKernel } = await loadKernelAdminModule();
      prepareDshKernel({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        version: scenario.dshKernelVersion ?? '0.2.2-rc.4',
      });
    }

    const control = await loadControlModule();
    const initResult = await control.initHello({
      dbPath: scenario.dbPath,
      workDir: scenario.workDir,
      allowedOrigins: [...scenario.origins],
    });
    expect(initResult.releaseCreated, '首次 initHello 应创建发布').toBe(true);
    expect(initResult.releaseId, 'initHello releaseId 应等于 buildApp releaseId').toBe(releaseId);
    expect(initResult.entriesRegistered, '应按声明顺序登记双入口').toEqual([...scenario.origins]);

    const initialEntries = await listEntriesViaModule(scenario.dbPath);
    const rowA = initialEntries.find((row) => row.origin === scenario!.origins[0]);
    const rowB = initialEntries.find((row) => row.origin === scenario!.origins[1]);
    expect(rowA, 'entries 缺少主入口 A').toBeTruthy();
    expect(rowB, 'entries 缺少副入口 B').toBeTruthy();
    expect(Number(rowA!.isCanonical), '主入口 A 初始 is_canonical 应为 1').toBe(1);
    expect(Number(rowB!.isCanonical), '副入口 B 初始 is_canonical 应为 0').toBe(0);

    launched = await launchScenarioServers({
      dbPath: scenario.dbPath,
      workDir: scenario.workDir,
      ports: [...scenario.ports],
      requireProcessStats: true,
    });
    serverA = launched.servers[0];
    serverB = launched.servers[1];
    expect(serverA?.origin).toBe(scenario.origins[0]);
    expect(serverB?.origin).toBe(scenario.origins[1]);
  });

  test('R9.1 [验收项 1] 正常 GET /guide/start 与第二互异页：200、正文可读、x-aiapp-release、Server-Timing、双入口字节全等、canonical Link = 完整 <主入口>/guide/start', async ({
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;
    const secondPath = scenario!.secondPage.path;

    // 1. /guide/start on both entries
    const startResA = await request.get(`${originA}/guide/start`);
    const startResB = await request.get(`${originB}/guide/start`);

    expect(startResA.status(), '主入口 GET /guide/start 应返回 200').toBe(200);
    expect(startResB.status(), '副入口 GET /guide/start 应返回 200').toBe(200);

    expect(startResA.headers()['content-type'], '主入口 /guide/start 应返回 HTML').toContain('text/html');
    expect(startResB.headers()['content-type'], '副入口 /guide/start 应返回 HTML').toContain('text/html');

    expect(startResA.headers()['x-aiapp-release'], '主入口 x-aiapp-release 应等于 releaseId').toBe(
      releaseId,
    );
    expect(startResB.headers()['x-aiapp-release'], '副入口 x-aiapp-release 应等于 releaseId').toBe(
      releaseId,
    );

    expect(
      parseServerTimingPageRelease(startResA.headers()['server-timing']),
      `主入口 Server-Timing aiapppage 应等于 releaseId，实际：${startResA.headers()['server-timing']}`,
    ).toBe(releaseId);
    expect(
      parseServerTimingPageRelease(startResB.headers()['server-timing']),
      `副入口 Server-Timing aiapppage 应等于 releaseId，实际：${startResB.headers()['server-timing']}`,
    ).toBe(releaseId);

    const bodyStartA = await startResA.body();
    const bodyStartB = await startResB.body();
    const expectedStartBytes = readFileSync(scenario!.startPage.htmlPath);
    expect(bodyStartA.byteLength, '/guide/start 正文不应为空').toBeGreaterThan(0);
    expect(bodyStartB.equals(bodyStartA), '双入口 GET /guide/start 响应字节必须全等').toBe(true);
    expect(
      bodyStartA.equals(expectedStartBytes),
      'GET /guide/start 字节必须与源文件 start.html 逐字节一致',
    ).toBe(true);
    expect(bodyStartA.toString('utf8').toLowerCase(), '/guide/start 不得含 <script').not.toContain(
      '<script',
    );
    startBytesA = bodyStartA;

    const expectedStartCanonical = `${originA}/guide/start`;
    for (const [label, res] of [
      ['主入口 /guide/start', startResA],
      ['副入口 /guide/start', startResB],
    ] as const) {
      const linkHeader = res.headers()['link'];
      const parsedLink = parseCanonicalLink(linkHeader);
      expect(
        parsedLink,
        `${label} 应返回 RFC 6596 canonical Link，实际：${JSON.stringify(linkHeader)}`,
      ).toBeTruthy();
      expect(
        parsedLink!.rawUrl,
        `${label} canonical Link 必须为完整 <主入口>/guide/start`,
      ).toBe(expectedStartCanonical);
      expect(parsedLink!.url.href).toBe(expectedStartCanonical);
    }

    // 2. Spoofed alias Host header on server A still resolves canonical to primary A
    const aliasHost = new URL(originB).host;
    const rawSpoof = await rawHttpGet(serverA!.port, '/guide/start', aliasHost);
    expect(rawSpoof.statusCode).toBe(200);
    expect(rawSpoof.headers['link']).toBe(`<${expectedStartCanonical}>; rel="canonical"`);
    expect(rawSpoof.body.equals(bodyStartA)).toBe(true);

    // 3. Second distinct public page (e.g. /guide/faq) on both entries
    const secondResA = await request.get(`${originA}${secondPath}`);
    const secondResB = await request.get(`${originB}${secondPath}`);
    expect(secondResA.status(), `主入口 GET ${secondPath} 应返回 200`).toBe(200);
    expect(secondResB.status(), `副入口 GET ${secondPath} 应返回 200`).toBe(200);
    expect(secondResA.headers()['x-aiapp-release']).toBe(releaseId);
    expect(secondResB.headers()['x-aiapp-release']).toBe(releaseId);
    expect(parseServerTimingPageRelease(secondResA.headers()['server-timing'])).toBe(releaseId);
    expect(parseServerTimingPageRelease(secondResB.headers()['server-timing'])).toBe(releaseId);

    const bodySecondA = await secondResA.body();
    const bodySecondB = await secondResB.body();
    const expectedSecondBytes = readFileSync(scenario!.secondPage.htmlPath);
    expect(bodySecondB.equals(bodySecondA), `双入口 GET ${secondPath} 响应字节必须全等`).toBe(true);
    expect(bodySecondA.equals(expectedSecondBytes), `GET ${secondPath} 必须与源文件逐字节一致`).toBe(
      true,
    );
    expect(
      bodySecondA.equals(bodyStartA),
      `${secondPath} 与 /guide/start 正文必须互异`,
    ).toBe(false);
    secondBytesA = bodySecondA;

    const expectedSecondCanonical = `${originA}${secondPath}`;
    expect(secondResA.headers()['link']).toBe(`<${expectedSecondCanonical}>; rel="canonical"`);
    expect(secondResB.headers()['link']).toBe(`<${expectedSecondCanonical}>; rel="canonical"`);

    // 4. Root / remains 200 with canonical <originA>/ and distinct from /guide/start
    const homeResA = await request.get(`${originA}/`);
    const homeResB = await request.get(`${originB}/`);
    expect(homeResA.status()).toBe(200);
    expect(homeResB.status()).toBe(200);
    expect(homeResA.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);
    expect(homeResB.headers()['link']).toBe(`<${originA}/>; rel="canonical"`);
    expect((await homeResA.body()).equals(bodyStartA), '首页 / 与 /guide/start 正文应互异').toBe(false);
  });

  test('R9.2 [验收项 2] 禁 JS 浏览器：正文可见（h1/段落）、零 /host/ 请求、stats hostDispatches=0', async ({
    browser,
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;
    const secondPath = scenario!.secondPage.path;

    const hostRequests: string[] = [];
    const pageErrors: string[] = [];

    // 1. JS-disabled headless Chromium verification across both entries and both public pages
    const noJsContext: BrowserContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const h1ByPath = new Map<string, string>();
      for (const route of ['/guide/start', secondPath]) {
        for (const origin of [originA, originB]) {
          const page: Page = await noJsContext.newPage();
          page.on('request', (req) => {
            if (new URL(req.url()).pathname.startsWith('/host/')) {
              hostRequests.push(req.url());
            }
          });
          page.on('pageerror', (err) => pageErrors.push(err.message));

          const nav = await page.goto(`${origin}${route}`, { waitUntil: 'domcontentloaded' });
          expect(nav?.status(), `禁 JS 打开 ${origin}${route} 应返回 200`).toBe(200);
          expect(nav?.headers()['x-aiapp-release']).toBe(releaseId);
          expect(nav?.headers()['link']).toBe(`<${originA}${route}>; rel="canonical"`);

          const h1 = page.locator('h1').first();
          await expect(h1, `禁 JS 时 ${origin}${route} 的 h1 应可见`).toBeVisible();
          const h1Text = ((await h1.textContent()) ?? '').trim();
          expect(h1Text.length, `${origin}${route} h1 文本不应为空`).toBeGreaterThan(0);

          const paragraph = page.locator('p').first();
          await expect(paragraph, `禁 JS 时 ${origin}${route} 的段落 <p> 应可见`).toBeVisible();
          const pText = ((await paragraph.textContent()) ?? '').trim();
          expect(pText.length, `${origin}${route} 段落文本不应为空`).toBeGreaterThan(10);

          const mainText = ((await page.locator('body').textContent()) ?? '').trim();
          expect(mainText.length, `${origin}${route} 页面正文应可读`).toBeGreaterThan(30);

          if (!h1ByPath.has(route)) {
            h1ByPath.set(route, h1Text);
          } else {
            expect(h1Text, `双入口渲染的 ${route} h1 应一致`).toBe(h1ByPath.get(route));
          }
          await page.close();
        }
      }

      startH1Text = h1ByPath.get('/guide/start') ?? '';
      expect(
        h1ByPath.get('/guide/start'),
        '/guide/start 与第二公开页在浏览器中渲染的 h1 应互异',
      ).not.toBe(h1ByPath.get(secondPath));
    } finally {
      await noJsContext.close();
    }

    // 2. Also confirm JS-enabled cold navigation produces zero /host/ requests
    const jsContext = await browser.newContext({ javaScriptEnabled: true });
    try {
      const page = await jsContext.newPage();
      page.on('request', (req) => {
        if (new URL(req.url()).pathname.startsWith('/host/')) {
          hostRequests.push(req.url());
        }
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      for (const route of ['/', '/guide/start', secondPath]) {
        const nav = await page.goto(`${originA}${route}`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status()).toBe(200);
        await page.waitForLoadState('networkidle');
      }
      await page.close();
    } finally {
      await jsContext.close();
    }

    expect(hostRequests, '浏览公开页期间不得产生任何 /host/ 请求').toEqual([]);
    expect(pageErrors, '浏览公开页期间不得产生任何页面错误').toEqual([]);

    // 3. In-process stats() + HTTP /_aiapp/stats both report hostDispatches === 0
    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.2 in-process serverA');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.2 in-process serverB');

    const httpStatsA = await fetchStatsJson(originA, request);
    const httpStatsB = await fetchStatsJson(originB, request);
    assertZeroHostDispatchStats(httpStatsA, 'R9.2 HTTP /_aiapp/stats A');
    assertZeroHostDispatchStats(httpStatsB, 'R9.2 HTTP /_aiapp/stats B');
  });

  test('R9.3 [验收项 3 + 5a] 未声明路径（/guide/other）、前缀（/guide）与未含 public-detail 时的 /detail 均为真实 404', async ({
    browser,
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    const expected404Paths = [
      '/guide/other',
      '/guide',
      '/guide/',
      '/guide/start/',
      '/guide/start/nested',
      '/detail', // Item 5a: declaration without public-detail export MUST return 404
      '/no-such-public-page',
    ] as const;

    for (const origin of [originA, originB]) {
      for (const missingPath of expected404Paths) {
        const res = await request.get(`${origin}${missingPath}`);
        expect(res.status(), `${origin}${missingPath} 必须返回真实 404`).toBe(404);
        expect((await res.body()).byteLength, `${origin}${missingPath} 404 响应体应为空`).toBe(0);
        expect(res.headers()['link'], `${origin}${missingPath} 404 不得带 Link 头`).toBeUndefined();
        expect(
          res.headers()['x-aiapp-release'],
          `${origin}${missingPath} 404 不得带 x-aiapp-release`,
        ).toBeUndefined();
      }
    }

    // Confirm in JS-disabled browser that /guide/other, /guide, /detail return real 404 (no SPA fallback)
    const noJsContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page = await noJsContext.newPage();
      for (const missingPath of ['/guide/other', '/guide', '/detail'] as const) {
        const nav = await page.goto(`${originA}${missingPath}`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status(), `浏览器打开 ${originA}${missingPath} 应得到真实 404`).toBe(404);
      }
      await page.close();
    } finally {
      await noJsContext.close();
    }

    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.3 serverA');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.3 serverB');
  });

  test('R9.6 [验收项 6] sitemap：双入口仍只列主入口 /（不含 /guide/start、第二页、/detail 或别名）', async ({
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;
    const secondPath = scenario!.secondPage.path;

    const expectedSitemapLocs = scenario!.sourceKind === 'shipped-z30' ? [] : [`${originA}/`];
    for (const origin of [originA, originB]) {
      const res = await request.get(`${origin}/sitemap.xml`);
      expect(res.status(), `${origin}/sitemap.xml 应返回 200`).toBe(200);
      expect(res.headers()['content-type'], 'sitemap Content-Type 应包含 xml').toContain('xml');
      const xml = await res.text();
      const locs = extractSitemapLocs(xml);
      expect(
        locs,
        `${origin}/sitemap.xml 条目应与索引策略一致，实际：${JSON.stringify(locs)}`,
      ).toEqual(expectedSitemapLocs);
      expect(xml, `${origin}/sitemap.xml 不得包含 /guide/start`).not.toContain('/guide/start');
      expect(xml, `${origin}/sitemap.xml 不得包含 ${secondPath}`).not.toContain(secondPath);
      expect(xml, `${origin}/sitemap.xml 不得包含 /guide`).not.toContain('/guide');
      expect(xml, `${origin}/sitemap.xml 不得包含 /detail`).not.toContain('/detail');
      expect(xml, `${origin}/sitemap.xml 不得包含副入口别名 ${originB}`).not.toContain(originB);
      expect(xml, `${origin}/sitemap.xml 不得包含私有路径 /_aiapp`).not.toContain('/_aiapp');
      expect(xml, `${origin}/sitemap.xml 不得包含 /host/`).not.toContain('/host/');
    }

    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.6 serverA');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.6 serverB');
  });

  test('R9.4 [验收项 4] 热缓存预热后撤销一个入口：被撤入口 410 不吐缓存，另一入口仍同页 200 同 releaseId', async ({
    browser,
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;
    const secondPath = scenario!.secondPage.path;

    // 1. Warm hot artifact cache on BOTH entries across /guide/start and second page
    for (let i = 0; i < 2; i += 1) {
      for (const origin of [originA, originB]) {
        for (const route of ['/guide/start', secondPath]) {
          const warm = await request.get(`${origin}${route}`);
          expect(warm.status(), `热缓存预热 ${origin}${route} 应返回 200`).toBe(200);
        }
      }
    }

    const revokedBeforeA = statsOf(serverA!).revoked;

    // 2. Revoke primary entry A via formal entry admin command
    await revokeViaAdminCommand(scenario!.dbPath, originA);

    // 3. Revoked entry A immediately returns 410 on /guide/start, second page, /, and /sitemap.xml
    for (const route of ['/guide/start', secondPath, '/', '/sitemap.xml']) {
      const revokedRes = await request.get(`${originA}${route}`);
      expect(revokedRes.status(), `撤销后入口 A GET ${route} 必须立即返回 410`).toBe(410);
      expect(
        revokedRes.headers()['x-aiapp-release'],
        `410 响应 ${route} 不得带 x-aiapp-release`,
      ).toBeUndefined();
      expect(revokedRes.headers()['link'], `410 响应 ${route} 不得带 Link`).toBeUndefined();
      const bodyText = (await revokedRes.text()).toLowerCase();
      expect(bodyText, `410 响应 ${route} 不得吐出热缓存 HTML`).not.toContain('<!doctype html>');
      expect(bodyText, `410 响应 ${route} 不得吐出热缓存 <html`).not.toContain('<html');
    }
    expect(statsOf(serverA!).revoked, '撤销后 serverA.stats().revoked 应递增').toBeGreaterThan(
      revokedBeforeA,
    );

    // 4. Surviving entry B continues serving the exact same /guide/start & second page (200, same releaseId)
    const survivingStartB = await request.get(`${originB}/guide/start`);
    expect(survivingStartB.status(), '另一入口 B GET /guide/start 应保持 200').toBe(200);
    expect(survivingStartB.headers()['x-aiapp-release'], '另一入口 B releaseId 应保持不变').toBe(
      releaseId,
    );
    expect(parseServerTimingPageRelease(survivingStartB.headers()['server-timing'])).toBe(releaseId);
    expect(
      survivingStartB.headers()['link'],
      '主入口 A 已撤销，存活入口 B 不得再在 Link 中引用已撤销的 A',
    ).toBeUndefined();
    if (startBytesA !== undefined) {
      expect(
        (await survivingStartB.body()).equals(startBytesA),
        '另一入口 B GET /guide/start 字节必须与撤销前完全一致',
      ).toBe(true);
    }

    const survivingSecondB = await request.get(`${originB}${secondPath}`);
    expect(survivingSecondB.status(), `另一入口 B GET ${secondPath} 应保持 200`).toBe(200);
    expect(survivingSecondB.headers()['x-aiapp-release']).toBe(releaseId);
    expect(survivingSecondB.headers()['link']).toBeUndefined();
    if (secondBytesA !== undefined) {
      expect((await survivingSecondB.body()).equals(secondBytesA)).toBe(true);
    }

    // 5. Fresh JS-disabled browser confirms A=410 (no leaked heading) and B=200 (same visible heading)
    const noJsContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      const pageA = await noJsContext.newPage();
      const navA = await pageA.goto(`${originA}/guide/start`, { waitUntil: 'domcontentloaded' });
      expect(navA?.status(), '禁 JS 浏览器访问已撤销入口 A /guide/start 应得 410').toBe(410);
      expect(await pageA.locator('h1').count(), '410 页不得渲染缓存正文 h1').toBe(0);
      await pageA.close();

      const pageB = await noJsContext.newPage();
      const navB = await pageB.goto(`${originB}/guide/start`, { waitUntil: 'domcontentloaded' });
      expect(navB?.status(), '禁 JS 浏览器访问存活入口 B /guide/start 应得 200').toBe(200);
      expect(navB?.headers()['x-aiapp-release']).toBe(releaseId);
      const visibleH1B = pageB.locator('h1').first();
      await expect(visibleH1B).toBeVisible();
      if (startH1Text.length > 0) {
        expect(((await visibleH1B.textContent()) ?? '').trim()).toBe(startH1Text);
      }
      await pageB.close();
    } finally {
      await noJsContext.close();
    }

    // 6. Sitemap on surviving B never lists revoked A or /guide/start
    const sitemapB = await request.get(`${originB}/sitemap.xml`);
    expect(sitemapB.status()).toBe(200);
    const xmlB = await sitemapB.text();
    expect(extractSitemapLocs(xmlB)).toEqual(
      scenario!.sourceKind === 'shipped-z30' ? [] : [`${originB}/`],
    );
    expect(xmlB).not.toContain(originA);
    expect(xmlB).not.toContain('/guide/start');

    assertZeroHostDispatchStats(statsOf(serverA!), 'R9.4 serverA post-revoke');
    assertZeroHostDispatchStats(statsOf(serverB!), 'R9.4 serverB post-revoke');

    await launched!.close();
    launched = undefined;
    await expectPortBindable(scenario!.ports[0]);
    await expectPortBindable(scenario!.ports[1]);
  });
});

test.describe('R9.5b [验收项 5] 旧 /detail 同声明共存对照（含 public-detail + publicPages）', () => {
  test('同声明同时含 public-detail 与 publicPages：/detail 与 /guide/start 行为均正确、sitemap 不变、撤销副入口后主入口保留完整 canonical', async ({
    browser,
    request,
  }) => {
    const ports = await allocateTwoDistinctPorts();
    const scenario = createGuideScenario({
      name: 'with-detail',
      ports,
      withPublicDetail: true,
    });
    let launched: LaunchedServers | undefined;

    test.info().annotations.push({
      type: 'fixture-source',
      description: `${scenario.sourceKind}+public-detail: ${scenario.sourceLabel}`,
    });

    try {
      const { buildApp } = await loadBuildModule();
      const built = await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: scenario.pluginDirs,
      });
      const releaseId = built.releaseId;
      expect(releaseId).toMatch(DIGEST_RE);

      if (scenario.usesDshKernel) {
        const { prepareDshKernel } = await loadKernelAdminModule();
        prepareDshKernel({
          dbPath: scenario.dbPath,
          workDir: scenario.workDir,
          version: scenario.dshKernelVersion ?? '0.2.2-rc.4',
        });
      }

      const control = await loadControlModule();
      const initResult = await control.initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: [...scenario.origins],
      });
      expect(initResult.releaseId).toBe(releaseId);

      launched = await launchScenarioServers({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        ports: [...scenario.ports],
        requireProcessStats: true,
      });
      const serverA = launched.servers[0]!;
      const serverB = launched.servers[1]!;
      const [originA, originB] = scenario.origins;

      const expectedDetailBytes = readFileSync(scenario.detailHtmlPath!);
      const expectedStartBytes = readFileSync(scenario.startPage.htmlPath);

      // 1. Legacy /detail works identically on both entries
      const detailA = await request.get(`${originA}/detail`);
      const detailB = await request.get(`${originB}/detail`);
      expect(detailA.status(), '同声明含 public-detail 时主入口 /detail 应为 200').toBe(200);
      expect(detailB.status(), '同声明含 public-detail 时副入口 /detail 应为 200').toBe(200);
      expect(detailA.headers()['x-aiapp-release']).toBe(releaseId);
      expect(detailB.headers()['x-aiapp-release']).toBe(releaseId);
      expect(parseServerTimingPageRelease(detailA.headers()['server-timing'])).toBe(releaseId);
      expect(parseServerTimingPageRelease(detailB.headers()['server-timing'])).toBe(releaseId);
      expect(detailA.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);
      expect(detailB.headers()['link']).toBe(`<${originA}/detail>; rel="canonical"`);

      const detailBodyA = await detailA.body();
      const detailBodyB = await detailB.body();
      expect(detailBodyB.equals(detailBodyA), '双入口 /detail 字节必须全等').toBe(true);
      expect(detailBodyA.equals(expectedDetailBytes), '/detail 字节必须与 detail.html 一致').toBe(
        true,
      );

      // 2. Author-selected /guide/start coexists cleanly with /detail
      const startA = await request.get(`${originA}/guide/start`);
      const startB = await request.get(`${originB}/guide/start`);
      expect(startA.status()).toBe(200);
      expect(startB.status()).toBe(200);
      expect(startA.headers()['x-aiapp-release']).toBe(releaseId);
      expect(startB.headers()['x-aiapp-release']).toBe(releaseId);
      expect(startA.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);
      expect(startB.headers()['link']).toBe(`<${originA}/guide/start>; rel="canonical"`);

      const startBodyA = await startA.body();
      const startBodyB = await startB.body();
      expect(startBodyB.equals(startBodyA)).toBe(true);
      expect(startBodyA.equals(expectedStartBytes)).toBe(true);
      expect(startBodyA.equals(detailBodyA), '/guide/start 与 /detail 正文必须互异').toBe(false);

      // 3. Undeclared paths still 404
      for (const missingPath of ['/guide/other', '/guide'] as const) {
        const res = await request.get(`${originA}${missingPath}`);
        expect(res.status(), `${missingPath} 应保持 404`).toBe(404);
      }

      // 4. JS-disabled browser renders both /detail and /guide/start with zero /host/ requests
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const hostRequests: string[] = [];
        const page = await noJsContext.newPage();
        page.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) {
            hostRequests.push(req.url());
          }
        });
        for (const route of ['/detail', '/guide/start'] as const) {
          const nav = await page.goto(`${originA}${route}`, { waitUntil: 'domcontentloaded' });
          expect(nav?.status()).toBe(200);
          await expect(page.locator('h1').first()).toBeVisible();
          await expect(page.locator('p').first()).toBeVisible();
        }
        expect(hostRequests).toEqual([]);
        await page.close();
      } finally {
        await noJsContext.close();
      }

      // 5. Sitemap respects noindex on shipped tutorial example (empty urlset) and never lists /detail, /guide/start, or alias B
      const expectedCoexistLocs = scenario.sourceKind === 'shipped-z30' ? [] : [`${originA}/`];
      for (const origin of [originA, originB]) {
        const sitemapRes = await request.get(`${origin}/sitemap.xml`);
        expect(sitemapRes.status()).toBe(200);
        const xml = await sitemapRes.text();
        expect(extractSitemapLocs(xml)).toEqual(expectedCoexistLocs);
        expect(xml).not.toContain('/detail');
        expect(xml).not.toContain('/guide/start');
        expect(xml).not.toContain(originB);
      }

      // 6. Revoke secondary alias entry B after hot warmup -> B=410, primary A stays 200 with canonical Link
      await revokeViaAdminCommand(scenario.dbPath, originB);
      for (const route of ['/detail', '/guide/start'] as const) {
        const revokedB = await request.get(`${originB}${route}`);
        expect(revokedB.status(), `撤销副入口 B 后 GET ${route} 应返回 410`).toBe(410);
        expect(revokedB.headers()['x-aiapp-release']).toBeUndefined();
        expect((await revokedB.text()).toLowerCase()).not.toContain('<!doctype html>');

        const aliveA = await request.get(`${originA}${route}`);
        expect(aliveA.status(), `撤销副入口 B 后主入口 A GET ${route} 应保持 200`).toBe(200);
        expect(aliveA.headers()['x-aiapp-release']).toBe(releaseId);
        expect(aliveA.headers()['link']).toBe(`<${originA}${route}>; rel="canonical"`);
      }

      assertZeroHostDispatchStats(statsOf(serverA), 'R9.5b serverA');
      assertZeroHostDispatchStats(statsOf(serverB), 'R9.5b serverB');

      await launched.close();
      launched = undefined;
      await expectPortBindable(ports[0]);
      await expectPortBindable(ports[1]);
    } finally {
      if (launched) await launched.close().catch(() => {});
      cleanupDir(scenario.root);
    }
  });
});

test.describe('R9.5c [基线回归对照] 无 publicPages 的纯旧 public-detail 声明', () => {
  test('不含 publicPages 的旧 public-detail 声明行为不变：/detail 200 完整 canonical、/guide/start 404、sitemap 仅主入口 /、hostDispatches=0', async ({
    browser,
    request,
  }) => {
    const ports = await allocateTwoDistinctPorts();
    const root = mkdtempSync(join(tmpdir(), 'aiapp-r9-legacy-detail-'));
    const workDir = join(root, 'work');
    const pluginDir = join(root, 'plugin');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    const dbPath = join(root, 'catalog.sqlite');
    const origins: [string, string] = [
      `http://127.0.0.1:${ports[0]}`,
      `http://127.0.0.1:${ports[1]}`,
    ];

    cpSync(join(FIXTURE_DIR, 'plugin', 'shell.html'), join(pluginDir, 'shell.html'));
    cpSync(join(FIXTURE_DIR, 'detail.html'), join(pluginDir, 'detail.html'));
    const pluginId = 'legacy-detail-r9-plugin';
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: pluginId,
          version: '1.0.0',
          exports: {
            shell: { kind: 'shell', entry: './shell.html' },
            detail: { kind: 'public-detail', entry: './detail.html' },
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const appJsonPath = join(root, 'app.json');
    writeFileSync(
      appJsonPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: 'legacy-detail-r9-control',
          name: 'Legacy Detail R9 Control',
          environment: 'local',
          domains: [...origins],
          plugins: [{ id: pluginId, version: '1.0.0', exports: ['shell', 'detail'] }],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    let launched: LaunchedServers | undefined;
    try {
      const { buildApp } = await loadBuildModule();
      const built = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { [pluginId]: pluginDir },
      });
      const releaseId = built.releaseId;
      expect(releaseId).toMatch(DIGEST_RE);

      const control = await loadControlModule();
      await control.initHello({
        dbPath,
        workDir,
        allowedOrigins: [...origins],
      });

      launched = await launchScenarioServers({
        dbPath,
        workDir,
        ports: [...ports],
        requireProcessStats: true,
      });
      const serverA = launched.servers[0]!;
      const serverB = launched.servers[1]!;

      const expectedDetailBytes = readFileSync(join(pluginDir, 'detail.html'));
      const resA = await request.get(`${origins[0]}/detail`);
      const resB = await request.get(`${origins[1]}/detail`);
      expect(resA.status()).toBe(200);
      expect(resB.status()).toBe(200);
      expect(resA.headers()['x-aiapp-release']).toBe(releaseId);
      expect(resB.headers()['x-aiapp-release']).toBe(releaseId);
      expect(resA.headers()['link']).toBe(`<${origins[0]}/detail>; rel="canonical"`);
      expect(resB.headers()['link']).toBe(`<${origins[0]}/detail>; rel="canonical"`);
      expect((await resA.body()).equals(expectedDetailBytes)).toBe(true);
      expect((await resB.body()).equals(expectedDetailBytes)).toBe(true);

      // Without publicPages, /guide/start MUST return 404
      for (const origin of origins) {
        const missingGuide = await request.get(`${origin}/guide/start`);
        expect(missingGuide.status()).toBe(404);
        expect((await missingGuide.body()).byteLength).toBe(0);
      }

      // Sitemap lists only primary /
      const sitemapRes = await request.get(`${origins[0]}/sitemap.xml`);
      expect(sitemapRes.status()).toBe(200);
      expect(extractSitemapLocs(await sitemapRes.text())).toEqual([`${origins[0]}/`]);

      // JS-disabled Chromium renders /detail cleanly with zero /host/ requests
      const noJsContext = await browser.newContext({ javaScriptEnabled: false });
      try {
        const hostRequests: string[] = [];
        const page = await noJsContext.newPage();
        page.on('request', (req) => {
          if (new URL(req.url()).pathname.startsWith('/host/')) {
            hostRequests.push(req.url());
          }
        });
        const nav = await page.goto(`${origins[0]}/detail`, { waitUntil: 'domcontentloaded' });
        expect(nav?.status()).toBe(200);
        await expect(page.locator('h1').first()).toBeVisible();
        await expect(page.locator('p').first()).toBeVisible();
        expect(hostRequests).toEqual([]);
        await page.close();
      } finally {
        await noJsContext.close();
      }

      assertZeroHostDispatchStats(statsOf(serverA), 'R9.5c serverA');
      assertZeroHostDispatchStats(statsOf(serverB), 'R9.5c serverB');

      await launched.close();
      launched = undefined;
      await expectPortBindable(ports[0]);
      await expectPortBindable(ports[1]);
    } finally {
      if (launched) await launched.close().catch(() => {});
      cleanupDir(root);
    }
  });
});
