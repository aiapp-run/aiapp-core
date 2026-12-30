/**
 * Black-box acceptance, round 8 (Z9 hardened) — public-detail dual-entry,
 * full-URL canonical, sitemap, private-sentinel non-leakage, 404, hot-cache
 * revocation / 503, and zero first-screen host dispatch.
 *
 * Placement note: verified `playwright.config.ts` (`testDir: 'tests'`, default
 * recursive discovery) collects files under `tests/public-r8/`.
 *
 * Product-path strictness (Z01-F2 / Z9):
 * - The product acceptance suite (`R8.0`–`R8.5` below) MUST build and serve the
 *   shipped Z5 example at `examples/public-detail/app.json` and its plugin
 *   source files. It NEVER silently falls back to a synthetic fixture: if the
 *   shipped Z5 example is missing or incomplete, the product-path test MUST
 *   fail explicitly naming the missing Z5 example path.
 * - Synthetic fixture generation is strictly confined to the dedicated
 *   private-sentinel counter-evidence suite (`R8.3 专用反证`), clearly labeled
 *   as counter-evidence only and never substituting for the product-path suite.
 *
 * Canonical & revocation contract (aligned with Z2/Z3/Z4/Z5/Z7):
 * - ExportKind `'public-detail'`, lock artifact role `'public-detail'`.
 * - Route `GET /detail`: entry check first, purely static, zero host dispatch.
 * - While canonical entry A is active:
 *   - `GET /` on both A and B emits `Link: <canonicalOrigin/>; rel="canonical"`
 *     (exact URL `${originA}/`).
 *   - `GET /detail` on both A and B emits `Link: <canonicalOrigin>/detail; rel="canonical"`
 *     (exact full `/detail` URL `${originA}/detail`, NOT just origin or `/`).
 *   - `GET /sitemap.xml` on both A and B lists exactly one `<loc>` = `${originA}/`
 *     (no `/detail`, no secondary alias).
 * - After revoking canonical entry A:
 *   - Entry A returns 410 across `/`, `/detail`, `/sitemap.xml` (no `x-aiapp-release`,
 *     no cached bytes leaked).
 *   - Surviving entry B stays 200 and MUST NOT cite revoked A in any `Link` header
 *     (`canonicalOrigin` is `null` -> `Link` header is omitted on both `/` and
 *     `/detail`).
 *   - DB `entries.is_canonical` flags MUST NOT be mutated by revocation (A remains
 *     `isCanonical=1, revoked=1`; B remains `isCanonical=0, revoked=0`).
 *   - `GET /sitemap.xml` on surviving B falls back to listing live origin `${originB}/`
 *     (never A, never `/detail`), which is a sitemap live-origin fallback — NOT a
 *     DB canonical promotion of B.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { ArtifactRecord, CompositionLock, ServerStats } from '../helpers/contracts.js';
import { listEntriesViaModule, revokeViaAdminCommand } from '../helpers/adminCommand.js';
import {
  launchScenarioServers,
  type LaunchedServers,
  type ScenarioServer,
} from '../helpers/launchScenario.js';
import {
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadKernelAdminModule,
  repoRoot,
} from '../helpers/modules.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const DIGEST_RE = /^(?:sha256:)?[0-9a-f]{64}$/;
const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;
const SERVER_TIMING_PAGE_RE = /aiapppage\s*;\s*desc="([^"]+)"/i;
const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/gi;

const DSH_KERNEL_PIN = {
  upstreamTag: 'dsh-v0.2.2-rc.4',
  version: '0.2.2-rc.4',
  commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  pluginInterfaceVersion: 1,
  runtimeArtifactSha256:
    'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
  sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
} as const;

const SENTINEL_HOST_TOKEN = 'PRIVATE-SENTINEL-R8-HOST-SECRET-9f3a1c';
const SENTINEL_LOCK_LABEL = 'PRIVATE-SENTINEL-R8-LOCK-TRACE-7b2e4d';

const SHIPPED_EXAMPLE_REL = 'examples/public-detail/app.json';

interface PublicDetailScenario {
  root: string;
  workDir: string;
  dbPath: string;
  appJsonPath: string;
  pluginDirs: Record<string, string>;
  origins: [string, string];
  ports: [number, number];
  /** True when `app.json` pins `dshKernel` (determines whether `prepareDshKernel` is needed). */
  usesDshKernel: boolean;
  /** Expected static detail HTML bytes on disk from the shipped Z5 example (for product-path identity proof). */
  shippedDetailHtmlPath?: string;
}

function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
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

/**
 * Strictly require the shipped Z5 example at `examples/public-detail/app.json`
 * and resolve every declared plugin directory plus its `public-detail` HTML
 * source file. Never falls back to synthetic fixtures — throws a clear error
 * naming the missing Z5 example artifact when absent or incomplete.
 */
