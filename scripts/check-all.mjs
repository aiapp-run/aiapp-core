#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSafeJson } from './safe-json.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const TSC_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
);
const PLAYWRIGHT_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'playwright.cmd' : 'playwright',
);

const GENERATED_BARREL_FILES = new Set([
  'index.js',
  'index.d.ts',
  'control/store-publish/index.js',
  'control/store-publish/index.d.ts',
]);

const CORE_PLAYWRIGHT_SUITES = [
  'tests/plugin-layers/plugin-layers.contract.test.ts',
  'tests/plugin-packaging/plugin-packaging.test.ts',
  'tests/downstream-contracts/downstream-contracts.test.ts',
  'tests/staging-config/staging-config.test.ts',
  'tests/guide-decl-r9/public-pages-contract.test.ts',
  'tests/session-verifier-za01/session-verifier.e2e.test.ts',
  'tests/store-publish-z19/store-publish.blackbox.test.ts',
  'tests/hosted-admit-cli.test.ts',
  'tests/hosted-admission-concurrency.test.ts',
  'tests/contracts-validate-normalization.test.ts',
  'tests/tauri-updater-sign-cli.test.ts',
  'tests/hello.e2e.test.ts',
];

const ADDITIONAL_NODE_TEST_SUITES = [
  'scripts/setup-deploy.test.mjs',
  'scripts/staging-release-readiness.test.mjs',
  'scripts/staging-smoke-check.test.mjs',
  'tests/architecture-ratchet.node.test.mjs',
  'tests/contracts/billing.node.test.ts',
  'tests/contracts-build-wave2.node.test.ts',
  'tests/control-entry-admin.node.test.ts',
  'tests/hosted-dispatch-sponsor-gate.node.test.ts',
  'tests/hosted-service-dispatch.node.test.mjs',
  'tests/kernel-admin-digest-boundary.node.test.ts',
  'tests/launcher-boundaries.node.test.ts',
  'tests/official-web-offline-r12/offline-safety-config.node.test.ts',
  'tests/port-band-and-isolation.node.test.ts',
  'tests/source-hygiene/source-hygiene.test.mjs',
  'tests/staging-smoke-etag.node.test.ts',
  'tests/tauri-brand-profile.test.mjs',
  'tests/tauri-device-capabilities.node.test.ts',
  'tests/write-core-contract-ready.test.mjs',
];

const ADDITIONAL_TEST_HARNESSES = ['tests/native-r7c/bundle-identity.node.test.ts'];

function parseArgs(argv) {
  let rebuildDist = false;
  let jsonOutput = false;
  for (const arg of argv) {
    if (arg === '--build') {
      rebuildDist = true;
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/check-all.mjs [--build] [--json]\n' +
          '  --build  Rebuild dist/ via scripts/build-package.mjs before checking dist/ parity\n' +
          '  --json   Emit structured JSON summary to stdout\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { rebuildDist, jsonOutput };
}

function runSubprocess(cmd, args, label, env = process.env) {
  const result = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`${label} failed to spawn: ${result.error.message}`);
  }
  if ((result.status ?? 1) !== 0) {
    const tail = [result.stdout, result.stderr]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join('\n')
      .trim()
      .split('\n')
      .slice(-40)
      .join('\n');
    throw new Error(`${label} exited with code ${String(result.status ?? 1)}\n${tail}`);
  }
  return result.stdout ?? '';
}

function collectFiles(rootDir, predicate, baseDir = rootDir, out = []) {
  if (!existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.local' || entry.name === '.git') {
      continue;
    }
    const absPath = path.join(rootDir, entry.name);
    const relPath = path.relative(baseDir, absPath).split(path.sep).join('/');
    if (entry.isDirectory()) {
      collectFiles(absPath, predicate, baseDir, out);
    } else if (entry.isFile() && predicate(relPath, absPath)) {
      out.push(relPath);
    }
  }
  return out.sort();
}

const FORBIDDEN_HOME_PREFIX = ['/', 'home', '/'].join('');
const HOME_PATH_SCAN_DIRS = ['src', 'scripts', 'config'];
const HOME_PATH_ALLOWLIST = new Map([
  ['src/control/kernel-admin.ts', /\bFORBIDDEN_PATH_MARKERS\b/],
]);

