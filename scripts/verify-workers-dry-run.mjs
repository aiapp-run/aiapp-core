#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { parseSafeJson, readBoundedResponseText } from './safe-json.mjs';

const MAX_HEALTH_BODY_BYTES = 1024 * 1024;

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const WRANGLER_CONFIG_PATH = path.join(REPO_ROOT, 'config', 'wrangler-staging.jsonc');

function stripJsoncComments(source) {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function loadStagingWranglerConfig() {
  let cfgStat;
  try {
    cfgStat = lstatSync(WRANGLER_CONFIG_PATH);
  } catch {
    throw new Error(`Missing Workers staging config: ${WRANGLER_CONFIG_PATH}`);
  }
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) {
    throw new Error(`Workers staging config must be a regular non-symlink file: ${WRANGLER_CONFIG_PATH}`);
  }
  const raw = readFileSync(WRANGLER_CONFIG_PATH, 'utf8');
  const parsed = parseSafeJson(stripJsoncComments(raw));
  if (typeof parsed.compatibility_date !== 'string' || parsed.compatibility_date.length === 0) {
    throw new Error('config/wrangler-staging.jsonc must define compatibility_date');
  }
  const flags = Array.isArray(parsed.compatibility_flags) ? parsed.compatibility_flags : [];
  return {
    name: typeof parsed.name === 'string' ? parsed.name : 'aiapp-core-staging',
    compatibilityDate: parsed.compatibility_date,
    compatibilityFlags: flags,
  };
}

function findLocalWranglerBin() {
  const localBin = path.join(
    REPO_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler',
  );
  return existsSync(localBin) ? localBin : null;
}

function buildDefaultWorkerEntrySource() {
  const contractsPath = JSON.stringify(path.join(DIST_DIR, 'contracts', 'index.js'));
  const manifestPath = JSON.stringify(path.join(DIST_DIR, 'contracts', 'plugin-manifest.js'));
  const layersPath = JSON.stringify(path.join(DIST_DIR, 'contracts', 'plugin-layers.js'));
  const identityPath = JSON.stringify(path.join(DIST_DIR, 'runtime', 'identity.js'));
  const publicPagesPath = JSON.stringify(path.join(DIST_DIR, 'runtime', 'public-pages.js'));
  const publicResponsePath = JSON.stringify(path.join(DIST_DIR, 'runtime', 'public-response.js'));

  return [
    `import { digestOf } from ${contractsPath};`,
    `import { isManifestPackageId } from ${manifestPath};`,
    `import { parsePluginPackageId } from ${layersPath};`,
    `import { mintSyntheticSessionToken, verifySyntheticSessionToken } from ${identityPath};`,
    `import { isValidPublicPagePath } from ${publicPagesPath};`,
    `import { buildPublicHtmlHeaders } from ${publicResponsePath};`,
    '',
    'export default {',
    '  async fetch(request) {',
    '    const url = new URL(request.url);',
    '    if (url.pathname === "/_aiapp/worker-health") {',
    '      const sampleId = parsePluginPackageId("@aiapp/core-worker", "worker-health");',
    '      const token = mintSyntheticSessionToken(',
    '        { id: "worker-probe", email: "probe@aiapp.local", scopes: ["probe"] },',
    '        "dry-run-secret",',
    '      );',
    '      const verified = verifySyntheticSessionToken(token, "dry-run-secret");',
    '      const headers = buildPublicHtmlHeaders("<https://staging.aiapp.run/>; rel=\\"canonical\\"", "total;dur=1");',
    '      return new Response(',
    '        JSON.stringify({',
    '          ok: isManifestPackageId(sampleId) && verified?.id === "worker-probe" && isValidPublicPagePath("/guide"),',
    '          digest: digestOf(headers?.link ?? ""),',
    '          headers,',
    '        }),',
    '        { status: 200, headers: { "content-type": "application/json" } },',
    '      );',
    '    }',
    '    return new Response("not found", { status: 404 });',
    '  },',
    '};',
    '',
  ].join('\n');
}

