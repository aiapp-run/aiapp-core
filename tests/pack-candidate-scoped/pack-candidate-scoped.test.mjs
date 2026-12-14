import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pack-app-candidate.mjs');
const TSX_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
);

function createScopedPluginFixture(rootDir, pluginId = '@aiapp-run/store-plugin') {
  const pluginDir = path.join(rootDir, 'plugin');
  mkdirSync(pluginDir, { recursive: true });

  const pluginManifest = {
    schemaVersion: 1,
    id: pluginId,
    version: '0.1.0',
    exports: {
      shell: {
        kind: 'shell',
        entry: './shell.html',
      },
    },
  };
  writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    `${JSON.stringify(pluginManifest, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    path.join(pluginDir, 'shell.html'),
    '<!doctype html><html><body><h1>Scoped Plugin Shell</h1></body></html>\n',
    'utf8',
  );

  const appDecl = {
    schemaVersion: 1,
    id: 'scoped-demo',
    name: 'Scoped Demo',
    environment: 'local',
    domains: ['http://127.0.0.1:19600'],
    plugins: [
      {
        id: pluginId,
        version: '0.1.0',
        exports: ['shell'],
      },
    ],
  };
  const appJsonPath = path.join(rootDir, 'app.json');
  writeFileSync(appJsonPath, `${JSON.stringify(appDecl, null, 2)}\n`, 'utf8');

  const outDir = path.join(rootDir, 'out');
  return { pluginDir, appJsonPath, outDir };
}

test('pack-app-candidate accepts scoped --plugin-dir (@aiapp-run/store-plugin) and verifies output', () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'aiapp-pack-scoped-'));
  try {
    const { pluginDir, appJsonPath, outDir } = createScopedPluginFixture(
      tmpDir,
      '@aiapp-run/store-plugin',
    );

    const stdout = execFileSync(
      TSX_BIN,
      [
        PACK_SCRIPT,
        '--app-json',
        appJsonPath,
        '--plugin-dir',
        `@aiapp-run/store-plugin=${pluginDir}`,
        '--out',
        outDir,
        '--origin',
        'http://127.0.0.1:19600',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const manifest = JSON.parse(stdout);
    assert.equal(manifest.schema, 'app-candidate.v1');
    assert.equal(manifest.appId, 'scoped-demo');
    assert.equal(manifest.appVersion, '0.1.0');
    assert.equal(manifest.verification.status, 'pass');

    const candidateDir = path.join(outDir, 'scoped-demo-candidate');
    assert.ok(existsSync(path.join(candidateDir, 'candidate.json')));
    assert.ok(existsSync(path.join(candidateDir, 'lock.json')));

    const lock = JSON.parse(readFileSync(path.join(candidateDir, 'lock.json'), 'utf8'));
    assert.equal(lock.plugins[0].id, '@aiapp-run/store-plugin');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pack-app-candidate rejects invalid --plugin-dir ids fail-closed', () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'aiapp-pack-scoped-invalid-'));
  try {
    const { pluginDir, appJsonPath, outDir } = createScopedPluginFixture(tmpDir);
    const invalidIds = [
      '@UPPER/store-plugin',
      '@domon-ai/',
      '@/store-plugin',
      '../escape',
      '123-bad',
      'bad id',
      '@a/b/c',
    ];

    for (const invalidId of invalidIds) {
      assert.throws(
        () =>
          execFileSync(
            TSX_BIN,
            [
              PACK_SCRIPT,
              '--app-json',
              appJsonPath,
              '--plugin-dir',
              `${invalidId}=${pluginDir}`,
              '--out',
              outDir,
              '--origin',
              'http://127.0.0.1:19600',
            ],
            { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ),
        (err) => err && typeof err === 'object' && err.status === 2,
        `expected exit code 2 for invalid plugin id ${JSON.stringify(invalidId)}`,
      );
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
