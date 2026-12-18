import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  TAURI_BRAND_PROFILE_KIND,
  TAURI_DOWNLOAD_MANIFEST_KIND,
  TAURI_PLATFORM_IDS,
  TauriBrandContractError,
  buildDefaultArtifactFilename,
  buildTauriDownloadManifest,
  formatSha256Sums,
  listTauriBrandProfiles,
  loadTauriBrandProfile,
  mergeTauriBrandConfig,
  parseTauriBrandProfile,
  parseTauriBrandProfileJson,
  parseTauriDownloadManifest,
  parseTauriDownloadManifestJson,
  resolveBrandAppUrl,
} from '../scripts/tauri-brand-contract.mjs';
import {
  DOMON_ICON_FILENAMES,
  generateBrandIconSet,
  verifyBrandIconSet,
} from '../scripts/tauri-brand-icons.mjs';
import { parseSafeJson } from '../scripts/safe-json.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRANDS_DIR = path.join(REPO_ROOT, 'hosts', 'tauri', 'brands');
const BASE_TAURI_CONF_PATH = path.join(REPO_ROOT, 'hosts', 'tauri', 'src-tauri', 'tauri.conf.json');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'build-tauri-brand.mjs');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'tauri-domon-release.yml');

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Prefixed(content) {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

test('brand profile loading: default aiapp-core and domon profiles parse cleanly with expected metadata', () => {
  const ids = listTauriBrandProfiles(BRANDS_DIR);
  assert.ok(ids.includes('aiapp-core'), 'expected aiapp-core profile');
  assert.ok(ids.includes('domon'), 'expected domon profile');

  const coreProfile = loadTauriBrandProfile(BRANDS_DIR, 'aiapp-core');
  assert.equal(coreProfile.kind, TAURI_BRAND_PROFILE_KIND);
  assert.equal(coreProfile.id, 'aiapp-core');
  assert.equal(coreProfile.productName, 'aiapp-core-tauri-desktop');
  assert.equal(coreProfile.identifier, 'com.aiapp.core.desktop');
  assert.equal(coreProfile.frontendMode, 'local-dist');

  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
  assert.equal(domonProfile.kind, TAURI_BRAND_PROFILE_KIND);
  assert.equal(domonProfile.id, 'domon');
  assert.equal(domonProfile.productName, 'Domon');
  assert.equal(domonProfile.displayName, 'Domon Desktop');
  assert.equal(domonProfile.identifier, 'ai.domon.desktop');
  assert.equal(domonProfile.frontendMode, 'remote-url');
  assert.equal(domonProfile.urls.prod, 'https://domon.ai');
  assert.equal(domonProfile.theme.primary, '#0F172A');
  assert.equal(domonProfile.theme.backgroundLight, '#F9F3DE');
  assert.equal(domonProfile.bundle.active, true);
});

test('brand profile validation: rejects illegal profile ids, path traversal, unknown fields, and bad URLs/identifiers', () => {
  for (const badId of ['', '../domon', 'domon/sub', 'Domon', 'domon_1', '__proto__']) {
    assert.throws(
      () => loadTauriBrandProfile(BRANDS_DIR, badId),
      (err) => err instanceof TauriBrandContractError && /invalid brand profile id/i.test(err.message),
      `expected invalid profile id rejection for ${JSON.stringify(badId)}`,
    );
  }
  assert.throws(
    () => loadTauriBrandProfile(BRANDS_DIR, 'nonexistent-brand'),
    (err) => err instanceof TauriBrandContractError && /unknown brand profile/i.test(err.message),
  );

  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
  const rawDomon = JSON.stringify(domonProfile);

  assert.throws(
    () => parseTauriBrandProfile({ ...domonProfile, id: '../domon' }),
    (err) => err instanceof TauriBrandContractError && /invalid brand profile id/i.test(err.message),
  );
  assert.throws(
    () => parseTauriBrandProfile({ ...domonProfile, id: 'Domon' }),
    (err) => err instanceof TauriBrandContractError && /invalid brand profile id/i.test(err.message),
  );

  assert.throws(
    () => parseTauriBrandProfileJson('{"__proto__":{"polluted":true}}'),
    /unsafe JSON|forbidden/i,
  );

  const withExtra = { ...domonProfile, unexpectedField: true };
  assert.throws(
    () => parseTauriBrandProfile(withExtra),
    (err) => err instanceof TauriBrandContractError && /unknown field/i.test(err.message),
  );

  const badIdentifier = { ...domonProfile, identifier: 'domon' };
  assert.throws(
    () => parseTauriBrandProfile(badIdentifier),
    (err) => err instanceof TauriBrandContractError && /identifier/i.test(err.message),
  );

  const badProdUrl = { ...domonProfile, urls: { ...domonProfile.urls, prod: 'http://domon.ai' } };
  assert.throws(
    () => parseTauriBrandProfile(badProdUrl),
    (err) => err instanceof TauriBrandContractError && /https/i.test(err.message),
  );

  const badDevUrl = { ...domonProfile, urls: { ...domonProfile.urls, dev: 'http://evil.example.com:8787' } };
  assert.throws(
    () => parseTauriBrandProfile(badDevUrl),
    (err) => err instanceof TauriBrandContractError && /loopback/i.test(err.message),
  );

  const badProductName = { ...domonProfile, productName: '../evil' };
  assert.throws(
    () => parseTauriBrandProfile(badProductName),
    (err) => err instanceof TauriBrandContractError && /productName/i.test(err.message),
  );

  const badColor = { ...domonProfile, theme: { ...domonProfile.theme, primary: 'navy' } };
  assert.throws(
    () => parseTauriBrandProfile(badColor),
    (err) => err instanceof TauriBrandContractError && /hex color/i.test(err.message),
  );

  assert.deepEqual(parseTauriBrandProfileJson(rawDomon), domonProfile);
});

test('resolveBrandAppUrl and mergeTauriBrandConfig: applies domon defaults, dev/prod env, and validated overrides without mutating base config', () => {
  const baseConfig = parseSafeJson(readFileSync(BASE_TAURI_CONF_PATH, 'utf8'));
  const baseSnapshot = JSON.stringify(baseConfig);
  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');

  assert.equal(resolveBrandAppUrl(domonProfile, { env: 'prod' }), 'https://domon.ai');
  assert.equal(resolveBrandAppUrl(domonProfile, { env: 'dev' }), 'http://127.0.0.1:8787');
  assert.equal(
    resolveBrandAppUrl(domonProfile, { env: 'prod', urlOverride: 'https://staging.domon.ai' }),
    'https://staging.domon.ai',
  );
  assert.equal(
    resolveBrandAppUrl(domonProfile, { env: 'dev', urlOverride: 'http://127.0.0.1:19950' }),
    'http://127.0.0.1:19950',
  );
  assert.throws(
    () => resolveBrandAppUrl(domonProfile, { env: 'prod', urlOverride: 'http://127.0.0.1:19950' }),
    (err) => err instanceof TauriBrandContractError && /https/i.test(err.message),
  );
  assert.throws(
    () => resolveBrandAppUrl(domonProfile, { env: 'prod', urlOverride: 'javascript:alert(1)' }),
    (err) => err instanceof TauriBrandContractError,
  );
  assert.throws(
    () => resolveBrandAppUrl(domonProfile, { env: 'prod', urlOverride: 'https://user:pass@domon.ai' }),
    (err) => err instanceof TauriBrandContractError && /credentials/i.test(err.message),
  );
  assert.throws(
    () => resolveBrandAppUrl(domonProfile, { env: 'staging' }),
    (err) => err instanceof TauriBrandContractError,
  );

  const mergedProd = mergeTauriBrandConfig(baseConfig, domonProfile, {
    env: 'prod',
    version: '1.2.3',
  });
  assert.equal(JSON.stringify(baseConfig), baseSnapshot, 'base config must not be mutated');
  assert.equal(mergedProd.productName, 'Domon');
  assert.equal(mergedProd.identifier, 'ai.domon.desktop');
  assert.equal(mergedProd.version, '1.2.3');
  assert.equal(mergedProd.build.frontendDist, '../dist');
  assert.equal(mergedProd.build.devUrl, 'http://127.0.0.1:8787');
  assert.equal(mergedProd.app.windows[0].title, 'Domon');
  assert.equal(mergedProd.app.windows[0].url, 'https://domon.ai');
  assert.equal(mergedProd.bundle.active, true);
  assert.ok(mergedProd.bundle.icon.includes('../brands/domon/icons/32x32.png'));
  assert.ok(mergedProd.bundle.icon.includes('../brands/domon/icons/icon.icns'));
  assert.ok(mergedProd.bundle.icon.includes('../brands/domon/icons/icon.ico'));
  for (const relIcon of mergedProd.bundle.icon) {
    const resolvedIcon = path.resolve(path.dirname(BASE_TAURI_CONF_PATH), relIcon);
    assert.equal(existsSync(resolvedIcon), true, `merged bundle icon path must exist on disk: ${relIcon}`);
  }

  const mergedOverride = mergeTauriBrandConfig(baseConfig, domonProfile, {
    env: 'dev',
    urlOverride: 'https://beta.domon.ai',
    productNameOverride: 'Domon Beta',
    identifierOverride: 'ai.domon.desktop.beta',
    version: '1.3.0-beta.1',
  });
  assert.equal(mergedOverride.productName, 'Domon Beta');
  assert.equal(mergedOverride.identifier, 'ai.domon.desktop.beta');
  assert.equal(mergedOverride.version, '1.3.0-beta.1');
  assert.equal(mergedOverride.app.windows[0].url, 'https://beta.domon.ai');

  assert.throws(
    () => mergeTauriBrandConfig(baseConfig, domonProfile, { version: 'not-semver' }),
    (err) => err instanceof TauriBrandContractError,
  );
  assert.throws(
    () => mergeTauriBrandConfig(baseConfig, domonProfile, { identifierOverride: 'BAD ID' }),
    (err) => err instanceof TauriBrandContractError,
  );

  const coreProfile = loadTauriBrandProfile(BRANDS_DIR, 'aiapp-core');
  const mergedCore = mergeTauriBrandConfig(baseConfig, coreProfile, { env: 'prod' });
  assert.equal(mergedCore.productName, 'aiapp-core-tauri-desktop');
  assert.equal(mergedCore.identifier, 'com.aiapp.core.desktop');
  assert.equal(mergedCore.app.windows[0].url, undefined);
  assert.equal(mergedCore.bundle.active, false);
});

test('download manifest contract: builds, validates, serializes SHA256SUMS, and rejects tampered/invalid entries', () => {
  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
  const version = '0.2.0';
  const releaseTag = 'domon-v0.2.0';
  const baseUrl = `https://github.com/aiapp-run/aiapp-core/releases/download/${releaseTag}`;

  const artifacts = TAURI_PLATFORM_IDS.map((platform, idx) => {
    const filename = buildDefaultArtifactFilename(domonProfile, version, platform);
    const payload = Buffer.from(`fixture-${platform}-${idx}`);
    return {
      platform,
      filename,
      sha256: sha256Prefixed(payload),
      size: payload.byteLength,
    };
  });

  const manifest = buildTauriDownloadManifest({
    profile: domonProfile,
    version,
    releaseTag,
    releasedAt: '2026-12-08T12:00:00.000Z',
    downloadBaseUrl: baseUrl,
    artifacts,
  });

  assert.equal(manifest.kind, TAURI_DOWNLOAD_MANIFEST_KIND);
  assert.equal(manifest.brandId, 'domon');
  assert.equal(manifest.productName, 'Domon');
  assert.equal(manifest.identifier, 'ai.domon.desktop');
  assert.equal(manifest.version, version);
  assert.equal(manifest.releaseTag, releaseTag);
  assert.equal(manifest.appUrl, 'https://domon.ai');
  assert.equal(Object.keys(manifest.platforms).length, TAURI_PLATFORM_IDS.length);
  assert.equal(manifest.platforms['darwin-aarch64'].filename, 'Domon_0.2.0_aarch64.dmg');
  assert.equal(manifest.platforms['darwin-x86_64'].filename, 'Domon_0.2.0_x64.dmg');
  assert.equal(manifest.platforms['windows-x86_64'].filename, 'Domon_0.2.0_x64-setup.exe');
  assert.equal(manifest.platforms['windows-aarch64'].filename, 'Domon_0.2.0_arm64-setup.exe');
  assert.equal(manifest.platforms['linux-x86_64-appimage'].filename, 'Domon_0.2.0_amd64.AppImage');
  assert.equal(manifest.platforms['linux-x86_64-deb'].filename, 'Domon_0.2.0_amd64.deb');

  const roundTripped = parseTauriDownloadManifestJson(JSON.stringify(manifest));
  assert.deepEqual(roundTripped, manifest);

  const sumsText = formatSha256Sums(manifest);
  const sumLines = sumsText.trim().split('\n');
  assert.equal(sumLines.length, TAURI_PLATFORM_IDS.length);
  for (const line of sumLines) {
    assert.match(line, /^[0-9a-f]{64}  Domon_0\.2\.0_/);
  }

  assert.throws(
    () => parseTauriDownloadManifest({ ...manifest, extra: 1 }),
    (err) => err instanceof TauriBrandContractError && /unknown field/i.test(err.message),
  );
  assert.throws(
    () =>
      parseTauriDownloadManifest({
        ...manifest,
        platforms: {
          ...manifest.platforms,
          'darwin-aarch64': {
            ...manifest.platforms['darwin-aarch64'],
            sha256: 'sha256:not-a-valid-hex',
          },
        },
      }),
    (err) => err instanceof TauriBrandContractError && /sha256/i.test(err.message),
  );
  assert.throws(
    () =>
      parseTauriDownloadManifest({
        ...manifest,
        platforms: {
          ...manifest.platforms,
          'darwin-aarch64': {
            ...manifest.platforms['darwin-aarch64'],
            size: 0,
          },
        },
      }),
    (err) => err instanceof TauriBrandContractError && /size/i.test(err.message),
  );
  assert.throws(
    () =>
      parseTauriDownloadManifest({
        ...manifest,
        platforms: {
          'unknown-platform': manifest.platforms['darwin-aarch64'],
        },
      }),
    (err) => err instanceof TauriBrandContractError && /platform/i.test(err.message),
  );
  assert.throws(
    () =>
      parseTauriDownloadManifest({
        ...manifest,
        platforms: {
          ...manifest.platforms,
          'darwin-aarch64': {
            ...manifest.platforms['darwin-aarch64'],
            url: 'http://insecure.example.com/Domon.dmg',
          },
        },
      }),
    (err) => err instanceof TauriBrandContractError && /https/i.test(err.message),
  );
  assert.throws(
    () =>
      parseTauriDownloadManifest({
        ...manifest,
        platforms: {
          ...manifest.platforms,
          'darwin-aarch64': manifest.platforms['darwin-x86_64'],
        },
      }),
    (err) => err instanceof TauriBrandContractError && /disagrees with entry\.platform/i.test(err.message),
  );
});

test('path containment and symlink security: blocks icons.dir escapes, iconPathPrefix escapes, dot/dotdot icons.files, and symlinks', (t) => {
  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
  const baseConfig = parseSafeJson(readFileSync(BASE_TAURI_CONF_PATH, 'utf8'));

  // Defect 1a: icons.dir escaping hosts/tauri/
  for (const escapedDir of ['../../../../ESCAPED_WRITE_TARGET', '../../../outside', '../../..', '/etc/icons', 'a\\b']) {
    assert.throws(
      () => parseTauriBrandProfile({ ...domonProfile, icons: { ...domonProfile.icons, dir: escapedDir } }),
      (err) => err instanceof TauriBrandContractError,
      `expected icons.dir rejection for ${JSON.stringify(escapedDir)}`,
    );
  }

  // Defect 1b: options.iconPathPrefix escaping hosts/tauri/
  for (const badPrefix of ['../../../outside', '../../outside', '/abs/icons', 'a\\b', 'icons\nbad', '']) {
    assert.throws(
      () => mergeTauriBrandConfig(baseConfig, domonProfile, { iconPathPrefix: badPrefix }),
      (err) => err instanceof TauriBrandContractError,
      `expected iconPathPrefix rejection for ${JSON.stringify(badPrefix)}`,
    );
  }
  const mergedSafePrefix = mergeTauriBrandConfig(baseConfig, domonProfile, {
    iconPathPrefix: '../brands/domon/icons',
  });
  assert.ok(mergedSafePrefix.bundle.icon.includes('../brands/domon/icons/32x32.png'));

  // Defect 1c: CLI icons refuses to write outside tauri root when profile has escaping icons.dir
  const escapeRoot = makeTempDir(t, 'tauri-icons-escape-');
  const fakeBrandsDir = path.join(escapeRoot, 'repo', 'hosts', 'tauri', 'brands');
  mkdirSync(path.join(fakeBrandsDir, 'evil'), { recursive: true });
  const escapedTargetDir = path.join(escapeRoot, 'ESCAPED_WRITE_TARGET');
  writeFileSync(
    path.join(fakeBrandsDir, 'evil', 'profile.json'),
    JSON.stringify({
      ...domonProfile,
      id: 'evil',
      icons: { ...domonProfile.icons, dir: '../../../../ESCAPED_WRITE_TARGET' },
    }),
  );
  const iconEscapeRes = spawnSync(
    process.execPath,
    [CLI_PATH, 'icons', '--brands-dir', fakeBrandsDir, '--profile', 'evil'],
    { encoding: 'utf8' },
  );
  assert.notEqual(iconEscapeRes.status, 0, 'CLI icons must refuse escaping icons.dir');
  assert.equal(existsSync(escapedTargetDir), false, 'CLI icons must not create directory outside tauri root');

  // Defect 2: icons.files rejects ".", "..", "..foo", and path separators
  for (const badFiles of [['..'], ['.'], ['..icon.png'], ['a/../b.png'], ['sub/icon.png']]) {
    assert.throws(
      () => parseTauriBrandProfile({ ...domonProfile, icons: { ...domonProfile.icons, files: badFiles } }),
      (err) => err instanceof TauriBrandContractError,
      `expected icons.files rejection for ${JSON.stringify(badFiles)}`,
    );
  }

  // Defect 3a: loadTauriBrandProfile refuses symlinked profile.json and symlinked brand directory
  const symRoot = makeTempDir(t, 'tauri-symlink-brand-');
  const symBrandsDir = path.join(symRoot, 'brands');
  mkdirSync(path.join(symBrandsDir, 'symfile'), { recursive: true });
  const externalProfilePath = path.join(symRoot, 'external-profile.json');
  writeFileSync(externalProfilePath, JSON.stringify({ ...domonProfile, id: 'symfile' }));
  symlinkSync(externalProfilePath, path.join(symBrandsDir, 'symfile', 'profile.json'));
  assert.throws(
    () => loadTauriBrandProfile(symBrandsDir, 'symfile'),
    (err) => err instanceof TauriBrandContractError && /symlink/i.test(err.message),
  );

  const externalBrandDir = path.join(symRoot, 'external-brand-dir');
  mkdirSync(externalBrandDir, { recursive: true });
  writeFileSync(path.join(externalBrandDir, 'profile.json'), JSON.stringify({ ...domonProfile, id: 'symdir' }));
  symlinkSync(externalBrandDir, path.join(symBrandsDir, 'symdir'));
  assert.throws(
    () => loadTauriBrandProfile(symBrandsDir, 'symdir'),
    (err) => err instanceof TauriBrandContractError && /symlink/i.test(err.message),
  );
  assert.equal(listTauriBrandProfiles(symBrandsDir).includes('symfile'), false);
  assert.equal(listTauriBrandProfiles(symBrandsDir).includes('symdir'), false);

  // Defect 3b: scanArtifactsDirectory refuses symlinked artifact files even alongside valid files
  const artRoot = makeTempDir(t, 'tauri-art-');
  const outsideSecret = path.join(artRoot, 'outside-secret.bin');
  writeFileSync(outsideSecret, 'secret-bytes');
  const symArtifactsDir = path.join(artRoot, 'artifacts');
  mkdirSync(symArtifactsDir, { recursive: true });
  writeFileSync(path.join(symArtifactsDir, 'Domon_0.3.0_x64.dmg'), 'real-dmg-bytes');
  symlinkSync(outsideSecret, path.join(symArtifactsDir, 'Domon_0.3.0_aarch64.dmg'));
  const symManifestRes = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      'manifest',
      '--profile',
      'domon',
      '--version',
      '0.3.0',
      '--tag',
      'domon-v0.3.0',
      '--download-base-url',
      'https://github.com/aiapp-run/aiapp-core/releases/download/domon-v0.3.0',
      '--artifacts-dir',
      symArtifactsDir,
      '--out',
      path.join(artRoot, 'domon-downloads.json'),
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(symManifestRes.status, 0, 'manifest CLI must refuse symlinked artifact');
  assert.match(symManifestRes.stderr, /refusing symlinked artifact/i);
});

test('domon icon assets: exist on disk, match deterministic generator byte-for-byte, and carry valid PNG/ICO/ICNS/SVG headers', (t) => {
  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
  const iconsDir = path.join(BRANDS_DIR, 'domon', 'icons');
  const verification = verifyBrandIconSet(domonProfile, iconsDir);
  assert.equal(verification.ok, true, `icon verification failed: ${JSON.stringify(verification.mismatches)}`);

  const tmpIconsDir = makeTempDir(t, 'domon-icons-');
  const generated = generateBrandIconSet(domonProfile, tmpIconsDir);
  assert.deepEqual(generated.files.slice().sort(), DOMON_ICON_FILENAMES.slice().sort());

  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const pngName of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png']) {
    const buf = readFileSync(path.join(iconsDir, pngName));
    assert.ok(buf.subarray(0, 8).equals(pngMagic), `${pngName} must start with PNG magic`);
    assert.ok(buf.equals(readFileSync(path.join(tmpIconsDir, pngName))), `${pngName} must be deterministic`);
  }

  const icoBuf = readFileSync(path.join(iconsDir, 'icon.ico'));
  assert.equal(icoBuf.readUInt16LE(0), 0, 'ICO reserved word');
  assert.equal(icoBuf.readUInt16LE(2), 1, 'ICO type=1');
  assert.ok(icoBuf.readUInt16LE(4) >= 3, 'ICO must include at least 3 icon sizes');

  const icnsBuf = readFileSync(path.join(iconsDir, 'icon.icns'));
  assert.equal(icnsBuf.subarray(0, 4).toString('ascii'), 'icns');
  assert.equal(icnsBuf.readUInt32BE(4), icnsBuf.byteLength);

  const svgText = readFileSync(path.join(iconsDir, 'icon.svg'), 'utf8');
  assert.ok(svgText.includes('#0F172A'), 'SVG must include Domon navy primary color');
  assert.ok(svgText.includes('#F9F3DE'), 'SVG must include Domon goose-yellow light color');
});