export async function verifyWorkersDryRun(options = {}) {
  let distStat;
  try {
    distStat = lstatSync(DIST_DIR);
  } catch {
    throw new Error('dist/ directory is missing. Run "pnpm run build" before verify-workers-dry-run.');
  }
  if (distStat.isSymbolicLink() || !distStat.isDirectory()) {
    throw new Error('dist/ must be a non-symlink directory.');
  }

  const config = loadStagingWranglerConfig();
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'aiapp-core-workers-dry-run-'));
  const entryFile = path.join(tmpRoot, 'worker-entry.mjs');
  const outDir = path.join(tmpRoot, 'out');
  mkdirSync(outDir, { recursive: true });

  let mf = null;
  try {
    const entrySource =
      typeof options.entrySource === 'string' ? options.entrySource : buildDefaultWorkerEntrySource();
    writeFileSync(entryFile, entrySource, 'utf8');

    const wranglerBin = options.forceEsbuild ? null : findLocalWranglerBin();
    let mode = 'esbuild-workerd-bundle';
    let bundlePath = path.join(outDir, 'worker.js');

    if (wranglerBin) {
      mode = 'wrangler-dry-run';
      const tmpConfigPath = path.join(tmpRoot, 'wrangler.json');
      writeFileSync(
        tmpConfigPath,
        JSON.stringify(
          {
            name: config.name,
            main: entryFile,
            compatibility_date: config.compatibilityDate,
            compatibility_flags: config.compatibilityFlags,
          },
          null,
          2,
        ),
        'utf8',
      );
      const env = { ...process.env };
      delete env.CLOUDFLARE_API_TOKEN;
      delete env.CLOUDFLARE_ACCOUNT_ID;
      const result = spawnSync(
        wranglerBin,
        ['deploy', '--dry-run', '--outdir', outDir, '--config', tmpConfigPath],
        {
          cwd: tmpRoot,
          encoding: 'utf8',
          env,
          maxBuffer: 20 * 1024 * 1024,
        },
      );
      if (result.error) {
        throw new Error(`wrangler deploy --dry-run failed to spawn: ${result.error.message}`);
      }
      if ((result.status ?? 1) !== 0) {
        const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        throw new Error(`wrangler deploy --dry-run exited with code ${String(result.status ?? 1)}\n${detail}`);
      }
      const mjsBundle = path.join(outDir, 'worker-entry.mjs');
      const jsBundle = path.join(outDir, 'worker-entry.js');
      bundlePath = existsSync(mjsBundle) ? mjsBundle : jsBundle;
    } else {
      await esbuild.build({
        entryPoints: [entryFile],
        outfile: bundlePath,
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        conditions: ['workerd', 'worker', 'browser', 'module', 'import'],
        mainFields: ['module', 'main'],
        external: ['node:*'],
        target: 'es2022',
        logLevel: 'silent',
      });
    }

    if (!existsSync(bundlePath)) {
      throw new Error(`Workers dry-run produced no output bundle at ${bundlePath}`);
    }

    const bundleStat = lstatSync(bundlePath);
    if (bundleStat.isSymbolicLink() || !bundleStat.isFile() || bundleStat.size === 0) {
      throw new Error('Workers dry-run produced an empty or non-regular bundle');
    }

    const localCompatDate = config.compatibilityDate > '2026-07-12' ? '2026-07-12' : config.compatibilityDate;
    mf = new Miniflare({
      modules: true,
      modulesRoot: outDir,
      scriptPath: bundlePath,
      compatibilityDate: localCompatDate,
      compatibilityFlags: config.compatibilityFlags,
    });

    const response = await mf.dispatchFetch('http://127.0.0.1/_aiapp/worker-health');
    const bodyText = await readBoundedResponseText(response, MAX_HEALTH_BODY_BYTES);
    if (response.status !== 200) {
      throw new Error(`Bundled Worker health check returned HTTP ${String(response.status)}: ${bodyText}`);
    }
    const payload = parseSafeJson(bodyText);
    if (payload.ok !== true || typeof payload.digest !== 'string' || payload.digest.length === 0) {
      throw new Error(`Unexpected Worker health payload: ${bodyText}`);
    }

    return {
      ok: true,
      mode,
      compatibilityDate: config.compatibilityDate,
      workerdCompatibilityDate: localCompatDate,
      compatibilityFlags: config.compatibilityFlags,
      bundleBytes: bundleStat.size,
      healthStatus: response.status,
      tmpDir: tmpRoot,
    };
  } finally {
    if (mf) {
      await mf.dispose();
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const jsonOutput = process.argv.includes('--json');
  const result = await verifyWorkersDryRun();
  const report = { ...result, tmpCleaned: !existsSync(result.tmpDir) };
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[PASS] workers-dry-run (${report.mode}, ${String(report.bundleBytes)} bytes, HTTP ${String(report.healthStatus)}, tmpCleaned=${String(report.tmpCleaned)})\n`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  main().catch((err) => {
    process.stderr.write(`verify-workers-dry-run: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
