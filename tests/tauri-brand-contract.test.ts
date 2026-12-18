import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import {
  TAURI_BRAND_PROFILE_KIND,
  TAURI_DOWNLOAD_MANIFEST_KIND,
  TAURI_PLATFORM_IDS,
  TauriBrandContractError,
  buildDefaultArtifactFilename,
  buildTauriDownloadManifest,
  loadTauriBrandProfile,
  mergeTauriBrandConfig,
  parseTauriDownloadManifest,
  resolveBrandAppUrl,
  type TauriBrandProfile,
  type TauriDownloadManifest,
} from '../hosts/tauri/contracts/brand-profile.js';
import { parseSafeJson } from '../hosts/tauri/contracts/safe-json.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BRANDS_DIR = join(REPO_ROOT, 'hosts', 'tauri', 'brands');
const BASE_TAURI_CONF_PATH = join(REPO_ROOT, 'hosts', 'tauri', 'src-tauri', 'tauri.conf.json');

test.describe('hosts/tauri/contracts/brand-profile TypeScript contract', () => {
  test('loads domon profile, merges Tauri v2 config, and validates download manifest contract', () => {
    const profile: TauriBrandProfile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
    expect(profile.kind).toBe(TAURI_BRAND_PROFILE_KIND);
    expect(profile.id).toBe('domon');
    expect(profile.productName).toBe('Domon');
    expect(profile.identifier).toBe('ai.domon.desktop');
    expect(resolveBrandAppUrl(profile, { env: 'prod' })).toBe('https://domon.ai');

    const baseConfig = parseSafeJson(readFileSync(BASE_TAURI_CONF_PATH, 'utf8'));
    const merged = mergeTauriBrandConfig(baseConfig, profile, {
      version: '0.4.0',
      env: 'prod',
    });
    expect(merged.productName).toBe('Domon');
    expect(merged.identifier).toBe('ai.domon.desktop');
    expect(merged.app.windows[0]?.url).toBe('https://domon.ai');

    const manifest: TauriDownloadManifest = buildTauriDownloadManifest({
      profile,
      version: '0.4.0',
      releaseTag: 'domon-v0.4.0',
      releasedAt: '2026-12-08T16:00:00.000Z',
      downloadBaseUrl: 'https://github.com/aiapp-run/aiapp-core/releases/download/domon-v0.4.0',
      artifacts: TAURI_PLATFORM_IDS.map((platform, idx) => ({
        platform,
        filename: buildDefaultArtifactFilename(profile, '0.4.0', platform),
        sha256: `sha256:${String(idx + 1).repeat(64).slice(0, 64)}`,
        size: 1024 * (idx + 1),
      })),
    });

    expect(manifest.kind).toBe(TAURI_DOWNLOAD_MANIFEST_KIND);
    expect(parseTauriDownloadManifest(manifest)).toEqual(manifest);
  });

  test('fails closed on invalid profile ids and bad overrides', () => {
    expect(() => loadTauriBrandProfile(BRANDS_DIR, '../domon')).toThrow(TauriBrandContractError);
    const profile = loadTauriBrandProfile(BRANDS_DIR, 'domon');
    expect(() => resolveBrandAppUrl(profile, { urlOverride: 'http://domon.ai' })).toThrow(TauriBrandContractError);
    expect(resolveBrandAppUrl(profile, { env: 'dev', urlOverride: 'http://127.0.0.1:19951' })).toBe(
      'http://127.0.0.1:19951',
    );
    const baseConfig = parseSafeJson(readFileSync(BASE_TAURI_CONF_PATH, 'utf8'));
    const merged = mergeTauriBrandConfig(baseConfig, profile, { version: '0.4.0' });
    for (const relIcon of merged.bundle.icon) {
      expect(existsSync(join(REPO_ROOT, 'hosts', 'tauri', 'src-tauri', relIcon))).toBe(true);
    }
  });
});