test('CLI scripts/build-tauri-brand.mjs: generates merged config, scans artifacts dir to build manifest + SHA256SUMS, and rejects bad profiles', (t) => {
  const workDir = makeTempDir(t, 'tauri-brand-cli-');
  const outConfig = path.join(workDir, 'tauri.domon.conf.json');

  const cfgRes = spawnSync(
    process.execPath,
    [CLI_PATH, 'config', '--profile', 'domon', '--version', '0.3.0', '--env', 'prod', '--out', outConfig],
    { encoding: 'utf8' },
  );
  assert.equal(cfgRes.status, 0, `config CLI failed: ${cfgRes.stderr}`);
  const mergedCfg = parseSafeJson(readFileSync(outConfig, 'utf8'));
  assert.equal(mergedCfg.productName, 'Domon');
  assert.equal(mergedCfg.identifier, 'ai.domon.desktop');
  assert.equal(mergedCfg.version, '0.3.0');
  assert.equal(mergedCfg.app.windows[0].url, 'https://domon.ai');

  const artifactsDir = path.join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const domonProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
  for (const platform of TAURI_PLATFORM_IDS) {
    const filename = buildDefaultArtifactFilename(domonProfile, '0.3.0', platform);
    writeFileSync(path.join(artifactsDir, filename), `binary-payload-for-${platform}\n`);
  }

  const outManifest = path.join(workDir, 'domon-downloads.json');
  const outChecksums = path.join(workDir, 'SHA256SUMS.txt');
  const manifestRes = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      'manifest',
      '--profile',
      'domon',
      '--version',
      '0.3.0',
      '--tag',
      'domon-v0.3.0',
      '--download-base-url',
      'https://github.com/aiapp-run/aiapp-core/releases/download/domon-v0.3.0',
      '--artifacts-dir',
      artifactsDir,
      '--released-at',
      '2026-12-08T15:00:00.000Z',
      '--out',
      outManifest,
      '--checksums-out',
      outChecksums,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(manifestRes.status, 0, `manifest CLI failed: ${manifestRes.stderr}`);
  const parsedManifest = parseTauriDownloadManifestJson(readFileSync(outManifest, 'utf8'));
  assert.equal(Object.keys(parsedManifest.platforms).length, TAURI_PLATFORM_IDS.length);
  assert.equal(existsSync(outChecksums), true);
  assert.equal(readFileSync(outChecksums, 'utf8').trim().split('\n').length, TAURI_PLATFORM_IDS.length);

  const badRes = spawnSync(
    process.execPath,
    [CLI_PATH, 'config', '--profile', '../evil'],
    { encoding: 'utf8' },
  );
  assert.notEqual(badRes.status, 0, 'CLI must fail closed on illegal profile id');
});

test('GitHub Actions workflow .github/workflows/tauri-domon-release.yml covers triggers, multi-platform matrix, checksums, and manifest upload', () => {
  assert.equal(existsSync(WORKFLOW_PATH), true, 'workflow file must exist');
  const yaml = readFileSync(WORKFLOW_PATH, 'utf8');
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /tags:/);
  assert.match(yaml, /macos-latest/);
  assert.match(yaml, /macos-15-intel/);
  assert.match(yaml, /ubuntu-22\.04/);
  assert.match(yaml, /windows-latest/);
  assert.match(yaml, /aarch64-apple-darwin/);
  assert.match(yaml, /x86_64-apple-darwin/);
  assert.match(yaml, /x86_64-pc-windows-msvc/);
  assert.match(yaml, /aarch64-pc-windows-msvc/);
  assert.match(yaml, /scripts\/build-tauri-brand\.mjs/);
  assert.match(yaml, /SHA256SUMS\.txt/);
  assert.match(yaml, /domon-downloads\.json/);
  assert.match(yaml, /actions\/upload-artifact@v4/);
});