function requireShippedZ5Example(): {
  appJsonPath: string;
  pluginDirs: Record<string, string>;
  usesDshKernel: boolean;
  detailHtmlPath: string;
} {
  const exampleDir = join(repoRoot, 'examples', 'public-detail');
  const appJsonPath = join(exampleDir, 'app.json');
  if (!existsSync(appJsonPath)) {
    throw new Error(
      `缺少 Z5 出货样例 ${SHIPPED_EXAMPLE_REL}（绝对路径：${appJsonPath}）。` +
        '正式产品路径验收禁止用 fallback fixture 冒充，必须存在并真实构建 Z5 出货样例。',
    );
  }

  const parsed = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
    dshKernel?: unknown;
    plugins?: Array<{ id?: string; exports?: string[] }>;
  };
  const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
  if (plugins.length === 0) {
    throw new Error(
      `Z5 出货样例 ${SHIPPED_EXAMPLE_REL} 的 plugins 声明为空，无法执行真实产品路径验收。`,
    );
  }

  // Candidate plugin directories under examples/public-detail/ (plus hello plugin if reused)
  const candidates: string[] = [];
  const singlePluginDir = join(exampleDir, 'plugin');
  if (existsSync(join(singlePluginDir, 'plugin.json'))) {
    candidates.push(singlePluginDir);
  }
  const pluginsRoot = join(exampleDir, 'plugins');
  if (existsSync(pluginsRoot)) {
    for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dir = join(pluginsRoot, entry.name);
        if (existsSync(join(dir, 'plugin.json'))) {
          candidates.push(dir);
        }
      }
    }
  }
  if (existsSync(join(helloPluginDir(), 'plugin.json'))) {
    candidates.push(helloPluginDir());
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
  let detailHtmlPath: string | undefined;

  for (const ref of plugins) {
    if (typeof ref.id !== 'string') {
      throw new Error(`Z5 出货样例 ${SHIPPED_EXAMPLE_REL} 存在缺少 id 的插件引用。`);
    }
    const found = byId.get(ref.id);
    if (found === undefined) {
      throw new Error(
        `Z5 出货样例 ${SHIPPED_EXAMPLE_REL} 引用的插件 "${ref.id}" 在 examples/public-detail/ 下未找到对应 plugin.json。`,
      );
    }
    pluginDirs[ref.id] = found.dir;
    for (const exportName of ref.exports ?? []) {
      const decl = found.exports[exportName];
      if (decl?.kind === 'public-detail' && typeof decl.entry === 'string') {
        detailHtmlPath = join(found.dir, decl.entry);
      }
    }
  }

  if (detailHtmlPath === undefined || !existsSync(detailHtmlPath)) {
    throw new Error(
      `Z5 出货样例 ${SHIPPED_EXAMPLE_REL} 未声明有效的 public-detail 导出或其 HTML 文件缺失（解析路径：${detailHtmlPath ?? '未声明'}）。`,
    );
  }

  return {
    appJsonPath,
    pluginDirs,
    usesDshKernel: parsed.dshKernel !== undefined && parsed.dshKernel !== null,
    detailHtmlPath,
  };
}

/**
 * Prepare an isolated run directory for the REAL shipped Z5 example (copying
 * only `app.json` with `domains` bound to the scenario's ephemeral ports; all
 * plugin source files are built directly from `examples/public-detail/**`).
 */
