/**
 * Black-box acceptance, round 2 — scenario 3: dual-entry declaration with
 * revocation (SPEC「后续按序验收」第一项的本地子集).
 *
 * One declaration copied with domains = [http://127.0.0.1:PA,
 * http://127.0.0.1:PB] is built once and initialized once (two entries,
 * A = canonical), then served by the launcher on both ports. The scenario
 * proves: per-entry warm-up with identical bytes and one real host dispatch
 * each; revocation of the canonical entry A through the formal admin command
 * (CLI wrapper, falling back to the control module function) rejecting every
 * new A request with 410 and zero dispatch delta; B staying fully alive with
 * the sitemap falling back to B; browser-level revocation; re-init never
 * resurrecting A plus revoke idempotency; and the catalog-unavailable
 * regression on both entries.
 *
 * Nothing is hand-written against the database: state verification uses the
 * public adminReadState control interface and observable HTTP behavior only.
 */
import { cpSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import type { CompositionLock, Row, ServerStats } from './helpers/contracts.js';
import {
  exampleFullAppJson,
  helloPluginDir,
  loadBuildModule,
  loadControlModule,
  loadEntryAdminModule,
  loadKernelAdminModule,
} from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import {
  launchScenarioServers,
  type LaunchedServers,
  type ScenarioServer,
} from './helpers/launchScenario.js';
import { listEntriesViaModule, revokeAgainViaModule, revokeViaAdminCommand } from './helpers/adminCommand.js';
import { snapshotCompare } from './helpers/snapshotCompare.js';
import { fetchStatsJson } from './helpers/statsHttp.js';

/** Content digest: 64 lowercase hex chars, optionally prefixed with "sha256:". */
const DIGEST_RE = /^(?:sha256:)?[0-9a-f]{64}$/;
/** Link: <canonical>/; rel="canonical" */
const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;

function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function parseCanonicalLink(header: string): URL | undefined {
  const match = LINK_CANONICAL_RE.exec(header);
  if (match === null || match[1] === undefined) return undefined;
  try {
    return new URL(match[1]);
  } catch {
    return undefined;
  }
}

/**
 * 本场景的计数对比（撤销后派发增量等）依赖进程内 stats：撤销后该入口的
 * /_aiapp/stats 自身也返回 410（入口校验先于路由）。requireProcessStats 启动
 * 保证每个句柄都带进程内 stats()——launcher 路径来自 LaunchedEntry.stats()
 * （内部 server 的进程内透传，撤销后仍可观测），startDevServer 回退路径本就
 * 自带。
 */
function statsOf(server: ScenarioServer): ServerStats {
  if (server.stats === undefined) {
    throw new Error('当前启动路径不提供进程内 stats()；场景三的计数对比需要 requireProcessStats 启动');
  }
  return server.stats();
}

test.describe('场景三：双入口撤销（同声明 [PA, PB]，A=canonical）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let launched: LaunchedServers | undefined;
  let serverA: ScenarioServer | undefined;
  let serverB: ScenarioServer | undefined;
  let releaseId = '';
  let lock: CompositionLock | undefined;
  let clientAssetPath = '';
  let htmlA = '';
  let context: BrowserContext | undefined;
  let pageA: Page | undefined;
  let pageB: Page | undefined;
  let baselineA: ServerStats | undefined;
  let baselineB: ServerStats | undefined;

  test.beforeAll(async () => {
    const portA = await pickPort();
    const portB = await pickPort();
    scenario = makeScenario({
      name: 'dual-revoke',
      fixturePath: exampleFullAppJson(),
      ports: [portA, portB],
    });
  });

  test.afterAll(async () => {
    if (context) await context.close().catch(() => {});
    if (launched) await launched.close().catch(() => {});
    cleanupScenario(scenario);
  });

  test('3.1 一次 build → init：两 entry，A=canonical（首个 origin）', async () => {
    expect(scenario, '前置：场景目录缺失').toBeTruthy();
    const { buildApp } = await loadBuildModule();
    const indexablePluginDir = join(scenario!.workDir, 'indexable-hello-plugin');
    cpSync(helloPluginDir(), indexablePluginDir, { recursive: true });
    const shellPath = join(indexablePluginDir, 'shell.html');
    writeFileSync(
      shellPath,
      readFileSync(shellPath, 'utf8').replace(/<meta\s+name="robots"\s+content="noindex,\s*nofollow"\s*\/>\s*/i, ''),
      'utf8',
    );
    const result = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': indexablePluginDir },
    });
    releaseId = result.releaseId;
    lock = result.lock;
    expect(releaseId, `releaseId 应为内容摘要，实际：${releaseId}`).toMatch(DIGEST_RE);

    const clientRecord = (lock!.artifacts ?? []).find((record) => record.role === 'client-script');
    expect(clientRecord, '锁中缺少 client-script 制品').toBeTruthy();
    clientAssetPath = `/assets/${normalizeDigest(String(clientRecord!.digest))}.js`;

    const control = await loadControlModule();
    const { prepareDshKernel } = await loadKernelAdminModule();
    prepareDshKernel({ dbPath: scenario!.dbPath, workDir: scenario!.workDir, version: '0.2.2-rc.4' });
    const first = await control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });
    expect(first.releaseCreated, '首次 initHello 应创建发布').toBe(true);
    expect(first.releaseId, 'initHello 登记的 releaseId 应与 buildApp 一致').toBe(releaseId);
    expect(
      first.entriesRegistered,
      '首次 initHello 应按声明顺序登记两个入口',
    ).toEqual(scenario!.origins);

    const snapshot = await control.adminReadState(scenario!.dbPath);
    expect(snapshot.entries, 'entries 应恰有 2 行（双入口）').toHaveLength(2);
    for (const row of snapshot.entries as Row[]) {
      expect(row['revoked'], `入口 ${String(row['origin'])} 初始不得被撤销`).toBe(0);
    }
    const origins = (snapshot.entries as Row[]).map((row) => String(row['origin'])).sort();
    expect(origins, '两行 entry 的 origin 应恰为场景双 origin').toEqual(
      [...scenario!.origins].sort(),
    );
  });

  test('3.2 launcher 双 server：端口一一对应（真实经由 launchDev）', async () => {
    expect(scenario, '前置：3.1 场景缺失').toBeTruthy();
    launched = await launchScenarioServers({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      ports: scenario!.ports,
      // 本场景撤销后需要进程内计数对比（撤销入口的 /_aiapp/stats 也是 410）。
      // launcher 的 LaunchedEntry.stats() 即内部 server 的进程内透传，撤销后
      // 仍可观测，因此 launcher 优先路径同样满足本要求。
      requireProcessStats: true,
    });
    // 经由证据一：必须真实走 launchDev（launcher 开发者路径），不得静默回退
    // startDevServer 循环——静默回退会让 launcher 本体失去 E2E 压测。
    expect(launched.via, '场景三必须真实经由 launchDev（launcher），不得回退 startDevServer').toBe(
      'launcher',
    );
    expect(launched.launcherNote, '经由 launcher 时不得携带回退诊断').toBeUndefined();
    serverA = launched.servers[0];
    serverB = launched.servers[1];
    expect(serverA, '入口 A 的 server 缺失').toBeTruthy();
    expect(serverB, '入口 B 的 server 缺失').toBeTruthy();
    expect(serverA!.port, '入口 A 应监听端口 PA').toBe(scenario!.ports[0]!);
    expect(serverB!.port, '入口 B 应监听端口 PB').toBe(scenario!.ports[1]!);
    expect(serverA!.origin, '入口 A origin 应与场景一致').toBe(scenario!.origins[0]!);
    expect(serverB!.origin, '入口 B origin 应与场景一致').toBe(scenario!.origins[1]!);
    // 经由证据二（entries 结构特征）：LaunchedEntry 透传 port 与进程内 stats()。
    expect(typeof serverA!.stats, '入口 A 句柄应透传进程内 stats()').toBe('function');
    expect(typeof serverB!.stats, '入口 B 句柄应透传进程内 stats()').toBe('function');
    // 经由证据三：launcher 从目录透传的 canonicalOrigin 应指向入口 A（撤销前）。
    expect(launched.canonicalOrigin, 'launcher 透传的 canonicalOrigin 应为入口 A').toBe(
      scenario!.origins[0]!,
    );
    test.info().annotations.push({ type: 'info', description: `server 启动路径：${launched.via}` });
  });

  test('3.3 预热 A：GET / 与 Link canonical、sitemap 只列 A、JS 点击一次宿主成功', async ({ browser }) => {
    expect(serverA, '前置：入口 A server 未启动').toBeTruthy();
    context = await browser.newContext({ javaScriptEnabled: true });
    pageA = await context.newPage();
    const response = await pageA.goto(`${scenario!.origins[0]!}/`);
    expect(response?.status(), '入口 A GET / 应为 200').toBe(200);
    expect(
      response?.headers()['x-aiapp-release'],
      '入口 A 成功响应应带 x-aiapp-release',
    ).toBe(releaseId);

    const canonical = parseCanonicalLink(response?.headers()['link'] ?? '');
    expect(
      canonical,
      `入口 A GET / 应带 Link: <canonical>/; rel="canonical" 头，实际：${JSON.stringify(response?.headers()['link'])}`,
    ).toBeTruthy();
    expect(canonical!.origin, 'A 的 canonical 应指向入口 A').toBe(scenario!.origins[0]!);
    expect(canonical!.pathname, 'canonical URL 应为站点根（/）').toBe('/');

    htmlA = (await response!.body()).toString('utf8');
    expect(htmlA.length, '入口 A 首页字节不应为空').toBeGreaterThan(0);

    const sitemap = await context.request.get(`${scenario!.origins[0]!}/sitemap.xml`);
    expect(sitemap.status(), '入口 A GET /sitemap.xml 应为 200').toBe(200);
    const sitemapBody = await sitemap.text();
    expect(sitemapBody, 'sitemap 应列出 canonical 入口 A').toContain(scenario!.origins[0]!);
    expect(sitemapBody, 'sitemap 只列 canonical，不得出现入口 B').not.toContain(scenario!.origins[1]!);

    await expect(pageA.locator('#hello-button[data-client-ready="true"]')).toBeVisible();
    await pageA.locator('#hello-button').click();
    await expect(pageA.locator('#hello-response')).toContainText('from aiapp-core host');

    const stats = await fetchStatsJson(scenario!.origins[0]!, context.request);
    expect(stats['hostDispatches'] as number, '入口 A 点击一次后 hostDispatches 应为 1').toBe(1);
    expect(stats['hostModuleLoads'] as number, '入口 A 点击一次后 hostModuleLoads 应为 1').toBe(1);
  });

  test('3.4 预热 B：同 release、HTML 字节一致、点击成功；记录两入口基线', async () => {
    expect(context, '前置：浏览器上下文缺失').toBeTruthy();
    expect(serverB, '前置：入口 B server 未启动').toBeTruthy();
    pageB = await context!.newPage();
    const response = await pageB.goto(`${scenario!.origins[1]!}/`);
    expect(response?.status(), '入口 B GET / 应为 200').toBe(200);
    expect(
      response?.headers()['x-aiapp-release'],
      '两入口应服务同一 release（x-aiapp-release 一致）',
    ).toBe(releaseId);

    const htmlB = (await response!.body()).toString('utf8');
    expect(htmlB, '两入口的首页 HTML 字节应完全一致').toBe(htmlA);

    const canonical = parseCanonicalLink(response?.headers()['link'] ?? '');
    expect(
      canonical,
      `入口 B GET / 也应带 Link canonical 头，实际：${JSON.stringify(response?.headers()['link'])}`,
    ).toBeTruthy();
    expect(canonical!.origin, 'canonical 是入口集合属性：B 的 canonical 也应指向 A').toBe(
      scenario!.origins[0]!,
    );

    const sitemap = await context!.request.get(`${scenario!.origins[1]!}/sitemap.xml`);
    expect(sitemap.status(), '入口 B GET /sitemap.xml 应为 200').toBe(200);
    const sitemapBody = await sitemap.text();
    expect(sitemapBody, '撤销前 B 的 sitemap 也应只列 canonical A').toContain(scenario!.origins[0]!);
    expect(sitemapBody, '撤销前 B 的 sitemap 不得列出 B 自己').not.toContain(scenario!.origins[1]!);

    await expect(pageB.locator('#hello-button[data-client-ready="true"]')).toBeVisible();
    await pageB.locator('#hello-button').click();
    await expect(pageB.locator('#hello-response')).toContainText('from aiapp-core host');

    const statsB = await fetchStatsJson(scenario!.origins[1]!, context!.request);
    expect(statsB['hostDispatches'] as number, '入口 B 点击一次后 hostDispatches 应为 1').toBe(1);

    baselineA = statsOf(serverA!);
    baselineB = statsOf(serverB!);
    expect(baselineA.hostDispatches, '基线：入口 A 派发数应为 1').toBe(1);
    expect(baselineB.hostDispatches, '基线：入口 B 派发数应为 1').toBe(1);
  });

  test('3.5 revokeEntry(A)：A 三类新请求全 410 无 release 头、零派发增量、A sitemap 410、B 同 release', async () => {
    expect(scenario, '前置：场景缺失').toBeTruthy();
    expect(baselineA, '前置：3.4 基线缺失').toBeTruthy();
    const originA = scenario!.origins[0]!;
    const originB = scenario!.origins[1]!;

    // 正式管理命令撤销 A（CLI 优先；CLI 未接线/失败时回退 control 模块函数并留痕）
    const outcome = await revokeViaAdminCommand(scenario!.dbPath, originA);
    test.info().annotations.push({
      type: 'info',
      description: `撤销路径：${outcome.via}${outcome.note === undefined ? '' : `（${outcome.note}）`}`,
    });

    // 管理侧状态核验（公开 adminReadState 接口，不手写 SQL）
    const control = await loadControlModule();
    const snapshot = await control.adminReadState(scenario!.dbPath);
    const rowA = (snapshot.entries as Row[]).find((row) => row['origin'] === originA);
    const rowB = (snapshot.entries as Row[]).find((row) => row['origin'] === originB);
    expect(rowA, `entries 中缺少 ${originA}`).toBeTruthy();
    expect(rowB, `entries 中缺少 ${originB}`).toBeTruthy();
    expect(rowA!['revoked'], '撤销后 A 的 entries.revoked 应为 1').toBe(1);
    expect(rowB!['revoked'], '撤销 A 不得波及 B 的 entries.revoked').toBe(0);

    const request = context!.request;
    const home = await request.get(`${originA}/`);
    expect(home.status(), '撤销后 A 的 GET / 应为 410').toBe(410);
    expect(
      home.headers()['x-aiapp-release'],
      '撤销后 A 的 410 响应不得带 x-aiapp-release 头',
    ).toBeUndefined();

    const asset = await request.get(`${originA}${clientAssetPath}`);
    expect(asset.status(), '撤销后 A 的 GET /assets/<clientHex>.js 应为 410').toBe(410);
    expect(
      asset.headers()['x-aiapp-release'],
      '撤销后 A 的资源 410 响应不得带 x-aiapp-release 头',
    ).toBeUndefined();

    const greet = await request.post(`${originA}/host/greet`, { data: { name: 'e2e' } });
    expect(greet.status(), '撤销后 A 的 POST /host/greet 应为 410').toBe(410);
    expect(
      greet.headers()['x-aiapp-release'],
      '撤销后 A 的宿主 410 响应不得带 x-aiapp-release 头',
    ).toBeUndefined();

    const afterA = statsOf(serverA!);
    expect(
      afterA.hostDispatches,
      '撤销后 A 的宿主派发增量必须为 0',
    ).toBe(baselineA!.hostDispatches);
    expect(
      afterA.hostModuleLoads,
      '撤销后 A 不得再加载宿主模块',
    ).toBe(baselineA!.hostModuleLoads);
    expect(
      afterA.revoked,
      'A 的 revoked 计数应随三次新请求恰好 +3',
    ).toBe(baselineA!.revoked + 3);

    const sitemapA = await request.get(`${originA}/sitemap.xml`);
    expect(sitemapA.status(), '撤销后 A 的 /sitemap.xml 应为 410').toBe(410);

    const homeB = await request.get(`${originB}/`);
    expect(homeB.status(), '撤销不影响 B：GET / 应仍为 200').toBe(200);
    expect(
      homeB.headers()['x-aiapp-release'],
      '撤销不得改变 releaseId：B 仍服务同一 release',
    ).toBe(releaseId);
  });

  test('3.6 B 完好：JS 点击宿主派发 +1；sitemap 回退列 B 不列 A', async () => {
    expect(serverB, '前置：入口 B server 未启动').toBeTruthy();
    expect(pageB, '前置：入口 B 页面缺失').toBeTruthy();
    const originB = scenario!.origins[1]!;
    const originA = scenario!.origins[0]!;

    const before = statsOf(serverB!);
    await expect(pageB!.locator('#hello-button[data-client-ready="true"]')).toBeVisible();
    const greetRespPromise = pageB!.waitForResponse(
      (res) => res.url() === `${originB}/host/greet` && res.request().method() === 'POST',
    );
    await pageB!.locator('#hello-button').click();
    const greetResp = await greetRespPromise;
    expect(greetResp.status(), '撤销后 B 的 POST /host/greet 应返回 200').toBe(200);
    await expect(pageB!.locator('#hello-response')).toContainText('from aiapp-core host');
    const after = statsOf(serverB!);
    expect(after.hostDispatches, '撤销后 B 的宿主仍应真实派发（+1）').toBe(before.hostDispatches + 1);

    const sitemap = await context!.request.get(`${originB}/sitemap.xml`);
    expect(sitemap.status(), '撤销后 B 的 /sitemap.xml 应为 200').toBe(200);
    const body = await sitemap.text();
    expect(body, 'canonical 回退：B 的 sitemap 现在应列出 B').toContain(originB);
    expect(body, 'B 的 sitemap 不得再列出已撤销的 A').not.toContain(originA);
  });

  test('3.7 浏览器级：撤销后刷新 A 页面 410 不显旧内容；B 页面仍可用', async () => {
    expect(pageA, '前置：入口 A 页面缺失').toBeTruthy();
    expect(pageB, '前置：入口 B 页面缺失').toBeTruthy();

    const reloadA = await pageA!.reload();
    expect(reloadA?.status(), '撤销后浏览器刷新 A 应得到 410').toBe(410);
    const textA = ((await pageA!.locator('body').textContent()) ?? '');
    expect(textA, 'A 页面不得再显示旧壳内容').not.toContain('Hello, aiapp-core');
    expect(textA, 'A 页面不得残留旧宿主响应').not.toContain('from aiapp-core host');
    await expect(pageA!.locator('#hello-button')).toHaveCount(0);

    const reloadB = await pageB!.reload();
    expect(reloadB?.status(), 'B 页面刷新应仍为 200').toBe(200);
    await expect(pageB!.locator('#hello-button[data-client-ready="true"]')).toBeVisible();
    await expect(pageB!.locator('h1').first()).toContainText('Hello');
  });

  test('3.8 重新 initHello（同 lock）不复活 A；revoke 幂等（二次 revoked:false）', async () => {
    expect(scenario, '前置：场景缺失').toBeTruthy();
    const originA = scenario!.origins[0]!;
    const originB = scenario!.origins[1]!;
    const control = await loadControlModule();

    const before = await control.adminReadState(scenario!.dbPath);
    const second = await control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: scenario!.origins,
    });
    expect(second.releaseCreated, '同 lock 重新 initHello 不得重建发布').toBe(false);
    expect(second.releaseId, '重新 initHello 的 releaseId 应不变').toBe(releaseId);
    expect(
      second.entriesRegistered,
      '重新 initHello 不得复活/新增任何入口（含已撤销的 A）',
    ).toEqual([]);

    const after = await control.adminReadState(scenario!.dbPath);
    snapshotCompare(after, before);

    const still = await context!.request.get(`${originA}/`);
    expect(still.status(), '重新初始化后 A 仍必须保持 410').toBe(410);

    const again = await revokeAgainViaModule(scenario!.dbPath, originA);
    expect(
      again.revoked,
      `二次 revoke 应报告 revoked:false（幂等），实际：${JSON.stringify(again)}`,
    ).toBe(false);

    const listed = await listEntriesViaModule(scenario!.dbPath);
    const rowA = listed.find((row) => row.origin === originA);
    const rowB = listed.find((row) => row.origin === originB);
    expect(rowA, `listEntries 应包含 ${originA}`).toBeTruthy();
    expect(rowB, `listEntries 应包含 ${originB}`).toBeTruthy();
    expect(Boolean(rowA!.revoked), 'listEntries：A 应标记为已撤销').toBe(true);
    expect(Boolean(rowB!.revoked), 'listEntries：B 应保持存活').toBe(false);
  });

  test('3.9 目录不可用回归（双入口）：新请求 503 不吐缓存、宿主不派发；恢复后 200 无需重初始化', async () => {
    expect(scenario, '前置：场景缺失').toBeTruthy();
    expect(serverB, '前置：入口 B server 未启动').toBeTruthy();
    const request = context!.request;
    const before = statsOf(serverB!);

    renameSync(scenario!.dbPath, `${scenario!.dbPath}.gone`);
    try {
      const homeA = await request.get(`${scenario!.origins[0]!}/`);
      expect(homeA.status(), '目录不可用时入口 A 的 GET / 应为 503').toBe(503);
      expect(
        homeA.headers()['x-aiapp-release'],
        '503 不得带 x-aiapp-release 头',
      ).toBeUndefined();
      expect(
        (await homeA.text()),
        '目录不可用时不得吐出旧的首页缓存',
      ).not.toContain('Hello, aiapp-core');

      const homeB = await request.get(`${scenario!.origins[1]!}/`);
      expect(homeB.status(), '目录不可用时入口 B 的 GET / 应为 503').toBe(503);

      const greet = await request.post(`${scenario!.origins[1]!}/host/greet`, {
        data: { name: 'e2e' },
      });
      expect(greet.status(), '目录不可用时 B 的宿主请求应为 503').toBe(503);

      const during = statsOf(serverB!);
      expect(during.hostDispatches, '目录不可用期间不得派发宿主').toBe(before.hostDispatches);
      expect(during.unavailable, 'stats.unavailable 应增加').toBeGreaterThan(before.unavailable);
    } finally {
      renameSync(`${scenario!.dbPath}.gone`, scenario!.dbPath);
    }

    const recovered = await request.get(`${scenario!.origins[1]!}/`);
    expect(recovered.status(), '目录恢复后 B 的 GET / 应重新为 200').toBe(200);
    expect(
      recovered.headers()['x-aiapp-release'],
      '恢复后的成功响应应带 x-aiapp-release（无需重新初始化）',
    ).toBe(releaseId);

    // 收尾：关闭浏览器上下文与双 server，端口必须完全释放
    await context!.close();
    context = undefined;
    await launched!.close();
    launched = undefined;
    await expectPortBindable(scenario!.ports[0]!);
    await expectPortBindable(scenario!.ports[1]!);
  });
});
