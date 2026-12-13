import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(join(THIS_FILE, '..', '..'));

const WAVE_FILENAME_RE = /(^|[\/\-_])(p\d{2}|wave[-_ ]?\d+|z\d{2}|n\d{2,3})([\-_.]|$)/i;
const ALLOWED_WAVE_FILES = new Set([
  "tests/assembly-boundaries/p14-assembly-boundaries.test.ts",
  "tests/assembly-boundaries/p15-seat1-boundaries.test.ts",
  "tests/assembly-boundaries/p20-seat1-compat-matrix.test.ts",
  "tests/assembly-boundaries/p20-seat1-html-integrity.test.ts",
  "tests/assembly-boundaries/p20-seat1-runtime-hygiene.test.ts",
  "tests/assembly-boundaries/p23-seat1-dep-cycles.test.ts",
  "tests/assembly-boundaries/p23-seat1-release-audit.test.ts",
  "tests/assembly-boundaries/p23-seat1-version-ranges.test.ts",
  "tests/assembly-boundaries/p24-seat1-fault-injection.test.ts",
  "tests/assembly-boundaries/p24-seat1-release-hash-chain.test.ts",
  "tests/assembly-boundaries/p25-seat1-manifest-signing.test.ts",
  "tests/assembly-boundaries/p28-seat1-key-rotation-grace.test.ts",
  "tests/assembly-boundaries/p30-seat1-prerelease-version-ranges.test.ts",
  "tests/contracts-build-wave2.node.test.ts",
  "tests/cross-plugin-permission-p24.test.ts",
  "tests/fixtures/p22-hang-plugin/client.ts",
  "tests/fixtures/p22-hang-plugin/host-hang.ts",
  "tests/fixtures/p22-hang-plugin/plugin.json",
  "tests/fixtures/p22-hang-plugin/shell.html",
  "tests/fixtures/p22-hang.app.json",
  "tests/fixtures/p26-quota-plugin/client.ts",
  "tests/fixtures/p26-quota-plugin/host-quota.ts",
  "tests/fixtures/p26-quota-plugin/plugin.json",
  "tests/fixtures/p26-quota-plugin/shell.html",
  "tests/fixtures/p26-quota.app.json",
  "tests/fixtures/p29-response-plugin/client.ts",
  "tests/fixtures/p29-response-plugin/host-response.ts",
  "tests/fixtures/p29-response-plugin/plugin.json",
  "tests/fixtures/p29-response-plugin/shell.html",
  "tests/helpers/p38-in-memory-secrets-adapter.ts",
  "tests/hosted-static-surface-z20.e2e.test.ts",
  "tests/p30-seat1-dual-kernel-rolling-rollback.test.ts",
  "tests/p33-appdata-contract.test.ts",
  "tests/p33-appdata-secrets-http.test.ts",
  "tests/p33-secrets-contract.test.ts",
  "tests/p34-custom-hostnames-contract.test.ts",
  "tests/p34-custom-hostnames-http.test.ts",
  "tests/p35-appdata-host-adapter.test.ts",
  "tests/p35-custom-hostname-dispatch.test.ts",
  "tests/p35-ssrf-segment-parity.test.ts",
  "tests/p38-host-conformance-appdata.test.ts",
  "tests/p38-host-conformance-custom-hostnames.test.ts",
  "tests/p38-host-conformance-kit.test.ts",
  "tests/p38-host-conformance-release-manifest.test.ts",
  "tests/p38-host-conformance-secrets.test.ts",
  "tests/p39-release-provenance.test.ts",
  "tests/p40-dev-profile-diagnostics.test.ts",
  "tests/p41-isolate-and-thin-shell.test.ts",
  "tests/p42-app-oauth-conformance.test.ts",
  "tests/p43-negative-controls-and-fuzz.test.ts",
  "tests/p44-thin-shell-boundary.test.ts",
  "tests/p45-conformance-completeness.test.ts",
  "tests/p46-isolate-and-devprofile-matrix.test.ts",
  "tests/p47-build-and-isolate-limits.test.ts",
  "tests/p48-runtime-and-publish-hardening.test.ts",
  "tests/p49-audit-hardening.test.ts",
  "tests/p50-revoke-pin-boundary.test.ts",
  "tests/p52-seat2-isolate-redaction.test.ts",
  "tests/p52-seat2-outbound-fetch-redirect.test.ts",
  "tests/p52-seat3-build-xss-symlink-adversarial.test.ts",
  "tests/p52-seat3-contracts-and-updater-adversarial.test.ts",
  "tests/p52-seat3-decimal-and-origin-adversarial.test.ts",
  "tests/p52-seat3-exec-and-response-adversarial.test.ts",
  "tests/p52-seat3-isolate-identity-repro-adversarial.test.ts",
  "tests/p52-seat3-module-graph-and-server-adversarial.test.ts",
  "tests/p52-seat3-origin-port-adversarial.test.ts",
  "tests/p52-seat3-url-path-adversarial.test.ts",
  "tests/p53-seat-l2-body-cap-adversarial.test.ts",
  "tests/p53-seat-l2-errors-and-bounds-adversarial.test.ts",
  "tests/p53-seat-l2-headers-cas-adversarial.test.ts",
  "tests/p53-seat-l2-realpath-adversarial.test.ts",
  "tests/p53-seat-l3-uri-and-proto-keys-adversarial.test.ts",
  "tests/p53-seat-l5-canonical-json-protokeys-adversarial.test.ts",
  "tests/p53-seat-l5-decoder-and-int-adversarial.test.ts",
  "tests/p53-seat-l5-dsh-dual-namespace-adversarial.test.ts",
  "tests/p53-seat-l5-fetch-timeout-adversarial.test.ts",
  "tests/p53-seat-l5-isolate-consent-timing-adversarial.test.ts",
  "tests/p53-seat2-catalog-revocation.test.ts",
  "tests/p54-seat2-workerd-isolate-and-oauth-fuzz.test.ts",
  "tests/p55-seat4-free-key-and-gating-audit.test.ts",
  "tests/p55-seat4c-uncovered-trust-boundaries-adversarial.test.ts",
  "tests/permission-policy-p25.test.ts",
  "tests/pick-port-unique-allocation-p19.test.ts",
  "tests/plugin-layers/manifest-capability-p22.test.ts",
  "tests/plugin-lifecycle-convergence-p18.test.ts",
  "tests/publish-dir-fail-closed-p19.test.ts",
  "tests/release-admin-concurrency-p27.test.ts",
  "tests/release-manifest-sources-p31/p31-seat1-manifest-sources.test.ts",
  "tests/release-promote-pin-cas-p28.test.ts",
  "tests/revocation-reentry-idempotency-p26.test.ts",
  "tests/revoke-pin-race-p29.test.ts",
  "tests/rollout-loader-pin-rollback-digest-p17.test.ts",
  "tests/runtime-circuit-breaker-p28.test.ts",
  "tests/runtime-circuit-probe-p29.test.ts",
  "tests/runtime-claim-integrity-p27.test.ts",
  "tests/runtime-cross-site-write-p27.test.ts",
  "tests/runtime-cross-tenant-404-p27.e2e.test.ts",
  "tests/runtime-dispatch-envelope-p18.test.ts",
  "tests/runtime-dispatch-fail-closed-p16.test.ts",
  "tests/runtime-dispatch-isolation-p25.test.ts",
  "tests/runtime-dispatch-timeout-p22.test.ts",
  "tests/runtime-dual-origin-boundary-p16.test.ts",
  "tests/runtime-resource-quota-p26.test.ts",
  "tests/runtime-response-caps-p29.test.ts",
  "tests/runtime-revocation-immediacy-p16.test.ts",
  "tests/runtime-revocation-propagation-p26.test.ts",
  "tests/runtime-revocation-signature-order-p21.test.ts",
  "tests/staging-config/staging-topology-digest-p22.test.ts"
]);