function createShippedProductScenario(opts: {
  name: string;
  ports: [number, number];
}): PublicDetailScenario {
  const shipped = requireShippedZ5Example();
  const root = mkdtempSync(join(tmpdir(), `aiapp-r8-product-${opts.name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const origins: [string, string] = [
    `http://127.0.0.1:${opts.ports[0]}`,
    `http://127.0.0.1:${opts.ports[1]}`,
  ];

  const parsed = JSON.parse(readFileSync(shipped.appJsonPath, 'utf8')) as Record<string, unknown>;
  const appJsonPath = join(root, 'app.json');
  writeFileSync(
    appJsonPath,
    `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`,
    'utf8',
  );

  return {
    root,
    workDir,
    dbPath,
    appJsonPath,
    pluginDirs: shipped.pluginDirs,
    origins,
    ports: opts.ports,
    usesDshKernel: shipped.usesDshKernel,
    shippedDetailHtmlPath: shipped.detailHtmlPath,
  };
}

/**
 * Dedicated counter-evidence fixture ONLY for private-sentinel isolation
 * (`R8.3`). Never used to satisfy product-path acceptance (`R8.0`–`R8.5`).
 *
 * Places `SENTINEL_HOST_TOKEN` in the host module source and
 * `SENTINEL_LOCK_LABEL` in the local plugin directory path (build-info trace)
 * and host source, so we can prove those private strings exist in private build
 * artifacts/traces yet never leak into `lock.json`, `/`, `/detail`,
 * `/sitemap.xml`, or `/assets/*.js`.
 */
function createSentinelCounterEvidenceScenario(opts: {
  ports: [number, number];
}): PublicDetailScenario {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-r8-sentinel-counterevidence-'));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const origins: [string, string] = [
    `http://127.0.0.1:${opts.ports[0]}`,
    `http://127.0.0.1:${opts.ports[1]}`,
  ];

  const pluginDir = join(root, `plugin-${SENTINEL_LOCK_LABEL}`);
  mkdirSync(pluginDir, { recursive: true });

  cpSync(join(helloPluginDir(), 'shell.html'), join(pluginDir, 'shell.html'));
  cpSync(join(helloPluginDir(), 'client.ts'), join(pluginDir, 'client.ts'));

  const detailHtml = [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <title>Sentinel Counter-Evidence Detail</title>',
    '  </head>',
    '  <body>',
    '    <main data-public-detail="true">',
    '      <h1>Sentinel Counter-Evidence Detail</h1>',
    '      <section><p>Static public body used solely to prove private host/lock sentinels do not leak.</p></section>',
    '    </main>',
    '  </body>',
    '</html>',
    '',
  ].join('\n');
  writeFileSync(join(pluginDir, 'detail.html'), detailHtml, 'utf8');

  const hostSource = `// Private-sentinel counter-evidence host module (DSH minimal kernel).
import { Context } from "@deepseek-ai/cordis";

const INTERNAL_PRIVATE_SENTINEL = ${JSON.stringify(SENTINEL_HOST_TOKEN)};
const INTERNAL_LOCK_TRACE_SENTINEL = ${JSON.stringify(SENTINEL_LOCK_LABEL)};

export const name = "public-detail-sentinel-host";

export function apply(ctx: Context): void {
  ctx.provide("aiappHost", {
    services: {
      greet: async () => ({
        message: "sentinel-counter-evidence-ok",
        hasPrivateConfig: INTERNAL_PRIVATE_SENTINEL.length > 0 && INTERNAL_LOCK_TRACE_SENTINEL.length > 0,
      }),
    },
  });
}
`;
  writeFileSync(join(pluginDir, 'host.ts'), hostSource, 'utf8');

  const pluginId = 'public-detail-sentinel-plugin';
  const pluginManifest = {
    schemaVersion: 1,
    id: pluginId,
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
      detail: { kind: 'public-detail', entry: './detail.html' },
      client: { kind: 'client', entry: './client.ts' },
      host: { kind: 'host', entry: './host.ts' },
    },
  };
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    `${JSON.stringify(pluginManifest, null, 2)}\n`,
    'utf8',
  );

  const appDecl = {
    schemaVersion: 1,
    id: 'public-detail-sentinel',
    name: 'public-detail-sentinel',
    environment: 'local',
    domains: [...origins],
    dshKernel: { ...DSH_KERNEL_PIN },
    plugins: [
      {
        id: pluginId,
        version: '1.0.0',
        exports: ['shell', 'detail', 'client', 'host'],
      },
    ],
  };
  const appJsonPath = join(root, 'app.json');
  writeFileSync(appJsonPath, `${JSON.stringify(appDecl, null, 2)}\n`, 'utf8');

  return {
    root,
    workDir,
    dbPath,
    appJsonPath,
    pluginDirs: { [pluginId]: pluginDir },
    origins,
    ports: opts.ports,
    usesDshKernel: true,
  };
}

function cleanupPublicDetailScenario(scenario: PublicDetailScenario | undefined): void {
  if (scenario) {
    rmSync(scenario.root, { recursive: true, force: true });
  }
}

