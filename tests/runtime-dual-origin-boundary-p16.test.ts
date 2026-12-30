// P16 Seat 1 — Face C: dual-origin read-path boundary. The runtime resolves
// every entry into TWO origin sources — `canonicalOrigin` (is_canonical=1 AND
// revoked=0, never falling back) and `publicOrigins` (all revoked=0 origins,
// rowid order). This pins the gap matrix the existing dual-origin suites
// (scenario3, canonical-seo, public-detail) leave open:
//   1. catalog-level matrix: both live / canonical revoked (canonicalOrigin
//      null, never re-assigned to the sibling) / both revoked (410 everywhere)
//   2. the surviving sibling serves 200 WITHOUT a canonical Link header while
//      its sitemap falls back to itself
//   3. cross-(app, environment) tuple isolation: one tuple's resolution never
//      lists another tuple's origins
//   4. pure-helper boundaries of the header/xml emitters over those sources
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import { revokeEntry } from '../src/control/entry-admin.js';
import { buildApp } from '../src/build/index.js';
import { resolveActiveEntry } from '../src/runtime/catalog.js';
import { startDevServer } from '../src/runtime/server.js';
import { canonicalLinkHeader, robotsTxt, sitemapXml } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson, helloPluginDir } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { startProviderPeerServer } from './helpers/providerPeerFixture.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;

async function fetchStatus(origin: string, path: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const res = await fetch(`${origin}${path}`);
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return { status: res.status, headers, body: await res.text() };
}

async function buildAndInitHello(scenario: Scenario): Promise<void> {
  const indexablePluginDir = join(scenario.workDir, 'indexable-hello-plugin');
  cpSync(helloPluginDir(), indexablePluginDir, { recursive: true });
  const shellPath = join(indexablePluginDir, 'shell.html');
  writeFileSync(
    shellPath,
    readFileSync(shellPath, 'utf8').replace(/<meta\s+name="robots"\s+content="noindex,\s*nofollow"\s*\/>\s*/i, ''),
    'utf8',
  );
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': indexablePluginDir },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
}