const CORE_CROSS_APP_RE = /comfy|vivari|gitcell|domon/i;
const ALLOWED_CORE_CROSS_APP_FILES = new Set([
  'src/contracts/versioning.ts',
  'src/control/kernel-admin.ts',
  'src/control/staging-config.ts',
]);
const MAX_CORE_CROSS_APP_LINES = 162;
const CODE_EXT_RE = /\.(?:ts|tsx|js|mjs)$/;

function isTestFile(relPath) {
  const lower = relPath.toLowerCase();
  return lower.includes('test') || lower.includes('spec');
}

function listTrackedFiles(repoRoot = REPO_ROOT) {
  const out = execFileSync('git', ['-C', repoRoot, 'ls-files'], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter(Boolean);
}

function walkCodeFiles(dirPath, rootDir = dirPath, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
      continue;
    }
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkCodeFiles(full, rootDir, out);
    } else if (entry.isFile() && CODE_EXT_RE.test(entry.name)) {
      out.push(relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
  return out;
}

export function checkWaveFilenames(trackedFiles) {
  const unexpected = [];
  for (const file of trackedFiles) {
    if (WAVE_FILENAME_RE.test(file) && !ALLOWED_WAVE_FILES.has(file)) {
      unexpected.push(file);
    }
  }
  return unexpected;
}

export function auditCorePurity(repoRoot = REPO_ROOT) {
  const srcDir = join(repoRoot, 'src');
  const files = walkCodeFiles(srcDir, repoRoot).filter((f) => !isTestFile(f));
  let crossAppLines = 0;
  const unexpectedFiles = [];

  for (const rel of files) {
    const lines = readFileSync(join(repoRoot, rel), 'utf8').split(/\r?\n/);
    let fileHits = 0;
    for (const line of lines) {
      if (CORE_CROSS_APP_RE.test(line)) fileHits += 1;
    }
    if (fileHits > 0) {
      crossAppLines += fileHits;
      if (!ALLOWED_CORE_CROSS_APP_FILES.has(rel)) {
        unexpectedFiles.push(rel);
      }
    }
  }
  return { crossAppLines, unexpectedFiles };
}

test('architecture ratchet: refuses synthetic wave-named files and passes repo baseline', () => {
  const synthetic = checkWaveFilenames(['tests/p99-synthetic.test.ts']);
  assert.deepEqual(synthetic, ['tests/p99-synthetic.test.ts']);

  const unexpected = checkWaveFilenames(listTrackedFiles());
  assert.deepEqual(unexpected, [], `Unexpected wave/seat-named files: ${unexpected.join(', ')}`);
});

test('architecture ratchet: aiapp-core src/ cross-app coupling cannot increase', () => {
  const audit = auditCorePurity();
  assert.deepEqual(
    audit.unexpectedFiles,
    [],
    `Unexpected cross-app reference files in src/: ${audit.unexpectedFiles.join(', ')}`,
  );
  assert.ok(
    audit.crossAppLines <= MAX_CORE_CROSS_APP_LINES,
    `aiapp-core src/ cross-app lines (${audit.crossAppLines}) exceeded ratchet (${MAX_CORE_CROSS_APP_LINES})`,
  );
});
