import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');

test('package.json exports resolve to built JS and .d.ts files', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const entries = Object.entries(pkg.exports ?? {});
  assert.ok(entries.length >= 15, 'expected all core subpaths in package.json exports');

  for (const [subpath, target] of entries) {
    assert.equal(typeof target, 'object', `${subpath} export target must be a conditional object`);
    assert.equal(typeof target.import, 'string', `${subpath} must declare import`);
    assert.equal(typeof target.types, 'string', `${subpath} must declare types`);
    assert.ok(
      existsSync(path.join(REPO_ROOT, target.import)),
      `missing built JS for ${subpath}: ${target.import}`,
    );
    assert.ok(
      existsSync(path.join(REPO_ROOT, target.types)),
      `missing built .d.ts for ${subpath}: ${target.types}`,
    );
  }
});

test('pure Node imports root and all subpaths without tsx loader', async () => {
  const [
    rootMod,
    contracts,
    pluginLayers,
    pluginManifest,
    build,
    buildPackaging,
    runtime,
    runtimeServer,
    control,
    stagingConfig,
    hostConformance,
    storePublish,
    storePublishOperate,
    storePublishServer,
    storePublishTypes,
    launcher,
  ] = await Promise.all([
    import('aiapp-core'),
    import('aiapp-core/contracts'),
    import('aiapp-core/contracts/plugin-layers'),
    import('aiapp-core/contracts/plugin-manifest'),
    import('aiapp-core/build'),
    import('aiapp-core/build/packaging'),
    import('aiapp-core/runtime'),
    import('aiapp-core/runtime/server'),
    import('aiapp-core/control'),
    import('aiapp-core/control/staging-config'),
    import('aiapp-core/control/host-conformance'),
    import('aiapp-core/control/store-publish'),
    import('aiapp-core/control/store-publish/operate'),
    import('aiapp-core/control/store-publish/server'),
    import('aiapp-core/control/store-publish/types'),
    import('aiapp-core/launcher'),
  ]);

  assert.equal(rootMod.contracts.digestOfJson, contracts.digestOfJson);
  assert.equal(rootMod.pluginLayers.parsePluginLayerContract, pluginLayers.parsePluginLayerContract);
  assert.equal(rootMod.build.buildApp, build.buildApp);
  assert.equal(rootMod.runtime.startDevServer, runtime.startDevServer);
  assert.equal(rootMod.control.runMigrations, control.runMigrations);
  assert.equal(rootMod.storePublish.startStorePublishServer, storePublish.startStorePublishServer);
  assert.equal(rootMod.launcher.launchDev, launcher.launchDev);

  assert.equal(storePublish.storePublishOperation, storePublishOperate.storePublishOperation);
  assert.equal(storePublish.startStorePublishServer, storePublishServer.startStorePublishServer);
  assert.equal(storePublish.StorePublishError, storePublishTypes.StorePublishError);

  const digest = contracts.digestOfJson({ ok: true });
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);

  assert.equal(pluginLayers.PLUGIN_LAYER_CONTRACT_SCHEMA_VERSION, 1);
  assert.equal(pluginLayers.parsePluginPackageId('@demo/widget', 'test'), '@demo/widget');

  assert.equal(build.publicPageArtifactRole('/guide'), 'public-page:/guide');
  assert.equal(typeof build.buildLockedPackageExport, 'function');

  const token = runtime.mintSyntheticSessionToken(
    { id: 'u1', displayName: 'User One', role: 'member', scopes: ['read'] },
    runtime.DEFAULT_LOCAL_SYNTHETIC_SECRET,
  );
  const verified = runtime.verifySyntheticSessionToken(
    token,
    runtime.DEFAULT_LOCAL_SYNTHETIC_SECRET,
  );
  assert.equal(verified?.id, 'u1');

  assert.equal(storePublish.STORE_PUBLISH_API_VERSION, 'store-publish/1');
  assert.equal(launcher.portOfOrigin('http://127.0.0.1:19605'), 19605);

  assert.equal(
    pluginManifest.parseManifestPackageId('@aiapp-run/store-plugin', 'test'),
    '@aiapp-run/store-plugin',
  );
  assert.equal(
    buildPackaging.resolvePluginExportDependencies,
    build.resolvePluginExportDependencies,
  );
  assert.equal(runtimeServer.startDevServer, runtime.startDevServer);
  assert.equal(typeof stagingConfig.evaluateStagingDeployPreflight, 'function');
  assert.equal(typeof stagingConfig.parseWranglerStagingConfig, 'function');

  assert.equal(hostConformance.runHostConformance, control.runHostConformance);
  assert.equal(typeof hostConformance.runAppDataHostConformance, 'function');
  assert.equal(typeof hostConformance.runSecretsConformance, 'function');
  assert.equal(typeof hostConformance.runCustomHostnamesConformance, 'function');
  assert.equal(typeof hostConformance.runReleaseManifestConformance, 'function');
});

test('dist/control runMigrations resolves db/migrations relative to dist/', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'aiapp-core-pkg-exports-'));
  const dbPath = path.join(tmpDir, 'catalog.sqlite');
  try {
    const { runMigrations, adminReadState } = await import('aiapp-core/control');
    runMigrations(dbPath);
    const state = adminReadState(dbPath);
    assert.ok(state.migrations.length > 0, 'expected migrations to be applied from dist/control');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unexported internal src path is rejected by Node exports map', async () => {
  await assert.rejects(
    () => import('aiapp-core/src/contracts/index.ts'),
    (err) => err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  );
});
