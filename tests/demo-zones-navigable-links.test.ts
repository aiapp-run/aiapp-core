import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildApp } from '../dist/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../dist/control/index.js';
import { htmlDeclaresNoIndex } from '../dist/runtime/public-response.js';
import { startDevServer } from '../dist/runtime/server.js';

const REPO_ROOT = resolve(new URL('..', import.meta.url).pathname);

test('public-guide root shell renders clickable <a> links to /guide/start and /guide/faq', () => {
  const html = readFileSync(join(REPO_ROOT, 'examples/public-guide/plugin/shell.html'), 'utf8');
  assert.match(html, /<a\s+href="\/guide\/start"[^>]*>[\s\S]*?\/guide\/start[\s\S]*?<\/a>/);
  assert.match(html, /<a\s+href="\/guide\/faq"[^>]*>[\s\S]*?\/guide\/faq[\s\S]*?<\/a>/);
});

test('public-guide subpages link back to root and sibling pages', () => {
  const startHtml = readFileSync(join(REPO_ROOT, 'examples/public-guide/plugin/start.html'), 'utf8');
  assert.match(startHtml, /<a\s+href="\/"[^>]*>/);
  assert.match(startHtml, /<a\s+href="\/guide\/faq"[^>]*>/);

  const faqHtml = readFileSync(join(REPO_ROOT, 'examples/public-guide/plugin/faq.html'), 'utf8');
  assert.match(faqHtml, /<a\s+href="\/"[^>]*>/);
  assert.match(faqHtml, /<a\s+href="\/guide\/start"[^>]*>/);
});

test('public-detail root shell renders a clickable <a> link to /detail and detail.html links back to /', () => {
  const shellHtml = readFileSync(join(REPO_ROOT, 'examples/public-detail/plugin/shell.html'), 'utf8');
  assert.match(shellHtml, /<a\s+href="\/detail"[^>]*>[\s\S]*?\/detail[\s\S]*?<\/a>/);

  const detailHtml = readFileSync(join(REPO_ROOT, 'examples/public-detail/plugin/detail.html'), 'utf8');
  assert.match(detailHtml, /<a\s+href="\/"[^>]*>/);
});

test('tutorial example apps declare description, explicit noindex/nofollow policy, and root-relative canonical links', () => {
  const pages = [
    { file: 'examples/hello/plugin/shell.html', path: '/' },
    { file: 'examples/public-guide/plugin/shell.html', path: '/' },
    { file: 'examples/public-guide/plugin/start.html', path: '/guide/start' },
    { file: 'examples/public-guide/plugin/faq.html', path: '/guide/faq' },
    { file: 'examples/public-detail/plugin/shell.html', path: '/' },
    { file: 'examples/public-detail/plugin/detail.html', path: '/detail' },
  ];
  for (const page of pages) {
    const html = readFileSync(join(REPO_ROOT, page.file), 'utf8');
    assert.match(html, /<meta\s+name="description"\s+content="[^"]{20,}"\s*\/>/, `${page.file} missing description`);
    assert.match(html, /<meta\s+name="robots"\s+content="noindex, nofollow"\s*\/>/, `${page.file} missing noindex, nofollow`);
    assert.ok(html.includes(`<link rel="canonical" href="${page.path}" />`), `${page.file} missing canonical link for ${page.path}`);
  }
});