test.describe('P16 Face C: 双源读取路径边界', () => {
  test.describe.configure({ mode: 'serial' });

  test('pure helpers: canonical Link hardening and sitemap boundaries over the two origin sources', () => {
    expect(canonicalLinkHeader({ canonicalOrigin: 'http://a.example' }, '/')).toBe('<http://a.example/>; rel="canonical"');
    expect(canonicalLinkHeader({ canonicalOrigin: 'http://a.example' }, '/guide/start')).toBe('<http://a.example/guide/start>; rel="canonical"');
    expect(canonicalLinkHeader({ canonicalOrigin: null }, '/')).toBeNull();
    expect(canonicalLinkHeader({ canonicalOrigin: '  ' }, '/')).toBeNull();
    expect(canonicalLinkHeader({ canonicalOrigin: 'http://a.example' }, 'not-a-path')).toBeNull();
    expect(canonicalLinkHeader({ canonicalOrigin: 'http://a.example' }, '/a b')).toBeNull();
    expect(canonicalLinkHeader({ canonicalOrigin: 'http://⚡.example' }, '/')).toBeNull();
    expect(canonicalLinkHeader({ canonicalOrigin: 'http://a.example/x\r\nInjected: 1' }, '/')).toBeNull();

    expect(sitemapXml(null)).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n');
    const escaped = sitemapXml('http://a.example/?x=1&y=2');
    expect(escaped).toContain('<loc>http://a.example/?x=1&amp;y=2/</loc>');
    expect(sitemapXml('http://a.example')).toContain('<loc>http://a.example/</loc>');
    expect(sitemapXml("http://a.example/<script>")).toContain('&lt;script&gt;');

    expect(robotsTxt(null)).toBe('User-agent: *\nAllow: /\n');
    expect(robotsTxt('http://a.example')).toBe('User-agent: *\nAllow: /\nSitemap: http://a.example/sitemap.xml\n');
    expect(robotsTxt('http://a.example/')).toBe('User-agent: *\nAllow: /\nSitemap: http://a.example/sitemap.xml\n');
  });

  test('catalog matrix: both live / canonical revoked never falls back / both revoked', async () => {
    const portA = await pickPort(PORT_BAND);
    const portB = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16c-catalog', fixturePath: exampleFullAppJson(), ports: [portA, portB] });
    try {
      await buildAndInitHello(scenario);
      const originA = scenario.origins[0]!;
      const originB = scenario.origins[1]!;

      const live = resolveActiveEntry(scenario.dbPath, originA);
      expect(live.status).toBe('ok');
      if (live.status === 'ok') {
        expect(live.canonicalOrigin, '双活：canonicalOrigin 指向 A').toBe(originA);
        expect(live.publicOrigins, '双活：publicOrigins 按行序 [A, B]').toEqual([originA, originB]);
      }
      const fromB = resolveActiveEntry(scenario.dbPath, originB);
      expect(fromB.status).toBe('ok');
      if (fromB.status === 'ok') {
        expect(fromB.canonicalOrigin).toBe(originA);
        expect(fromB.publicOrigins).toEqual([originA, originB]);
      }

      expect(revokeEntry({ dbPath: scenario.dbPath, origin: originA }).revoked).toBe(true);
      const afterA = resolveActiveEntry(scenario.dbPath, originB);
      expect(afterA.status).toBe('ok');
      if (afterA.status === 'ok') {
        expect(afterA.canonicalOrigin, 'A 撤销后 canonicalOrigin 必须为 null（绝不回退到 B）').toBeNull();
        expect(afterA.publicOrigins, 'publicOrigins 不得再含 A').toEqual([originB]);
        expect(afterA.releaseId, '撤销入口不改变 release').toBe(live.status === 'ok' ? live.releaseId : '');
      }
      const revokedEntry = resolveActiveEntry(scenario.dbPath, originA);
      expect(revokedEntry.status, '撤销入口自身解析为 revoked').toBe('revoked');

      expect(revokeEntry({ dbPath: scenario.dbPath, origin: originB }).revoked).toBe(true);
      expect(resolveActiveEntry(scenario.dbPath, originB).status, '双撤销后 B 解析 revoked').toBe('revoked');
    } finally {
      cleanupScenario(scenario);
    }
  });

  test('surviving sibling serves 200 without a canonical Link header while the sitemap falls back to itself; revoked origin 410', async () => {
    const portA = await pickPort(PORT_BAND);
    const portB = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16c-http', fixturePath: exampleFullAppJson(), ports: [portA, portB] });
    let serverA: DevServer | undefined;
    let serverB: DevServer | undefined;
    try {
      await buildAndInitHello(scenario);
      serverA = await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port: portA });
      serverB = await startDevServer({ dbPath: scenario.dbPath, workDir: scenario.workDir, port: portB });
      const originA = scenario.origins[0]!;
      const originB = scenario.origins[1]!;

      const homeA = await fetchStatus(originA, '/');
      expect(homeA.status).toBe(200);
      expect(homeA.headers['link'], '双活：A 页面带 canonical Link 指向 A').toBe(`<${originA}/>; rel="canonical"`);
      const sitemapA = await fetchStatus(originA, '/sitemap.xml');
      expect(sitemapA.status).toBe(200);
      expect(sitemapA.body).toContain(`<loc>${originA}/</loc>`);
      expect(sitemapA.body).not.toContain(originB);
      const robotsA = await fetchStatus(originA, '/robots.txt');
      expect(robotsA.status).toBe(200);
      expect(robotsA.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(robotsA.body).toBe(`User-agent: *\nAllow: /\nSitemap: ${originA}/sitemap.xml\n`);

      expect(revokeEntry({ dbPath: scenario.dbPath, origin: originA }).revoked).toBe(true);

      const revokedHome = await fetchStatus(originA, '/');
      expect(revokedHome.status, '撤销入口 GET / 410').toBe(410);
      const revokedSitemap = await fetchStatus(originA, '/sitemap.xml');
      expect(revokedSitemap.status, '撤销入口 sitemap 410').toBe(410);
      const revokedRobots = await fetchStatus(originA, '/robots.txt');
      expect(revokedRobots.status, '撤销入口 robots 410').toBe(410);

      const homeB = await fetchStatus(originB, '/');
      expect(homeB.status, '存活 B 仍 200').toBe(200);
      expect(homeB.headers['link'], 'canonical 撤销后 B 页面不得带任何 canonical Link 头（绝不回退）').toBeUndefined();
      const sitemapB = await fetchStatus(originB, '/sitemap.xml');
      expect(sitemapB.status, '存活 B 的 sitemap 200').toBe(200);
      expect(sitemapB.body, 'B 的 sitemap 回退列 B').toContain(`<loc>${originB}/</loc>`);
      expect(sitemapB.body, 'B 的 sitemap 不得再引用 A').not.toContain(originA);
      const robotsB = await fetchStatus(originB, '/robots.txt');
      expect(robotsB.status, '存活 B 的 robots.txt 200').toBe(200);
      expect(robotsB.body).toBe(`User-agent: *\nAllow: /\nSitemap: ${originB}/sitemap.xml\n`);
      expect(robotsB.body).not.toContain(originA);

      expect(revokeEntry({ dbPath: scenario.dbPath, origin: originB }).revoked).toBe(true);
      const gone = await fetchStatus(originB, '/');
      expect(gone.status, '双撤销：B 也 410').toBe(410);
    } finally {
      if (serverA) await serverA.close();
      if (serverB) await serverB.close();
      await expectPortBindable(portA);
      await expectPortBindable(portB);
      cleanupScenario(scenario);
    }
  });

  test('cross-tuple isolation: one (app, environment) resolution never lists another tuple origins', async () => {
    const portA = await pickPort(PORT_BAND);
    const portB = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p16c-tuples', fixturePath: exampleFullAppJson(), ports: [portA, portB] });
    let server: DevServer | undefined;
    try {
      const setup = await startProviderPeerServer(scenario);
      server = setup.peerServer;
      const dbPath = scenario.dbPath;
      const providerOrigin = scenario.origins[0]!;
      const peerOrigin = scenario.origins[1]!;

      const providerView = resolveActiveEntry(dbPath, providerOrigin);
      expect(providerView.status).toBe('ok');
      if (providerView.status === 'ok') {
        expect(providerView.appId).toBe('hello');
        expect(providerView.publicOrigins, 'hello 元组的 publicOrigins 决不列出 hello-peer 的 origin').not.toContain(peerOrigin);
        expect(providerView.canonicalOrigin, 'hello 元组的 canonical 决不指向 peer').toBe(providerOrigin);
      }
      const peerView = resolveActiveEntry(dbPath, peerOrigin);
      expect(peerView.status).toBe('ok');
      if (peerView.status === 'ok') {
        expect(peerView.appId).toBe('hello-peer');
        expect(peerView.publicOrigins, 'hello-peer 元组的 publicOrigins 决不列出 hello 的 origin').not.toContain(providerOrigin);
        expect(peerView.canonicalOrigin).toBe(peerOrigin);
        expect(peerView.releaseId, 'peer 元组解析出自己的 release').toBe(setup.peerReleaseId);
      }

      expect(revokeEntry({ dbPath, origin: peerOrigin }).revoked).toBe(true);
      const providerAfterPeerRevoke = resolveActiveEntry(dbPath, providerOrigin);
      expect(providerAfterPeerRevoke.status, '撤销 peer 元组不得波及 hello 元组解析').toBe('ok');
      if (providerAfterPeerRevoke.status === 'ok') {
        expect(providerAfterPeerRevoke.canonicalOrigin).toBe(providerOrigin);
      }
    } finally {
      if (server) await server.close();
      for (const p of scenario.ports) await expectPortBindable(p);
      cleanupScenario(scenario);
    }
  });
});
