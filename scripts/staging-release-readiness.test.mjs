import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGING_CONFIG_DIST = path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js');

if (!existsSync(STAGING_CONFIG_DIST)) {
  throw new Error(`Missing built module ${STAGING_CONFIG_DIST}. Run "pnpm run build" first.`);
}

const { buildStagingTopologyArtifact, DEFAULT_STAGING_TOPOLOGY } = await import(
  pathToFileURL(STAGING_CONFIG_DIST).href
);
const readiness = await import(
  pathToFileURL(path.join(REPO_ROOT, 'scripts', 'staging-release-readiness.mjs')).href
);

const ALL_REPO_IDS = ['core', 'auth', 'store', 'dsh', 'domon', 'gitcell', 'comfyui'];

function makeTempRoot(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixtureTopology(rootDir) {
  const topologyPath = path.join(rootDir, 'staging-topology.json');
  const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
  writeFileSync(topologyPath, `${JSON.stringify(artifact, null, 2)}\n`);
  return topologyPath;
}

function writeTamperedTopology(rootDir) {
  const topologyPath = path.join(rootDir, 'staging-topology-tampered.json');
  const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
  const tampered = JSON.parse(JSON.stringify(artifact));
  tampered.repos.core.requiredVars.AIAPP_ENV = 'tampered';
  writeFileSync(topologyPath, `${JSON.stringify(tampered, null, 2)}\n`);
  return topologyPath;
}

function makeCoreRepoFixture(rootDir, { withConfig = true, withRunbook = true } = {}) {
  const repoDir = path.join(rootDir, 'aiapp-core');
  mkdirSync(path.join(repoDir, 'config'), { recursive: true });
  if (withConfig) {
    const source = readFileSync(path.join(REPO_ROOT, 'config', 'wrangler-staging.jsonc'), 'utf8');
    writeFileSync(path.join(repoDir, 'config', 'wrangler-staging.jsonc'), source);
  }
  if (withRunbook) {
    mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    writeFileSync(path.join(repoDir, 'docs', 'STAGING_RUNBOOK.md'), '# runbook fixture\n');
  }
  return repoDir;
}

function makeSyncDir(t, files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'readiness-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function captureStreams() {
  const stdoutChunks = [];
  const stderrChunks = [];
  return {
    stdout: { write: (chunk) => { stdoutChunks.push(chunk); return true; } },
    stderr: { write: (chunk) => { stderrChunks.push(chunk); return true; } },
    stdoutText: () => stdoutChunks.join(''),
    stderrText: () => stderrChunks.join(''),
  };
}

test('deployment order follows the documented dependency contract', () => {
  const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
  const steps = readiness.buildDeploymentOrder(artifact, ALL_REPO_IDS);

  assert.deepEqual(
    steps.map((step) => step.order),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    steps.flatMap((step) => step.workers.map((worker) => worker.workerName)),
    [
      'aiapp-auth-staging',
      'aiapp-core-staging',
      'aiapp-store-worker-staging',
      'domon-site-staging',
      'aiapp-dsh-staging',
      'gitcell-staging',
      'aiapp-comfyui-worker-staging',
    ],
  );

  const [authStep] = steps[0].workers;
  assert.equal(authStep.repoId, 'auth');
  assert.equal(authStep.accountIdPlaceholder, 'REPLACE_WITH_STAGING_ACCOUNT_ID');
  assert.deepEqual(
    authStep.d1.map((entry) => entry.databaseName),
    ['aiapp-auth-db-staging'],
  );
  assert.deepEqual(
    authStep.d1.map((entry) => entry.idPlaceholder),
    ['REPLACE_WITH_STAGING_D1_DATABASE_ID'],
  );
  assert.deepEqual(
    authStep.kv.map((entry) => entry.namespaceName),
    ['aiapp-auth-kv-staging'],
  );
  assert.deepEqual(
    authStep.secrets.map((secret) => secret.key),
    ['BETTER_AUTH_SECRET'],
  );

  const coreStep = steps[1].workers[0];
  assert.equal(coreStep.repoId, 'core');
  assert.deepEqual(
    coreStep.d1.map((entry) => entry.databaseName),
    ['aiapp-core-catalog-staging'],
  );
  assert.equal(coreStep.kv.length, 0);
  assert.ok(coreStep.secrets.length >= 3);

  const step4Workers = steps[3].workers;
  const domonSite = step4Workers.find((worker) => worker.workerName === 'domon-site-staging');
  assert.deepEqual(
    domonSite.d1.map((entry) => entry.databaseName),
    ['domon-site-db-staging'],
  );
  assert.equal(domonSite.kv.length, 0);
  assert.deepEqual(
    domonSite.secrets.map((secret) => secret.key),
    ['DOMON_STORE_BILLING_WEBHOOK_SECRET'],
  );

  const gitcellStep = step4Workers.find((worker) => worker.workerName === 'gitcell-staging');
  assert.ok(gitcellStep.secrets.every((secret) => secret.command.includes('--env staging')));

  const comfyuiStep = step4Workers.find((worker) => worker.workerName === 'aiapp-comfyui-worker-staging');
  assert.ok(comfyuiStep.secrets.some((secret) => secret.key === 'COMFYUI_SSO_CLIENT_SECRET'));
  assert.ok(comfyuiStep.secrets.every((secret) => secret.command.includes('--env staging')));

  const filtered = readiness.buildDeploymentOrder(artifact, ['core']);
  assert.deepEqual(
    filtered.map((step) => step.order),
    [2],
  );
  assert.deepEqual(
    filtered[0].workers.map((worker) => worker.workerName),
    ['aiapp-core-staging'],
  );
});

test('candidate handshake scan flags /tmp/ paths and passes clean paths', () => {
  const dirty = readiness.findCandidateTmpPathViolations({
    candidatePath: '/tmp/zw-fake/candidate',
    artifacts: [{ path: '/workspace/aiapp-gitcell/dist/candidate' }],
  });
  assert.equal(dirty.violations.length, 1);
  assert.equal(dirty.violations[0].jsonPath, 'candidatePath');

  const clean = readiness.findCandidateTmpPathViolations({
    repoPath: '/workspace/aiapp-comfyui',
    candidatePath: '/workspace/aiapp-comfyui/dist/candidate/comfyui-candidate',
  });
  assert.equal(clean.violations.length, 0);
  assert.ok(clean.scannedStrings >= 2);
});

test('tampered topology digest fails closed with a non-zero exit', async (t) => {
  const rootDir = makeTempRoot(t, 'readiness-tamper-');
  makeCoreRepoFixture(rootDir, { withConfig: true, withRunbook: true });
  const tamperedPath = writeTamperedTopology(rootDir);

  assert.throws(
    () =>
      readiness.buildReleaseReadinessReport({
        topologyPath: tamperedPath,
        repos: ['core'],
        workspaceDir: rootDir,
      }),
    /topologyDigest/,
  );

  const streams = captureStreams();
  const exitCode = await readiness.runReadinessCli(
    ['--json', '--repos', 'core', '--topology', tamperedPath, '--workspace-dir', rootDir],
    { stdout: streams.stdout, stderr: streams.stderr },
  );
  assert.equal(exitCode, 1);
  assert.match(streams.stderrText(), /topologyDigest/);
});

test('drifted staging audit exits non-zero', async (t) => {
  const rootDir = makeTempRoot(t, 'readiness-drift-');
  makeCoreRepoFixture(rootDir, { withConfig: false, withRunbook: true });
  const topologyPath = writeFixtureTopology(rootDir);

  const report = readiness.buildReleaseReadinessReport({
    topologyPath,
    repos: ['core'],
    workspaceDir: rootDir,
  });
  assert.equal(report.ready, false);
  assert.equal(report.audit.summary.repos.drifted, 1);
  assert.deepEqual(report.audit.driftedRepos, ['core']);
  assert.ok(report.blockers.some((blocker) => blocker.kind === 'staging-drift'));

  const streams = captureStreams();
  const cliCode = await readiness.runReadinessCli(
    ['--json', '--repos', 'core', '--topology', topologyPath, '--workspace-dir', rootDir],
    { stdout: streams.stdout, stderr: streams.stderr },
  );
  assert.equal(cliCode, 1);

  const spawned = spawnSync(
    process.execPath,
    [
      path.join(REPO_ROOT, 'scripts', 'staging-release-readiness.mjs'),
      '--json',
      '--repos',
      'core',
      '--topology',
      topologyPath,
      '--workspace-dir',
      rootDir,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(spawned.status, 1);
  const spawnedReport = JSON.parse(spawned.stdout);
  assert.equal(spawnedReport.ready, false);
});

test('missing runbooks are listed without crashing and block readiness', async (t) => {
  const rootDir = makeTempRoot(t, 'readiness-runbook-');
  makeCoreRepoFixture(rootDir, { withConfig: true, withRunbook: false });
  const topologyPath = writeFixtureTopology(rootDir);
  const syncDir = makeSyncDir(t);

  const streams = captureStreams();
  const exitCode = await readiness.runReadinessCli(
    [
      '--json',
      '--repos',
      'core',
      '--topology',
      topologyPath,
      '--workspace-dir',
      rootDir,
    ],
    {
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: { ...process.env, AIAPP_6REPO_SYNC_DIR: syncDir },
    },
  );

  assert.equal(exitCode, 1);
  const report = JSON.parse(streams.stdoutText());
  assert.deepEqual(report.missingRunbooks, ['core']);
  assert.equal(report.ready, false);
  assert.ok(
    report.blockers.some(
      (blocker) => blocker.kind === 'missing-runbook' && blocker.repoId === 'core',
    ),
  );
});

test('candidate handshake containing a /tmp/ path fails readiness', async (t) => {
  const rootDir = makeTempRoot(t, 'readiness-candidate-');
  makeCoreRepoFixture(rootDir, { withConfig: true, withRunbook: true });
  const topologyPath = writeFixtureTopology(rootDir);
  const syncDir = makeSyncDir(t, {
    'gitcell-candidate-ready.json': JSON.stringify({
      repoPath: '/workspace/aiapp-gitcell',
      candidatePath: '/tmp/zw-fake/candidate/gitcell-candidate',
    }),
  });

  const streams = captureStreams();
  const exitCode = await readiness.runReadinessCli(
    ['--json', '--repos', 'core', '--topology', topologyPath, '--workspace-dir', rootDir],
    {
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: { ...process.env, AIAPP_6REPO_SYNC_DIR: syncDir },
    },
  );

  assert.equal(exitCode, 1);
  const report = JSON.parse(streams.stdoutText());
  const handshake = report.candidateHandshakes.find(
    (entry) => entry.file === 'gitcell-candidate-ready.json',
  );
  assert.equal(handshake.exists, true);
  assert.ok(handshake.tmpPathViolations.length >= 1);
  assert.ok(
    report.blockers.some((blocker) => blocker.kind === 'candidate-tmp-path'),
  );
  assert.equal(report.ready, false);
});

test('clean fixtures produce a ready report with the ordered deployment plan', async (t) => {
  const rootDir = makeTempRoot(t, 'readiness-ready-');
  makeCoreRepoFixture(rootDir, { withConfig: true, withRunbook: true });
  const topologyPath = writeFixtureTopology(rootDir);
  const syncDir = makeSyncDir(t, {
    'gitcell-candidate-ready.json': JSON.stringify({
      repoPath: '/workspace/aiapp-gitcell',
      candidatePath: '/workspace/aiapp-gitcell/dist/candidate/gitcell-candidate',
    }),
  });

  const streams = captureStreams();
  const exitCode = await readiness.runReadinessCli(
    ['--json', '--repos', 'core', '--topology', topologyPath, '--workspace-dir', rootDir],
    {
      stdout: streams.stdout,
      stderr: streams.stderr,
      env: { ...process.env, AIAPP_6REPO_SYNC_DIR: syncDir },
    },
  );

  assert.equal(exitCode, 0);
  const report = JSON.parse(streams.stdoutText());
  assert.equal(report.ready, true);
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(report.missingRunbooks, []);
  assert.deepEqual(
    report.deploymentOrder.map((step) => step.order),
    [2],
  );
  assert.deepEqual(
    report.deploymentOrder[0].workers.map((worker) => worker.workerName),
    ['aiapp-core-staging'],
  );
  assert.equal(report.topologySource, 'artifact-file');

  const spawned = spawnSync(
    process.execPath,
    [
      path.join(REPO_ROOT, 'scripts', 'staging-release-readiness.mjs'),
      '--json',
      '--repos',
      'core',
      '--topology',
      topologyPath,
      '--workspace-dir',
      rootDir,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, AIAPP_6REPO_SYNC_DIR: syncDir },
    },
  );
  assert.equal(spawned.status, 0);
  assert.equal(JSON.parse(spawned.stdout).ready, true);
});

test('invalid repo selection exits non-zero with a usage error', async () => {
  const streams = captureStreams();
  const exitCode = await readiness.runReadinessCli(['--json', '--repos', 'nope'], {
    stdout: streams.stdout,
    stderr: streams.stderr,
  });
  assert.equal(exitCode, 1);
  assert.match(streams.stderrText(), /Invalid repo ID/);
});