test('dev server serves all 3 tutorial example apps with resolved self-referencing canonical URLs and excludes noindex apps from sitemap.xml', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-tutorial-meta-'));
  const specs: readonly {
    name: string;
    appJsonPath: string;
    pluginDirs: Record<string, string>;
    routes: readonly string[];
  }[] = [
    {
      name: 'hello',
      appJsonPath: join(REPO_ROOT, 'examples/hello/app.json'),
      pluginDirs: { 'hello-plugin': join(REPO_ROOT, 'examples/hello/plugin') },
      routes: ['/'],
    },
    {
      name: 'public-guide',
      appJsonPath: join(REPO_ROOT, 'examples/public-guide/app.json'),
      pluginDirs: { 'public-guide-plugin': join(REPO_ROOT, 'examples/public-guide/plugin') },
      routes: ['/', '/guide/start', '/guide/faq'],
    },
    {
      name: 'public-detail',
      appJsonPath: join(REPO_ROOT, 'examples/public-detail/app.json'),
      pluginDirs: { 'pd-plugin': join(REPO_ROOT, 'examples/public-detail/plugin') },
      routes: ['/', '/detail'],
    },
  ];
  try {
    for (const spec of specs) {
      const workDir = join(root, spec.name);
      const dbPath = join(root, `${spec.name}.sqlite`);
      const stageAppJson = join(root, `${spec.name}.app.json`);
      mkdirSync(workDir, { recursive: true });
      runMigrations(dbPath);
      const server = await startDevServer({ dbPath, workDir, port: 0 });
      try {
        const baseDecl = JSON.parse(readFileSync(spec.appJsonPath, 'utf8'));
        writeFileSync(stageAppJson, JSON.stringify({ ...baseDecl, domains: [server.origin] }, null, 2), 'utf8');
        await buildApp({ appJsonPath: stageAppJson, workDir, pluginDirs: spec.pluginDirs });
        if (spec.name !== 'public-guide') {
          prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
        }
        initHello({ dbPath, workDir, allowedOrigins: [server.origin] });

        for (const route of spec.routes) {
          const res = await fetch(`${server.origin}${route}`);
          assert.equal(res.status, 200, `${spec.name} ${route} status`);
          const html = await res.text();
          assert.match(html, /<meta\s+name="description"\s+content="[^"]+"\s*\/>/);
          assert.match(html, /<meta\s+name="robots"\s+content="noindex, nofollow"\s*\/>/);
          const expectedCanonicalHref = route === '/' ? `${server.origin}/` : route;
          assert.ok(
            html.includes(`<link rel="canonical" href="${expectedCanonicalHref}" />`),
            `${spec.name} ${route} must include canonical link ${expectedCanonicalHref}`,
          );
          assert.equal(res.headers.get('link'), `<${server.origin}${route}>; rel="canonical"`);
        }

        const robotsRes = await fetch(`${server.origin}/robots.txt`);
        assert.equal(robotsRes.status, 200);
        assert.equal(await robotsRes.text(), 'User-agent: *\nAllow: /\n');

        const sitemapRes = await fetch(`${server.origin}/sitemap.xml`);
        assert.equal(sitemapRes.status, 200);
        assert.equal(sitemapRes.headers.get('content-type'), 'application/xml; charset=utf-8');
        const sitemapBody = await sitemapRes.text();
        assert.equal(
          sitemapBody,
          '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n',
        );
        assert.ok(!sitemapBody.includes('<url>'), `${spec.name} noindex app must not emit <url> in sitemap.xml`);
        assert.ok(!sitemapBody.includes('<loc>'), `${spec.name} noindex app must not emit <loc> in sitemap.xml`);
      } finally {
        await server.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dev server includes indexable apps in /sitemap.xml and robots.txt Sitemap, and htmlDeclaresNoIndex parses robots directives accurately', async () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  assert.equal(htmlDeclaresNoIndex(enc('<html><head><meta name="robots" content="noindex, nofollow" /></head></html>')), true);
  assert.equal(htmlDeclaresNoIndex(enc("<html><head><meta content='NOINDEX' name='ROBOTS'></head></html>")), true);
  assert.equal(htmlDeclaresNoIndex(enc('<html><head><meta name="robots" content="none" /></head></html>')), true);
  assert.equal(htmlDeclaresNoIndex(enc('<html><head><meta name="robots" content="index, follow" /></head></html>')), false);
  assert.equal(htmlDeclaresNoIndex(enc('<html><head><meta name="description" content="robots noindex docs" /></head></html>')), false);
  assert.equal(htmlDeclaresNoIndex(enc('<html><head><!-- <meta name="robots" content="noindex" /> --></head></html>')), false);
  assert.equal(htmlDeclaresNoIndex(enc('<html><head><title>App</title></head><body><meta name="robots" content="noindex" /></body></html>')), false);

  const root = mkdtempSync(join(tmpdir(), 'core-indexable-sitemap-'));
  try {
    const workDir = join(root, 'work');
    const pluginDir = join(root, 'plugin');
    const dbPath = join(root, 'catalog.sqlite');
    const appJsonPath = join(root, 'app.json');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'indexable-app-plugin',
        version: '0.1.0',
        exports: { shell: { kind: 'shell', entry: './shell.html' } },
      }),
    );
    writeFileSync(
      join(pluginDir, 'shell.html'),
      [
        '<!doctype html>',
        '<html lang="en">',
        '  <head>',
        '    <meta charset="utf-8" />',
        '    <meta name="description" content="Public indexable application." />',
        '    <meta name="robots" content="index, follow" />',
        '    <link rel="canonical" href="/" />',
        '    <title>Indexable App</title>',
        '  </head>',
        '  <body><h1>Indexable</h1></body>',
        '</html>',
        '',
      ].join('\n'),
    );
    runMigrations(dbPath);
    const server = await startDevServer({ dbPath, workDir, port: 0 });
    try {
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'indexable-app',
          name: 'indexable-app',
          environment: 'local',
          domains: [server.origin],
          plugins: [{ id: 'indexable-app-plugin', version: '0.1.0', exports: ['shell'] }],
        }),
      );
      await buildApp({ appJsonPath, workDir, pluginDirs: { 'indexable-app-plugin': pluginDir } });
      initHello({ dbPath, workDir, allowedOrigins: [server.origin] });

      const robotsRes = await fetch(`${server.origin}/robots.txt`);
      assert.equal(robotsRes.status, 200);
      assert.equal(await robotsRes.text(), `User-agent: *\nAllow: /\nSitemap: ${server.origin}/sitemap.xml\n`);

      const sitemapRes = await fetch(`${server.origin}/sitemap.xml`);
      assert.equal(sitemapRes.status, 200);
      const sitemapBody = await sitemapRes.text();
      assert.ok(sitemapBody.includes(`<loc>${server.origin}/</loc>`));
    } finally {
      await server.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildApp rejects external, query-bearing, traversal, and unsupported-attribute <link rel="canonical"> tags', async () => {
  const cases = [
    '<link rel="canonical" href="https://evil.example/" />',
    '<link rel="canonical" href="/?utm_source=x" />',
    '<link rel="canonical" href="/../secret" />',
    '<link rel="canonical" href="/" media="screen" />',
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const scratch = mkdtempSync(join(tmpdir(), `core-bad-canonical-${i}-`));
    try {
      const pluginDir = join(scratch, 'plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'bad-canon',
          version: '0.1.0',
          exports: { shell: { kind: 'shell', entry: './shell.html' } },
        }),
      );
      writeFileSync(
        join(pluginDir, 'shell.html'),
        `<!doctype html><html lang="en"><head><meta charset="utf-8" />${cases[i]}<title>Bad</title></head><body>Hi</body></html>`,
      );
      const appJsonPath = join(scratch, 'app.json');
      writeFileSync(
        appJsonPath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'bad-canon-app',
          name: 'bad-canon-app',
          environment: 'local',
          domains: ['http://127.0.0.1:49999'],
          plugins: [{ id: 'bad-canon', version: '0.1.0', exports: ['shell'] }],
        }),
      );
      await assert.rejects(
        () => buildApp({ appJsonPath, workDir: join(scratch, 'out'), pluginDirs: { 'bad-canon': pluginDir } }),
        /canonical/i,
        `expected buildApp to reject ${cases[i]}`,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});

test('buildApp accepts declared navigation links in both public-guide and public-detail demo apps', async () => {
  const guideWorkDir = mkdtempSync(join(tmpdir(), 'core-guide-nav-'));
  const detailWorkDir = mkdtempSync(join(tmpdir(), 'core-detail-nav-'));
  try {
    const guideBuild = await buildApp({
      appJsonPath: join(REPO_ROOT, 'examples/public-guide/app.json'),
      workDir: guideWorkDir,
      pluginDirs: { 'public-guide-plugin': join(REPO_ROOT, 'examples/public-guide/plugin') },
    });
    assert.equal(guideBuild.lock.publicPages?.length, 2);

    const detailBuild = await buildApp({
      appJsonPath: join(REPO_ROOT, 'examples/public-detail/app.json'),
      workDir: detailWorkDir,
      pluginDirs: { 'pd-plugin': join(REPO_ROOT, 'examples/public-detail/plugin') },
    });
    assert.ok(detailBuild.lock.artifacts.some((artifact) => artifact.role === 'public-detail'));
  } finally {
    rmSync(guideWorkDir, { recursive: true, force: true });
    rmSync(detailWorkDir, { recursive: true, force: true });
  }
});