test.describe('R8 正式产品路径黑盒验收（必须使用 Z5 出货样例 examples/public-detail/，禁用 fallback 冒充）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: PublicDetailScenario | undefined;
  let launched: LaunchedServers | undefined;
  let serverA: ScenarioServer | undefined;
  let serverB: ScenarioServer | undefined;
  let releaseId = '';
  let lock: CompositionLock | undefined;
  let detailBytesA: Buffer | undefined;
  let clientAssetPath: string | undefined;

  test.afterAll(async () => {
    if (launched) await launched.close().catch(() => {});
    cleanupPublicDetailScenario(scenario);
  });

  test('R8.0 真实构建 Z5 出货样例并双入口初始化：缺 examples/public-detail/app.json 必须明确失败', async () => {
    const portA = await pickPort();
    const portB = await pickPort();
    // 严格要求 Z5 出货样例存在，缺失时直接抛错指出缺失的 Z5 样例（绝不静默造 fallback fixture）。
    scenario = createShippedProductScenario({
      name: 'dual-public-detail',
      ports: [portA, portB],
    });

    const { buildApp } = await loadBuildModule();
    const result = await buildApp({
      appJsonPath: scenario.appJsonPath,
      workDir: scenario.workDir,
      pluginDirs: scenario.pluginDirs,
    });
    releaseId = result.releaseId;
    lock = result.lock;

    expect(releaseId, `releaseId 应为内容摘要，实际：${releaseId}`).toMatch(DIGEST_RE);
    const artifacts = (lock.artifacts ?? []) as ArtifactRecord[];
    const detailArtifact = artifacts.find((a) => a.role === 'public-detail');
    expect(
      detailArtifact,
      `lock.artifacts 应包含 role='public-detail'，实际角色：${artifacts.map((a) => a.role).join(', ')}`,
    ).toBeTruthy();
    expect(detailArtifact!.digest, 'public-detail 摘要格式非法').toMatch(DIGEST_RE);

    // 真实制品对照：锁中的 public-detail 制品字节必须与 Z5 出货样例源码中的 detail HTML 逐字节一致
    const shippedDetailBytes = readFileSync(scenario.shippedDetailHtmlPath!);
    const builtDetailBytes = readFileSync(
      join(scenario.workDir, 'artifacts', normalizeDigest(detailArtifact!.digest)),
    );
    expect(
      builtDetailBytes.equals(shippedDetailBytes),
      '构建出的 public-detail 制品字节必须与 Z5 出货样例 detail HTML 源文件一致',
    ).toBe(true);

    const clientArtifact = artifacts.find((a) => a.role === 'client-script');
    if (clientArtifact !== undefined) {
      clientAssetPath = `/assets/${normalizeDigest(clientArtifact.digest)}.js`;
    }

    const control = await loadControlModule();
    if (scenario.usesDshKernel) {
      const { prepareDshKernel } = await loadKernelAdminModule();
      prepareDshKernel({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        version: '0.2.2-rc.4',
      });
    }
    const initResult = await control.initHello({
      dbPath: scenario.dbPath,
      workDir: scenario.workDir,
      allowedOrigins: [...scenario.origins],
    });
    expect(initResult.releaseCreated, '首次 initHello 应创建发布').toBe(true);
    expect(initResult.releaseId, 'initHello releaseId 应等于 buildApp releaseId').toBe(releaseId);
    expect(initResult.entriesRegistered, '应按声明顺序登记两个入口').toEqual([
      ...scenario.origins,
    ]);

    // 校验初始 DB canonical 旗标：入口 A 为 is_canonical=1，入口 B 为 is_canonical=0
    const initialEntries = await listEntriesViaModule(scenario.dbPath);
    const initRowA = initialEntries.find((row) => row.origin === scenario!.origins[0]);
    const initRowB = initialEntries.find((row) => row.origin === scenario!.origins[1]);
    expect(initRowA, 'entries 缺少主入口 A').toBeTruthy();
    expect(initRowB, 'entries 缺少副入口 B').toBeTruthy();
    expect(Number(initRowA!.isCanonical), '初始状态入口 A is_canonical 应为 1').toBe(1);
    expect(Number(initRowB!.isCanonical), '初始状态入口 B is_canonical 应为 0').toBe(0);

    launched = await launchScenarioServers({
      dbPath: scenario.dbPath,
      workDir: scenario.workDir,
      ports: [...scenario.ports],
      requireProcessStats: true,
    });
    expect(launched.via, '双入口应经由 launchDev 启动').toBe('launcher');
    serverA = launched.servers[0];
    serverB = launched.servers[1];
    expect(serverA?.origin).toBe(scenario.origins[0]);
    expect(serverB?.origin).toBe(scenario.origins[1]);
  });

  test('R8.1 双入口 GET /detail：与出货样例逐字节全等、200、同 x-aiapp-release、Server-Timing aiapppage=releaseId、禁 JS 正文可见', async ({
    browser,
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    const resA = await request.get(`${originA}/detail`);
    const resB = await request.get(`${originB}/detail`);

    expect(resA.status(), '入口 A GET /detail 应返回 200').toBe(200);
    expect(resB.status(), '入口 B GET /detail 应返回 200').toBe(200);

    expect(resA.headers()['content-type'], '入口 A /detail Content-Type 应为 HTML').toContain(
      'text/html',
    );
    expect(resB.headers()['content-type'], '入口 B /detail Content-Type 应为 HTML').toContain(
      'text/html',
    );

    expect(resA.headers()['x-aiapp-release'], '入口 A /detail x-aiapp-release 应等于 releaseId').toBe(
      releaseId,
    );
    expect(resB.headers()['x-aiapp-release'], '入口 B /detail x-aiapp-release 应等于 releaseId').toBe(
      releaseId,
    );

    expect(
      parseServerTimingPageRelease(resA.headers()['server-timing']),
      `入口 A /detail Server-Timing aiapppage 应等于 releaseId，实际：${resA.headers()['server-timing']}`,
    ).toBe(releaseId);
    expect(
      parseServerTimingPageRelease(resB.headers()['server-timing']),
      `入口 B /detail Server-Timing aiapppage 应等于 releaseId，实际：${resB.headers()['server-timing']}`,
    ).toBe(releaseId);

    const bodyA = await resA.body();
    const bodyB = await resB.body();
    const shippedDetailBytes = readFileSync(scenario!.shippedDetailHtmlPath!);
    expect(bodyA.byteLength, '/detail 响应体不应为空').toBeGreaterThan(0);
    expect(bodyB.equals(bodyA), '双入口 GET /detail 响应字节必须完全相等').toBe(true);
    expect(
      bodyA.equals(shippedDetailBytes),
      '在线 GET /detail 字节必须与 Z5 出货样例 detail HTML 逐字节一致',
    ).toBe(true);
    expect(bodyA.toString('utf8').toLowerCase(), '/detail 必须为纯静态 HTML，不含 <script').not.toContain(
      '<script',
    );
    detailBytesA = bodyA;

    // 禁 JS 浏览器上下文验证两个入口的 /detail 正文（h1 + 详情正文块）均可见
    const noJsContext: BrowserContext = await browser.newContext({ javaScriptEnabled: false });
    try {
      for (const origin of [originA, originB]) {
        const page: Page = await noJsContext.newPage();
        const nav = await page.goto(`${origin}/detail`);
        expect(nav?.status(), `禁 JS 打开 ${origin}/detail 应返回 200`).toBe(200);
        const h1 = page.locator('h1').first();
        await expect(h1, `${origin}/detail 禁 JS 时 h1 应可见`).toBeVisible();
        expect(((await h1.textContent()) ?? '').trim().length, 'h1 文本不应为空').toBeGreaterThan(0);

        const detailBlock = page
          .locator('[data-public-detail], main, article, section')
          .first();
        await expect(detailBlock, `${origin}/detail 禁 JS 时详情正文块应可见`).toBeVisible();
        const detailText = ((await detailBlock.textContent()) ?? '').trim();
        expect(detailText.length, `${origin}/detail 详情正文不应为空`).toBeGreaterThan(20);
        await page.close();
      }
    } finally {
      await noJsContext.close();
    }
  });

  test('R8.2 同完整 canonical URL 与 sitemap：双入口 / 指 <A>/、/detail 指完整 <A>/detail；sitemap 恰一条 <loc>=<A>/', async ({
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    // 强断言（与 Z7 对齐）：
    // - 首页 `/` 在主入口 A 与副入口 B 的 Link canonical 都是完整的 `${originA}/`
    // - 详情页 `/detail` 在主入口 A 与副入口 B 的 Link canonical 都是同一个完整的 `${originA}/detail`（不能只比 origin，也不得回落成 `/`）
    const expectedCanonicalByRoute: Record<'/' | '/detail', string> = {
      '/': `${originA}/`,
      '/detail': `${originA}/detail`,
    };

    for (const route of ['/', '/detail'] as const) {
      const seenRawUrls: string[] = [];
      for (const origin of [originA, originB]) {
        const res = await request.get(`${origin}${route}`);
        expect(res.status(), `${origin}${route} 应返回 200`).toBe(200);
        const linkHeader = res.headers()['link'];
        const parsed = parseCanonicalLink(linkHeader);
        expect(
          parsed,
          `${origin}${route} 应返回 RFC 6596 Link rel="canonical" 头，实际：${JSON.stringify(linkHeader)}`,
        ).toBeTruthy();
        expect(
          parsed!.url.href,
          `${origin}${route} 的 canonical 完整 URL 必须精确等于 ${expectedCanonicalByRoute[route]}，实际 Link=${JSON.stringify(linkHeader)}`,
        ).toBe(expectedCanonicalByRoute[route]);
        expect(
          parsed!.rawUrl,
          `${origin}${route} 的 Link 目标串必须精确等于 ${expectedCanonicalByRoute[route]}`,
        ).toBe(expectedCanonicalByRoute[route]);
        seenRawUrls.push(parsed!.url.href);
      }
      expect(
        seenRawUrls[0],
        `主入口与副入口的 ${route} 必须指向同一个完整 canonical URL`,
      ).toBe(seenRawUrls[1]);
    }

    // 教程示例显式声明 noindex，因此两个入口各自的 /sitemap.xml 均应返回 200 空 urlset（0 条 <loc>）
    for (const origin of [originA, originB]) {
      const sitemapRes = await request.get(`${origin}/sitemap.xml`);
      expect(sitemapRes.status(), `${origin}/sitemap.xml 应返回 200`).toBe(200);
      const xml = await sitemapRes.text();
      const locs = extractSitemapLocs(xml);
      expect(
        locs,
        `${origin}/sitemap.xml 对 noindex 示例页不得输出任何 <loc>，实际：${JSON.stringify(locs)}`,
      ).toEqual([]);
      expect(xml, `${origin}/sitemap.xml 不得包含 /detail`).not.toContain('/detail');
      expect(xml, `${origin}/sitemap.xml 不得包含副入口 ${originB}`).not.toContain(originB);
    }
  });

  test('R8.5 首屏业务派发 0：冷开 / 与 /detail（JS 开）→ hostDispatches=0、loaderBinds=0；点击首页按钮后才 +1', async ({
    browser,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    const preA = statsOf(serverA!);
    const preB = statsOf(serverB!);
    expect(preA.hostDispatches, '冷态入口 A hostDispatches 应为 0').toBe(0);
    expect(preA.loaderBinds ?? 0, '冷态入口 A loaderBinds 应为 0').toBe(0);
    expect(preB.hostDispatches, '冷态入口 B hostDispatches 应为 0').toBe(0);
    expect(preB.loaderBinds ?? 0, '冷态入口 B loaderBinds 应为 0').toBe(0);

    const jsContext = await browser.newContext({ javaScriptEnabled: true });
    try {
      const requestsSeen: string[] = [];
      const pageDetail = await jsContext.newPage();
      pageDetail.on('request', (req) => requestsSeen.push(new URL(req.url()).pathname));

      // 冷开两个入口的 /detail（JS 开）
      const detNavA = await pageDetail.goto(`${originA}/detail`);
      expect(detNavA?.status()).toBe(200);
      await pageDetail.waitForLoadState('networkidle');
      const detNavB = await pageDetail.goto(`${originB}/detail`);
      expect(detNavB?.status()).toBe(200);
      await pageDetail.waitForLoadState('networkidle');

      // 冷开首页 /（JS 开）
      const pageHome = await jsContext.newPage();
      pageHome.on('request', (req) => requestsSeen.push(new URL(req.url()).pathname));
      const homeNav = await pageHome.goto(`${originA}/`);
      expect(homeNav?.status()).toBe(200);
      await pageHome.waitForLoadState('networkidle');

      // 兼容 Z5 样例（#pd-host-button / #pd-host-response）或通用 data-client-ready 按钮
      const readyBtn = pageHome.locator('button[data-client-ready="true"]').first();
      const hasInteractiveButton = clientAssetPath !== undefined && (await pageHome.locator('button').count()) > 0;
      if (hasInteractiveButton) {
        await expect(readyBtn, '首页交互按钮应完成客户端就绪接管').toBeVisible();
      }

      const hostReqsBeforeClick = requestsSeen.filter((p) => p.startsWith('/host/'));
      expect(
        hostReqsBeforeClick,
        `冷开 / 与 /detail 不得触发任何 /host/ 请求，实际：${hostReqsBeforeClick.join(', ')}`,
      ).toEqual([]);

      const httpStatsA = await fetchStatsJson(originA, jsContext.request);
      const httpStatsB = await fetchStatsJson(originB, jsContext.request);
      expect(httpStatsA['hostDispatches'], '冷开后 A hostDispatches 必须为 0').toBe(0);
      expect(httpStatsA['loaderBinds'] ?? 0, '冷开后 A loaderBinds 必须为 0').toBe(0);
      expect(httpStatsA['hostModuleLoads'], '冷开后 A hostModuleLoads 必须为 0').toBe(0);
      expect(httpStatsB['hostDispatches'], '冷开后 B hostDispatches 必须为 0').toBe(0);
      expect(httpStatsB['loaderBinds'] ?? 0, '冷开后 B loaderBinds 必须为 0').toBe(0);

      // 若样例首页有可交互按钮，点击一次后才应产生 +1 真实宿主派发
      if (hasInteractiveButton) {
        const hostResponsePromise = pageHome.waitForResponse(
          (res) => new URL(res.url()).pathname.startsWith('/host/') && res.request().method() === 'POST',
        );
        await readyBtn.click();
        const hostRes = await hostResponsePromise;
        expect(hostRes.status(), '点击首页按钮触发的 /host/* 请求应返回 200').toBe(200);
        const afterClickA = statsOf(serverA!);
        expect(afterClickA.hostDispatches, '点击首页按钮后 A hostDispatches 应 +1').toBe(1);
        expect(afterClickA.loaderBinds ?? 0, '点击首页按钮后 A loaderBinds 应 >= 1').toBeGreaterThanOrEqual(1);
        expect(statsOf(serverB!).hostDispatches, '未在 B 点击时 B hostDispatches 仍应为 0').toBe(0);
      }

      await pageHome.close();
      await pageDetail.close();
    } finally {
      await jsContext.close();
    }
  });

  test('R8.4 未知路径 404、热缓存撤销主入口 A（A=410、存活 B 不引用 A 且无 Link、DB is_canonical 不动、sitemap 存活回退）、503 不吐缓存并恢复 200', async ({
    request,
  }) => {
    expect(scenario && serverA && serverB, '前置：双入口 server 未就绪').toBeTruthy();
    const [originA, originB] = scenario!.origins;

    // 4a. 未知路径（含 /detail/<sub>、/no-such-public-page）真实 404
    for (const unknownPath of ['/detail/sub', '/detail/nested/path', '/no-such-public-page']) {
      const resA = await request.get(`${originA}${unknownPath}`);
      expect(resA.status(), `${originA}${unknownPath} 应返回 404`).toBe(404);
      expect((await resA.body()).byteLength, `${unknownPath} 404 响应体应为空`).toBe(0);

      const resB = await request.get(`${originB}${unknownPath}`);
      expect(resB.status(), `${originB}${unknownPath} 应返回 404`).toBe(404);
    }

    // 4b. 预热双入口 GET /detail（命中热缓存且 200）
    const warmA = await request.get(`${originA}/detail`);
    expect(warmA.status(), '预热 A /detail 应为 200').toBe(200);
    const warmB = await request.get(`${originB}/detail`);
    expect(warmB.status(), '预热 B /detail 应为 200').toBe(200);

    // 4c. 撤销主入口 A（热缓存已热）→ A 的 /detail 与 / 立即 410，不吐缓存、无 x-aiapp-release
    const dispatchesBeforeRevokeA = statsOf(serverA!).hostDispatches;
    await revokeViaAdminCommand(scenario!.dbPath, originA);

    const revokedDetailA = await request.get(`${originA}/detail`);
    expect(revokedDetailA.status(), '撤销后入口 A GET /detail 应立即返回 410').toBe(410);
    expect(
      revokedDetailA.headers()['x-aiapp-release'],
      '410 响应不得带 x-aiapp-release 头',
    ).toBeUndefined();
    const revokedTextA = await revokedDetailA.text();
    if (detailBytesA !== undefined) {
      expect(revokedTextA.toLowerCase(), '撤销后 410 不得吐出热缓存的 /detail HTML').not.toContain(
        '<!doctype html>',
      );
    }
    expect(statsOf(serverA!).hostDispatches, '撤销后 /detail 不得触发宿主派发').toBe(
      dispatchesBeforeRevokeA,
    );

    // 4d. 撤销主入口 A 后对存活入口 B 与 DB 权威旗标的精确校验（Z01-F2）：
    // - catalog.resolveActiveEntry 返回 canonicalOrigin === null，因此 B 的 `/` 与 `/detail`
    //   都不再引用已撤销的 A，且 Link 头应缺失（undefined），绝不能误断言 B 被升格为 canonical。
    for (const route of ['/', '/detail'] as const) {
      const stillOkB = await request.get(`${originB}${route}`);
      expect(stillOkB.status(), `撤销 A 不得影响存活入口 B 的 GET ${route}`).toBe(200);
      expect(stillOkB.headers()['x-aiapp-release']).toBe(releaseId);
      const linkAfterRevoke = stillOkB.headers()['link'];
      expect(
        linkAfterRevoke,
        `撤销主入口 A 后，存活 B 的 ${route} 不得再带 Link canonical 头（canonicalOrigin=null，也不得引用已撤销的 A），实际：${JSON.stringify(linkAfterRevoke)}`,
      ).toBeUndefined();
    }

    // - DB entries.is_canonical 旗标不得因撤销 A 而把 B 改为 canonical：
    //   A 保持 isCanonical=1, revoked=1；B 保持 isCanonical=0, revoked=0。
    const entriesAfterRevoke = await listEntriesViaModule(scenario!.dbPath);
    const rowA = entriesAfterRevoke.find((row) => row.origin === originA);
    const rowB = entriesAfterRevoke.find((row) => row.origin === originB);
    expect(rowA, '撤销后 entries 仍应保留 A 历史行').toBeTruthy();
    expect(rowB, '撤销后 entries 仍应保留 B 存活行').toBeTruthy();
    expect(Number(rowA!.revoked), 'A 的 revoked 应为 1').toBe(1);
    expect(Number(rowA!.isCanonical), '撤销不得改写 A 原有的 is_canonical=1 旗标').toBe(1);
    expect(Number(rowB!.revoked), 'B 的 revoked 应保持 0').toBe(0);
    expect(
      Number(rowB!.isCanonical),
      '撤销 A 不得将 DB 中 B 的 is_canonical 标为 1（sitemap 回退≠DB canonical 升格）',
    ).toBe(0);

    // - sitemap.xml（noindex 教程示例）：存活 B 的 /sitemap.xml 返回 200 空 urlset 且不含 A 与 /detail
    const sitemapAfterRevoke = await request.get(`${originB}/sitemap.xml`);
    expect(sitemapAfterRevoke.status(), '撤销 A 后存活 B 的 /sitemap.xml 应仍为 200').toBe(200);
    const sitemapXmlAfter = await sitemapAfterRevoke.text();
    expect(extractSitemapLocs(sitemapXmlAfter), 'noindex 示例页在存活 B 上仍不得进入 sitemap').toEqual([]);
    expect(sitemapXmlAfter, '存活 B 的 sitemap 不得再引用已撤销的 A').not.toContain(originA);
    expect(sitemapXmlAfter, '存活 B 的 sitemap 不得包含 /detail').not.toContain('/detail');

    // 4e. 503 期不吐缓存：rename db -> /detail 503 -> 恢复 -> B 回到 200、A 维持 410
    const beforeOutageB = statsOf(serverB!);
    renameSync(scenario!.dbPath, `${scenario!.dbPath}.gone`);
    try {
      const outageDetailB = await request.get(`${originB}/detail`);
      expect(outageDetailB.status(), '目录不可用时 B GET /detail 应为 503').toBe(503);
      expect(
        outageDetailB.headers()['x-aiapp-release'],
        '503 不得带 x-aiapp-release 头',
      ).toBeUndefined();
      const outageBodyB = await outageDetailB.text();
      expect(outageBodyB.toLowerCase(), '503 期不得吐出热缓存的 /detail 页面内容').not.toContain(
        '<html',
      );
      expect(statsOf(serverB!).hostDispatches, '503 期不得派发宿主').toBe(
        beforeOutageB.hostDispatches,
      );
      expect(statsOf(serverB!).unavailable, '503 期 unavailable 计数应增加').toBeGreaterThan(
        beforeOutageB.unavailable,
      );

      const outageDetailA = await request.get(`${originA}/detail`);
      expect(outageDetailA.status(), '目录不可用时已撤销入口 A GET /detail 也应为 503').toBe(503);
    } finally {
      renameSync(`${scenario!.dbPath}.gone`, scenario!.dbPath);
    }

    const recoveredDetailB = await request.get(`${originB}/detail`);
    expect(recoveredDetailB.status(), '目录恢复后 B GET /detail 应恢复 200').toBe(200);
    expect(recoveredDetailB.headers()['x-aiapp-release']).toBe(releaseId);
    expect(
      recoveredDetailB.headers()['link'],
      '目录恢复后存活 B 仍无有效 canonical，不得冒出 Link 头',
    ).toBeUndefined();
    if (detailBytesA !== undefined) {
      expect((await recoveredDetailB.body()).equals(detailBytesA), '恢复后 /detail 字节应一致').toBe(
        true,
      );
    }

    const stillRevokedA = await request.get(`${originA}/detail`);
    expect(stillRevokedA.status(), '目录恢复后已撤销入口 A 仍须保持 410').toBe(410);

    await launched!.close();
    launched = undefined;
    await expectPortBindable(scenario!.ports[0]);
    await expectPortBindable(scenario!.ports[1]);
  });
});

test.describe('R8.3 专用反证（仅哨兵隔离测试，不替代正式产品路径）：私有哨兵不泄露', () => {
  let sentinelScenario: PublicDetailScenario | undefined;
  let launched: LaunchedServers | undefined;

  test.afterAll(async () => {
    if (launched) await launched.close().catch(() => {});
    cleanupPublicDetailScenario(sentinelScenario);
  });

  test('R8.3 [仅反证夹具] /detail、/、/sitemap.xml、/assets/* 响应体均不得包含 host 或 lock 层私有哨兵串', async ({
    request,
  }) => {
    test.info().annotations.push({
      type: 'counter-evidence-only',
      description:
        '本用例使用含人工哨兵串的专用隔离夹具，仅用于反证私有宿主/构建轨迹不泄露；绝不替代 R8.0–R8.5 正式 Z5 出货样例验收。',
    });

    const portA = await pickPort();
    const portB = await pickPort();
    sentinelScenario = createSentinelCounterEvidenceScenario({
      ports: [portA, portB],
    });

    const { buildApp } = await loadBuildModule();
    const built = await buildApp({
      appJsonPath: sentinelScenario.appJsonPath,
      workDir: sentinelScenario.workDir,
      pluginDirs: sentinelScenario.pluginDirs,
    });

    const lockText = readFileSync(join(sentinelScenario.workDir, 'lock.json'), 'utf8');
    expect(
      lockText,
      'lock.json 本身不得泄露本地路径哨兵（发布身份可移植）',
    ).not.toContain(SENTINEL_LOCK_LABEL);
    expect(lockText, 'lock.json 不得包含宿主私有哨兵').not.toContain(SENTINEL_HOST_TOKEN);

    const buildInfoPath = join(sentinelScenario.workDir, 'build-info.json');
    if (existsSync(buildInfoPath)) {
      const buildInfoText = readFileSync(buildInfoPath, 'utf8');
      expect(
        buildInfoText,
        '前置校验：build-info.json 应记录了含路径哨兵的本地构建轨迹',
      ).toContain(SENTINEL_LOCK_LABEL);
    }

    const artifacts = (built.lock.artifacts ?? []) as ArtifactRecord[];
    const hostArtifact = artifacts.find((a) => a.role === 'host-module');
    expect(hostArtifact, '前置校验：应存在 host-module 制品').toBeTruthy();
    const hostBytes = readFileSync(
      join(sentinelScenario.workDir, 'artifacts', normalizeDigest(hostArtifact!.digest)),
      'utf8',
    );
    expect(hostBytes, '前置校验：宿主私有制品中必须实际包含私有哨兵串').toContain(
      SENTINEL_HOST_TOKEN,
    );

    const control = await loadControlModule();
    const { prepareDshKernel } = await loadKernelAdminModule();
    prepareDshKernel({
      dbPath: sentinelScenario.dbPath,
      workDir: sentinelScenario.workDir,
      version: '0.2.2-rc.4',
    });
    await control.initHello({
      dbPath: sentinelScenario.dbPath,
      workDir: sentinelScenario.workDir,
      allowedOrigins: [...sentinelScenario.origins],
    });

    launched = await launchScenarioServers({
      dbPath: sentinelScenario.dbPath,
      workDir: sentinelScenario.workDir,
      ports: [...sentinelScenario.ports],
      requireProcessStats: true,
    });

    const jsAssets = artifacts
      .filter(
        (a) =>
          a.mediaType === 'text/javascript' &&
          (a.role === 'client-script' || String(a.role).startsWith('view-module:')),
      )
      .map((a) => `/assets/${normalizeDigest(a.digest)}.js`);
    expect(
      jsAssets.length,
      '前置校验：应至少有 1 个 /assets/*.js 公开浏览器制品',
    ).toBeGreaterThanOrEqual(1);

    const sentinels = [SENTINEL_HOST_TOKEN, SENTINEL_LOCK_LABEL];
    const publicPaths = ['/', '/detail', '/sitemap.xml', ...jsAssets];

    for (const origin of sentinelScenario.origins) {
      for (const route of publicPaths) {
        const res = await request.get(`${origin}${route}`);
        expect(res.status(), `公开路由 ${origin}${route} 应返回 200`).toBe(200);
        const text = await res.text();
        for (const sentinel of sentinels) {
          expect(text, `公开响应 ${origin}${route} 泄露了私有哨兵 ${sentinel}`).not.toContain(
            sentinel,
          );
        }
      }
      const hostAssetAttempt = await request.get(
        `${origin}/assets/${normalizeDigest(hostArtifact!.digest)}.js`,
      );
      expect(hostAssetAttempt.status(), '直接请求 /assets/<hostDigest>.js 必须被拒绝（404）').toBe(
        404,
      );
      expect(await hostAssetAttempt.text()).not.toContain(SENTINEL_HOST_TOKEN);
    }

    await launched.close();
    launched = undefined;
    await expectPortBindable(sentinelScenario.ports[0]);
    await expectPortBindable(sentinelScenario.ports[1]);
  });
});