function checkNoHardcodedHomePaths() {
  const violations = [];
  let scannedCount = 0;
  for (const dirName of HOME_PATH_SCAN_DIRS) {
    const absDir = path.join(REPO_ROOT, dirName);
    const files = collectFiles(absDir, () => true);
    for (const rel of files) {
      scannedCount += 1;
      const repoRel = `${dirName}/${rel}`;
      const allowPattern = HOME_PATH_ALLOWLIST.get(repoRel);
      const lines = readFileSync(path.join(absDir, rel), 'utf8').split('\n');
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];
        if (!line.includes(FORBIDDEN_HOME_PREFIX)) {
          continue;
        }
        if (allowPattern && allowPattern.test(line)) {
          continue;
        }
        violations.push(`${repoRel}:${String(idx + 1)}: ${line.trim().slice(0, 120)}`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Hardcoded ${FORBIDDEN_HOME_PREFIX} paths found in production code/scripts/config:\n  - ${violations.join('\n  - ')}\n` +
        'Use import.meta.url, process.cwd(), os.tmpdir(), or CLI/env options instead.',
    );
  }
  return `0 hardcoded ${FORBIDDEN_HOME_PREFIX} paths across ${String(scannedCount)} files in ${HOME_PATH_SCAN_DIRS.join(', ')}`;
}

function checkWorkersDryRun() {
  const stdout = runSubprocess(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'verify-workers-dry-run.mjs'), '--json'],
    'node scripts/verify-workers-dry-run.mjs --json',
  );
  const report = parseSafeJson(stdout);
  assert.equal(report.ok, true, 'workers dry-run report.ok must be true');
  assert.equal(report.healthStatus, 200, 'workers dry-run healthStatus must be 200');
  assert.equal(report.tmpCleaned, true, 'workers dry-run must clean temporary directory');
  runSubprocess(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      path.join(REPO_ROOT, 'tests', 'workers-dry-run', 'workers-dry-run.test.mjs'),
    ],
    'node --test --test-concurrency=1 tests/workers-dry-run/workers-dry-run.test.mjs',
  );
  return `${report.mode} (${String(report.bundleBytes)} bytes, HTTP ${String(report.healthStatus)}, tmp cleaned)`;
}

function checkTypecheck() {
  runSubprocess(TSC_BIN, ['--noEmit'], 'tsc --noEmit');
  return 'tsc --noEmit passed';
}

function checkDistAndExportsParity(rebuildDist) {
  if (rebuildDist) {
    runSubprocess(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-package.mjs')], 'build-package');
  }

  const pkg = parseSafeJson(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const exportsMap = pkg.exports;
  if (typeof exportsMap !== 'object' || exportsMap === null) {
    throw new Error('package.json is missing an "exports" map.');
  }

  let distStat = null;
  try {
    distStat = lstatSync(DIST_DIR);
  } catch {
    distStat = null;
  }
  if (distStat === null || distStat.isSymbolicLink() || !distStat.isDirectory()) {
    throw new Error(
      'dist/ directory is missing. Run "pnpm run build" (node scripts/build-package.mjs) before running check-all.',
    );
  }

  const missingExports = [];
  const checkTarget = (label, relPath) => {
    if (typeof relPath !== 'string' || !relPath.startsWith('./dist/')) {
      missingExports.push(`${label} must target ./dist/* (got ${JSON.stringify(relPath)})`);
      return;
    }
    const abs = path.join(REPO_ROOT, relPath);
    if (!existsSync(abs)) {
      missingExports.push(`${label} -> ${relPath} is missing`);
    }
  };

  checkTarget('package.json#main', pkg.main);
  checkTarget('package.json#types', pkg.types);

  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (typeof target !== 'object' || target === null) {
      missingExports.push(`exports[${subpath}] must be a conditional { types, import } object`);
      continue;
    }
    checkTarget(`exports[${subpath}].import`, target.import);
    checkTarget(`exports[${subpath}].types`, target.types);
  }

  if (missingExports.length > 0) {
    throw new Error(
      `package.json exports / dist/ mismatch:\n  - ${missingExports.join('\n  - ')}\n` +
        'Run "pnpm run build" (node scripts/build-package.mjs) or fix package.json exports.',
    );
  }

  const tmpOutDir = mkdtempSync(path.join(tmpdir(), 'aiapp-core-dist-parity-'));
  try {
    runSubprocess(
      TSC_BIN,
      ['-p', path.join(REPO_ROOT, 'tsconfig.build.json'), '--outDir', tmpOutDir],
      'tsc -p tsconfig.build.json (dist freshness verification)',
    );

    const isCompiledArtifact = (rel) => rel.endsWith('.js') || rel.endsWith('.d.ts');
    const freshFiles = collectFiles(tmpOutDir, isCompiledArtifact);
    const distFiles = collectFiles(DIST_DIR, isCompiledArtifact);
    const freshSet = new Set(freshFiles);
    const distSet = new Set(distFiles);

    const staleFiles = [];
    const missingFromDist = [];
    for (const rel of freshFiles) {
      if (!distSet.has(rel)) {
        missingFromDist.push(rel);
        continue;
      }
      const freshBytes = readFileSync(path.join(tmpOutDir, rel));
      const distBytes = readFileSync(path.join(DIST_DIR, rel));
      if (!freshBytes.equals(distBytes)) {
        staleFiles.push(rel);
      }
    }

    const orphanDistFiles = distFiles.filter(
      (rel) => !freshSet.has(rel) && !GENERATED_BARREL_FILES.has(rel) && !rel.endsWith('.mjs'),
    );
    const missingBarrels = [...GENERATED_BARREL_FILES].filter((rel) => !distSet.has(rel));

    const srcMjsFiles = collectFiles(path.join(REPO_ROOT, 'src'), (rel) => rel.endsWith('.mjs'));
    const distMjsFiles = collectFiles(DIST_DIR, (rel) => rel.endsWith('.mjs'));
    const distMjsSet = new Set(distMjsFiles);
    const staleMjs = distMjsFiles.filter((rel) => {
      const srcPath = path.join(REPO_ROOT, 'src', rel);
      return !existsSync(srcPath) || !readFileSync(srcPath).equals(readFileSync(path.join(DIST_DIR, rel)));
    });
    const missingMjsInDist = srcMjsFiles.filter((rel) => !distMjsSet.has(rel));

    const problems = [];
    if (missingFromDist.length > 0) {
      problems.push(`missing in dist/: ${missingFromDist.slice(0, 10).join(', ')}`);
    }
    if (staleFiles.length > 0) {
      problems.push(
        `stale dist/ files (${String(staleFiles.length)}): ${staleFiles.slice(0, 10).join(', ')}`,
      );
    }
    if (orphanDistFiles.length > 0) {
      problems.push(`orphan dist/ files: ${orphanDistFiles.slice(0, 10).join(', ')}`);
    }
    if (missingBarrels.length > 0) {
      problems.push(`missing generated barrel files: ${missingBarrels.join(', ')}`);
    }
    if (staleMjs.length > 0) {
      problems.push(`stale dist/ .mjs copies (${String(staleMjs.length)}): ${staleMjs.slice(0, 10).join(', ')}`);
    }
    if (missingMjsInDist.length > 0) {
      problems.push(`src/ .mjs files missing from dist/: ${missingMjsInDist.slice(0, 10).join(', ')}`);
    }

    if (problems.length > 0) {
      throw new Error(
        `dist/ is out of sync with src/:\n  - ${problems.join('\n  - ')}\n` +
          'Run "pnpm run build" (node scripts/build-package.mjs) to regenerate dist/.',
      );
    }
  } finally {
    rmSync(tmpOutDir, { recursive: true, force: true });
  }

  runSubprocess(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      path.join(REPO_ROOT, 'tests', 'package-exports', 'package-exports.test.mjs'),
    ],
    'node --test --test-concurrency=1 tests/package-exports/package-exports.test.mjs',
  );

  return `${String(Object.keys(exportsMap).length)} exports verified against fresh dist/ build`;
}

async function checkScopedIdPolicy() {
  const manifestMod = await import(
    pathToFileURL(path.join(DIST_DIR, 'contracts', 'plugin-manifest.js')).href
  );
  const layersMod = await import(
    pathToFileURL(path.join(DIST_DIR, 'contracts', 'plugin-layers.js')).href
  );

  const validIds = [
    'hello-plugin',
    '@aiapp-run/store-plugin',
    '@deepseek-ai/dsh-web',
    '@comfy-org/comfyui-frontend',
  ];
  for (const id of validIds) {
    assert.equal(
      manifestMod.isManifestPackageId(id),
      true,
      `expected isManifestPackageId(${JSON.stringify(id)}) to be true`,
    );
    assert.equal(manifestMod.parseManifestPackageId(id, 'check-all'), id);
    assert.equal(layersMod.parsePluginPackageId(id, 'check-all'), id);
  }

  const invalidIds = [
    '@UPPER/store-plugin',
    '@domon-ai/',
    '@/store-plugin',
    '../escape',
    '123-bad',
    '@a/b/c',
    'bad id',
  ];
  for (const id of invalidIds) {
    assert.equal(
      manifestMod.isManifestPackageId(id),
      false,
      `expected isManifestPackageId(${JSON.stringify(id)}) to be false`,
    );
    assert.throws(() => manifestMod.parseManifestPackageId(id, 'check-all'));
    assert.throws(() => layersMod.parsePluginPackageId(id, 'check-all'));
  }

  const key = manifestMod.formatCatalogExportKey({
    packageId: '@aiapp-run/store-plugin',
    version: '0.1.6',
    exportName: 'market',
  });
  assert.equal(key, '@aiapp-run/store-plugin@0.1.6#market');
  assert.deepEqual(manifestMod.parseCatalogExportKey(key), {
    packageId: '@aiapp-run/store-plugin',
    version: '0.1.6',
    exportName: 'market',
  });

  const depSpec = manifestMod.formatDepImportSpecifier({
    packageId: '@aiapp-run/store-plugin',
    exportName: 'market',
  });
  assert.equal(depSpec, 'aiapp:dep/@aiapp-run/store-plugin/market');
  assert.deepEqual(manifestMod.parseDepImportSpecifier(depSpec), {
    packageId: '@aiapp-run/store-plugin',
    exportName: 'market',
  });

  const packScriptPath = path.join(REPO_ROOT, 'scripts', 'pack-app-candidate.mjs');
  const packScriptSrc = readFileSync(packScriptPath, 'utf8');
  if (!packScriptSrc.includes('parseManifestPackageId')) {
    throw new Error(
      'scripts/pack-app-candidate.mjs must validate --plugin-dir IDs with parseManifestPackageId from src/contracts/plugin-manifest.ts so scoped IDs (@scope/name) are accepted.',
    );
  }

  const examplesDir = path.join(REPO_ROOT, 'examples');
  const manifestFiles = collectFiles(
    examplesDir,
    (rel) => rel.endsWith('/plugin.json') || rel === 'plugin.json' || rel.endsWith('/app.json') || rel === 'app.json',
  );
  const violations = [];
  for (const rel of manifestFiles) {
    const abs = path.join(examplesDir, rel);
    const doc = parseSafeJson(readFileSync(abs, 'utf8'));
    if (rel.endsWith('plugin.json')) {
      if (!manifestMod.isManifestPackageId(doc.id)) {
        violations.push(`examples/${rel}: invalid plugin id ${JSON.stringify(doc.id)}`);
      }
      for (const [expName, expDecl] of Object.entries(doc.exports ?? {})) {
        for (const dep of expDecl?.dependencies ?? []) {
          if (!manifestMod.isManifestPackageId(dep?.packageId)) {
            violations.push(
              `examples/${rel} exports.${expName}: invalid dependency packageId ${JSON.stringify(dep?.packageId)}`,
            );
          }
        }
      }
    } else {
      for (const pluginRef of doc.plugins ?? []) {
        if (!manifestMod.isManifestPackageId(pluginRef?.id)) {
          violations.push(`examples/${rel}: invalid plugins[].id ${JSON.stringify(pluginRef?.id)}`);
        }
      }
      for (const assembledRef of doc.assembledExports ?? []) {
        if (!manifestMod.isManifestPackageId(assembledRef?.packageId)) {
          violations.push(
            `examples/${rel}: invalid assembledExports[].packageId ${JSON.stringify(assembledRef?.packageId)}`,
          );
        }
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Invalid plugin/package IDs found in examples/ (use PLUGIN_ID_PATTERN from src/contracts/plugin-manifest.ts):\n  - ${violations.join('\n  - ')}`,
    );
  }

  const scopedPackTest = path.join(
    REPO_ROOT,
    'tests',
    'pack-candidate-scoped',
    'pack-candidate-scoped.test.mjs',
  );
  if (existsSync(scopedPackTest)) {
    runSubprocess(
      process.execPath,
      ['--test', scopedPackTest],
      'node --test --test-concurrency=1 tests/pack-candidate-scoped/pack-candidate-scoped.test.mjs',
    );
  }

  return `canonical scoped ID policy and ${String(manifestFiles.length)} example manifests verified`;
}

async function checkSharedExternalsDeduplication() {
  const manifestMod = await import(
    pathToFileURL(path.join(DIST_DIR, 'contracts', 'plugin-manifest.js')).href
  );
  const layersMod = await import(
    pathToFileURL(path.join(DIST_DIR, 'contracts', 'plugin-layers.js')).href
  );

  const deduped = manifestMod.dedupeSharedExternalEntries([
    ...manifestMod.DEFAULT_HOST_SHARED_EXTERNALS,
    'react',
    { specifier: 'react', provider: 'host', version: '19.3.1' },
    { specifier: 'react-dom', provider: 'host', version: '19.3.1' },
    '@deepseek-ai/dsh-client-*',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-locale',
  ]);
  const reactMatches = deduped.filter((entry) => entry.specifier === 'react');
  assert.equal(reactMatches.length, 1, 'react must appear exactly once after deduplication');
  assert.equal(reactMatches[0].version, '19.3.1');

  assert.throws(
    () =>
      manifestMod.dedupeSharedExternalEntries([
        { specifier: 'react', provider: 'host', version: '19.2.0' },
        { specifier: 'react', provider: 'host', version: '19.3.1' },
      ]),
    /conflicting version/i,
    'conflicting shared external versions must fail closed',
  );

  const resolvedExact = manifestMod.resolveSharedExternalTarget(
    '@deepseek-ai/dsh-client-locale',
    deduped,
  );
  assert.equal(resolvedExact?.entry.specifier, '@deepseek-ai/dsh-client-locale');
  assert.equal(resolvedExact?.resolvedPath, '@deepseek-ai/dsh-client-locale');
  const resolvedWildcard = manifestMod.resolveSharedExternalTarget(
    '@deepseek-ai/dsh-client-ui-primitives',
    deduped,
  );
  assert.equal(resolvedWildcard?.entry.specifier, '@deepseek-ai/dsh-client-*');
  assert.equal(resolvedWildcard?.resolvedPath, '@deepseek-ai/dsh-client-ui-primitives');

  const contractsMod = await import(
    pathToFileURL(path.join(DIST_DIR, 'contracts', 'index.js')).href
  );
  const marketDigest = contractsMod.digestOf('check-all-store-market');
  const composerDigest = contractsMod.digestOf('check-all-dsh-composer');
  const comfyDigest = contractsMod.digestOf('check-all-comfy-view');

  const layer2A = layersMod.parsePluginLayerContract({
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId: '@aiapp-run/store-plugin',
    version: '0.1.0',
    exportName: 'market',
    exportKind: 'view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: marketDigest,
      viewId: 'market',
      viewLabel: 'Market',
    },
    loadStrategy: 'lazy-on-demand',
    hotToggle: true,
    faultIsolation: {
      scope: 'single-plugin',
      preservesHostState: true,
      independentRetry: true,
    },
    sharedExternals: [
      { specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' },
    ],
  });
  const layer2B = layersMod.parsePluginLayerContract({
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId: '@deepseek-ai/dsh-composer',
    version: '0.1.0',
    exportName: 'composer',
    exportKind: 'view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: composerDigest,
      viewId: 'composer',
      viewLabel: 'Composer',
    },
    loadStrategy: 'lazy-on-demand',
    hotToggle: true,
    faultIsolation: {
      scope: 'single-plugin',
      preservesHostState: true,
      independentRetry: true,
    },
    sharedExternals: [
      { specifier: 'react', versionRange: '^19.0.0', singleton: true, owner: 'host-shell' },
    ],
  });
  const merged = layersMod.deduplicateSharedExternals([layer2A, layer2B]);
  assert.equal(merged.kind, 'resolved');
  assert.equal(merged.entries.length, 1);
  assert.deepEqual(merged.entries[0].consumers, [
    '@aiapp-run/store-plugin',
    '@deepseek-ai/dsh-composer',
  ]);

  const conflictingLayer2 = layersMod.parsePluginLayerContract({
    ...layer2B,
    packageId: '@comfy-org/comfy-view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: comfyDigest,
      viewId: 'comfy',
      viewLabel: 'Comfy',
    },
    sharedExternals: [
      { specifier: 'react', versionRange: '^18.0.0', singleton: true, owner: 'host-shell' },
    ],
  });
  const conflict = layersMod.deduplicateSharedExternals([layer2A, conflictingLayer2]);
  assert.equal(conflict.kind, 'conflict');

  const examplesDir = path.join(REPO_ROOT, 'examples');
  const pluginFiles = collectFiles(
    examplesDir,
    (rel) => rel.endsWith('/plugin.json') || rel === 'plugin.json',
  );
  let auditedExternals = 0;
  for (const rel of pluginFiles) {
    const doc = parseSafeJson(readFileSync(path.join(examplesDir, rel), 'utf8'));
    const manifestExternals = Array.isArray(doc.sharedExternals) ? doc.sharedExternals : [];
    for (const [expName, expDecl] of Object.entries(doc.exports ?? {})) {
      const exportExternals = Array.isArray(expDecl?.sharedExternals)
        ? expDecl.sharedExternals
        : [];
      if (manifestExternals.length > 0 || exportExternals.length > 0) {
        manifestMod.dedupeSharedExternalEntries(
          [...manifestExternals, ...exportExternals],
          `examples/${rel}#${expName}.sharedExternals`,
        );
        auditedExternals += 1;
      }
    }
  }

  return `shared externals deduplication, precedence, and conflict fail-closed verified (${String(auditedExternals)} example export rules audited)`;
}

async function checkStagingTopologyAndContract() {
  const stagingMod = await import(
    pathToFileURL(path.join(DIST_DIR, 'control', 'staging-config.js')).href
  );

  const builtArtifact = stagingMod.buildStagingTopologyArtifact();
  const parsedBuilt = stagingMod.parseStagingTopology(builtArtifact, 'builtStagingTopology');
  const computedDigest = stagingMod.computeStagingTopologyDigest(parsedBuilt);
  assert.equal(
    builtArtifact.topologyDigest,
    computedDigest,
    'built staging topology digest must match computeStagingTopologyDigest',
  );

  const syncPath = path.join(tmpdir(), 'aiapp-6repo-sync', 'staging-topology.json');
  let syncDetail = 'sync artifact absent (CI/isolated mode)';
  if (existsSync(syncPath)) {
    const syncRaw = parseSafeJson(readFileSync(syncPath, 'utf8'));
    const parsedSync = stagingMod.parseStagingTopology(syncRaw, syncPath);
    const syncComputedDigest = stagingMod.computeStagingTopologyDigest(parsedSync);
    assert.equal(
      syncRaw.topologyDigest,
      syncComputedDigest,
      `${syncPath} topologyDigest must match its parsed contract`,
    );
    assert.equal(
      syncComputedDigest,
      computedDigest,
      `${syncPath} digest (${syncComputedDigest}) drifted from buildStagingTopologyArtifact() (${computedDigest})`,
    );
    syncDetail = `sync artifact digest matched (${computedDigest.slice(0, 19)}...)`;
  }

  return `${String(Object.keys(parsedBuilt.repos).length)} repos verified, ${syncDetail}`;
}

const Z_STAGING_AUDIT_REPOS = [
  { repoId: 'core', repoName: 'aiapp-core' },
  { repoId: 'gitcell', repoName: 'aiapp-gitcell' },
  { repoId: 'comfyui', repoName: 'aiapp-comfyui' },
];

export function resolveZStagingAuditRepos(workspaceDir, env = process.env) {
  if (typeof env.AIAPP_REPOS_DIR === 'string' && env.AIAPP_REPOS_DIR.trim().length > 0) {
    return {
      selectedRepos: Z_STAGING_AUDIT_REPOS.map((entry) => entry.repoId),
      absentRepos: [],
    };
  }
  const selectedRepos = ['core'];
  const absentRepos = [];
  for (const entry of Z_STAGING_AUDIT_REPOS) {
    if (entry.repoId === 'core') {
      continue;
    }
    if (existsSync(path.join(workspaceDir, entry.repoName))) {
      selectedRepos.push(entry.repoId);
    } else {
      absentRepos.push(entry.repoId);
    }
  }
  return { selectedRepos, absentRepos };
}

async function checkStagingAuditZRepos() {
  const auditScriptPath = path.join(REPO_ROOT, 'scripts', 'audit-6repo-staging.mjs');
  const auditMod = await import(pathToFileURL(auditScriptPath).href);
  const workspaceDir = auditMod.resolveDefaultWorkspaceDir(REPO_ROOT);
  const { selectedRepos, absentRepos } = resolveZStagingAuditRepos(workspaceDir);

  const args = [
    auditScriptPath,
    '--repos',
    selectedRepos.join(','),
    '--fail-on-drift',
    '--json',
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`staging-audit-z-repos failed to spawn: ${result.error.message}`);
  }

  let report = null;
  if (typeof result.stdout === 'string' && result.stdout.trim().length > 0) {
    try {
      report = parseSafeJson(result.stdout);
    } catch {
      report = null;
    }
  }

  if ((result.status ?? 1) !== 0) {
    if (report !== null && Array.isArray(report.driftedRepos) && report.driftedRepos.length > 0) {
      const issueLines = [];
      for (const repoId of report.driftedRepos) {
        const repoEntry = report.repos?.[repoId];
        for (const worker of repoEntry?.workers ?? []) {
          if (worker.verdict?.kind === 'drifted') {
            for (const issue of worker.verdict.issues ?? []) {
              issueLines.push(`[${repoId}/${worker.workerName}] ${issue.kind}: ${issue.detail}`);
            }
          }
        }
      }
      throw new Error(
        `staging-audit-z-repos exited with code ${String(result.status ?? 1)} ` +
          `(selected=${selectedRepos.join(',')}, drifted=${report.driftedRepos.join(',')}):\n  - ${issueLines.join('\n  - ')}`,
      );
    }
    const tail = [result.stdout, result.stderr]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join('\n')
      .trim()
      .split('\n')
      .slice(-40)
      .join('\n');
    throw new Error(
      `node scripts/audit-6repo-staging.mjs --repos ${selectedRepos.join(',')} --fail-on-drift --json exited with code ${String(result.status ?? 1)}\n${tail}`,
    );
  }

  assert.ok(report !== null && typeof report === 'object', 'audit-6repo-staging --json must return an object');
  assert.deepEqual(
    report.selectedRepos,
    selectedRepos,
    'audit-6repo-staging selectedRepos must match requested Z-repo subset',
  );
  assert.equal(report.summary?.repos?.drifted, 0, 'staging-audit-z-repos must report 0 drifted repos');
  assert.equal(report.summary?.workers?.drifted, 0, 'staging-audit-z-repos must report 0 drifted workers');

  const counts =
    `aligned=${String(report.summary.repos.aligned)}, ` +
    `template-only=${String(report.summary.repos.templateOnly)}, ` +
    `drifted=${String(report.summary.repos.drifted)}`;
  const suffix =
    absentRepos.length > 0
      ? `; absent siblings skipped in CI/isolated mode: ${absentRepos.join(', ')}`
      : '';
  return `repos=${selectedRepos.join(',')} (${counts})${suffix}`;
}

const TMP_PATH_TOKEN_RE = /(?:^|[\s"'=:(\[{]|file:\/\/)(\/tmp(?:\/[^\s"'`,;)\]}]+)?)/g;
const WORKTREE_TMP_SEGMENT_RE = /(?:^|\/)(?:zw\d+-wt|[^/]*-wt|worktrees?)(?:\/|$)/i;

function isAllowedHandshakeTmpToken(jsonPath, rawToken) {
  const normalized = path.posix.normalize(rawToken);
  if (WORKTREE_TMP_SEGMENT_RE.test(normalized)) {
    return false;
  }
  if (jsonPath === 'stagingTopology.artifactPath') {
    return normalized === '/tmp/aiapp-6repo-sync/staging-topology.json';
  }
  if (jsonPath === 'verification.evidenceDir') {
    return (
      normalized === '/tmp/aiapp-core-verify-evidence' ||
      normalized.startsWith('/tmp/aiapp-core-verify-evidence/')
    );
  }
  if (jsonPath === 'verification.coreTestCommand') {
    return (
      normalized === '/tmp/aiapp-core-verify-evidence' ||
      normalized.startsWith('/tmp/aiapp-core-verify-evidence/') ||
      normalized === '/tmp/aiapp-core-verify-run' ||
      normalized.startsWith('/tmp/aiapp-core-verify-run/')
    );
  }
  return false;
}

export function auditHandshakeNoTmpPaths(doc) {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('core-contract-ready.json must be a JSON object');
  }
  const violations = [];
  let scannedStrings = 0;
  let allowedTmpMatches = 0;

  const visit = (value, jsonPath) => {
    if (typeof value === 'string') {
      scannedStrings += 1;
      TMP_PATH_TOKEN_RE.lastIndex = 0;
      let match = TMP_PATH_TOKEN_RE.exec(value);
      while (match !== null) {
        const token = match[1];
        if (isAllowedHandshakeTmpToken(jsonPath, token)) {
          allowedTmpMatches += 1;
        } else {
          violations.push({ jsonPath, token, value });
        }
        match = TMP_PATH_TOKEN_RE.exec(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        visit(value[i], `${jsonPath}[${String(i)}]`);
      }
      return;
    }
    if (typeof value === 'object' && value !== null) {
      for (const key of Object.getOwnPropertyNames(value)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new Error(`core-contract-ready.json contains forbidden key "${key}" at ${jsonPath || 'root'}`);
        }
      }
      for (const [key, child] of Object.entries(value)) {
        visit(child, jsonPath.length > 0 ? `${jsonPath}.${key}` : key);
      }
    }
  };

  visit(doc, '');
  return { violations, scannedStrings, allowedTmpMatches };
}

export function checkHandshakeNoTmpPaths(handshakePath = null) {
  const envPath = process.env.AIAPP_CORE_HANDSHAKE_PATH;
  const targetPath =
    handshakePath ??
    (typeof envPath === 'string' && envPath.trim().length > 0
      ? path.resolve(envPath.trim())
      : path.join(tmpdir(), 'aiapp-6repo-sync', 'core-contract-ready.json'));

  if (!existsSync(targetPath)) {
    return 'core-contract-ready.json absent (CI/isolated mode)';
  }

  let parsed;
  try {
    parsed = parseSafeJson(readFileSync(targetPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const { violations, scannedStrings, allowedTmpMatches } = auditHandshakeNoTmpPaths(parsed);
  if (violations.length > 0) {
    const lines = violations.map((v) => `${v.jsonPath}: ${v.token}`);
    throw new Error(
      `Temporary /tmp/ worktree or non-canonical path found in ${targetPath}:\n  - ${lines.join('\n  - ')}\n` +
        'Refresh core-contract-ready.json from the canonical aiapp-core main checkout rather than a /tmp/ worktree.',
    );
  }

  return (
    `0 disallowed /tmp/ paths across ${String(scannedStrings)} fields in ${targetPath} ` +
    `(${String(allowedTmpMatches)} allowlisted sync/evidence refs)`
  );
}

function checkNodeTestRunnerBoundaries() {
  runSubprocess(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      path.join(REPO_ROOT, 'scripts', 'playwright-discovery.test.mjs'),
    ],
    'node --test scripts/playwright-discovery.test.mjs',
  );
  return 'node:test files are excluded from Playwright and have explicit execution entries';
}

function checkAdditionalNodeTestSuites() {
  const env = { ...process.env };
  const configuredPortBand = [
    env.AIAPP_TEST_PORT_BAND,
    env.AIAPP_TEST_PORT_MIN,
    env.AIAPP_TEST_PORT_MAX,
  ].some((value) => value?.trim());
  if (!configuredPortBand) env.AIAPP_TEST_PORT_BAND = '19900-19909';
  for (const relPath of ADDITIONAL_NODE_TEST_SUITES) {
    const isTypeScript = relPath.endsWith('.ts');
    const args = isTypeScript
      ? ['--import', 'tsx', '--test', '--test-concurrency=1', path.join(REPO_ROOT, relPath)]
      : ['--test', '--test-concurrency=1', path.join(REPO_ROOT, relPath)];
    const command = isTypeScript
      ? `node --import tsx --test --test-concurrency=1 ${relPath}`
      : `node --test --test-concurrency=1 ${relPath}`;
    runSubprocess(
      process.execPath,
      args,
      command,
      env,
    );
  }
  for (const relPath of ADDITIONAL_TEST_HARNESSES) {
    runSubprocess(
      process.execPath,
      ['--import', 'tsx', path.join(REPO_ROOT, relPath)],
      `node --import tsx ${relPath}`,
      env,
    );
  }
  return `${String(ADDITIONAL_NODE_TEST_SUITES.length)} additional node:test suites and ${String(ADDITIONAL_TEST_HARNESSES.length)} assertion harness passed`;
}

function checkCoreAndRegressionSuites() {
  const stdout = runSubprocess(
    PLAYWRIGHT_BIN,
    ['test', '--workers=1', ...CORE_PLAYWRIGHT_SUITES],
    'playwright core/downstream/staging suites',
  );
  const summaryLine = stdout
    .trim()
    .split('\n')
    .reverse()
    .find((line) => /\bpassed\b/.test(line));
  return summaryLine ? summaryLine.trim() : `${String(CORE_PLAYWRIGHT_SUITES.length)} suites passed`;
}

async function main() {
  const { rebuildDist, jsonOutput } = parseArgs(process.argv.slice(2));
  const checks = [
    { id: 'typecheck', run: () => checkTypecheck() },
    { id: 'no-hardcoded-home-paths', run: () => checkNoHardcodedHomePaths() },
    { id: 'dist-exports-parity', run: () => checkDistAndExportsParity(rebuildDist) },
    { id: 'workers-dry-run', run: () => checkWorkersDryRun() },
    { id: 'scoped-id-policy', run: () => checkScopedIdPolicy() },
    { id: 'shared-externals-dedup', run: () => checkSharedExternalsDeduplication() },
    { id: 'staging-topology-contract', run: () => checkStagingTopologyAndContract() },
    { id: 'staging-audit-z-repos', run: () => checkStagingAuditZRepos() },
    { id: 'handshake-no-tmp-paths', run: () => checkHandshakeNoTmpPaths() },
    { id: 'playwright-discovery', run: () => checkNodeTestRunnerBoundaries() },
    { id: 'additional-node-test-suites', run: () => checkAdditionalNodeTestSuites() },
    { id: 'core-regression-suites', run: () => checkCoreAndRegressionSuites() },
  ];

  const results = [];
  let failed = false;

  for (const check of checks) {
    const started = Date.now();
    try {
      const detail = await check.run();
      const durationMs = Date.now() - started;
      results.push({ id: check.id, ok: true, durationMs, detail });
      if (!jsonOutput) {
        process.stdout.write(`[PASS] ${check.id} (${String(durationMs)}ms): ${detail}\n`);
      }
    } catch (err) {
      const durationMs = Date.now() - started;
      const error = err instanceof Error ? err.message : String(err);
      results.push({ id: check.id, ok: false, durationMs, error });
      failed = true;
      if (!jsonOutput) {
        process.stderr.write(`[FAIL] ${check.id} (${String(durationMs)}ms):\n${error}\n`);
      }
      if (check.id === 'dist-exports-parity') {
        break;
      }
    }
  }

  if (jsonOutput) {
    process.stdout.write(
      `${JSON.stringify({ ok: !failed, results }, null, 2)}\n`,
    );
  }

  if (failed) {
    process.exit(1);
  }
}

const isDirectCli =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  main().catch((err) => {
    process.stderr.write(`check-all: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
