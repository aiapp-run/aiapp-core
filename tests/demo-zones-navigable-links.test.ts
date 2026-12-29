import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildApp } from '../dist/build/index.js';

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
