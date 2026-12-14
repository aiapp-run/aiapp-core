#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  auditSixRepoStaging,
  loadAuditTopology,
  normalizeSelectedRepos,
  parseRepoSelectionList,
  resolveRepoDirs,
} from './audit-6repo-staging.mjs';
import { parseSafeJson } from './safe-json.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const STAGING_CONFIG_DIST = path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js');

if (!existsSync(STAGING_CONFIG_DIST)) {
  process.stderr.write(
    `Missing built module ${STAGING_CONFIG_DIST}. Run "pnpm run build" before executing scripts/staging-release-readiness.mjs.\n`,
  );
  process.exit(1);
}

const { isStagingRepoId } = await import(pathToFileURL(STAGING_CONFIG_DIST).href);

export const CANDIDATE_HANDSHAKE_FILES = Object.freeze([
  'gitcell-candidate-ready.json',
  'comfyui-candidate-ready.json',
]);

export const ACCOUNT_ID_PLACEHOLDER = 'REPLACE_WITH_STAGING_ACCOUNT_ID';
export const D1_DATABASE_ID_PLACEHOLDER = 'REPLACE_WITH_STAGING_D1_DATABASE_ID';
export const KV_NAMESPACE_ID_PLACEHOLDER = 'REPLACE_WITH_STAGING_KV_NAMESPACE_ID';

const ENV_STAGING_REPOS = new Set(['auth', 'gitcell', 'comfyui']);

export const STAGING_DEPLOY_ORDER_STEPS = Object.freeze([
  Object.freeze({ order: 1, workerNames: Object.freeze(['aiapp-auth-staging']) }),
  Object.freeze({ order: 2, workerNames: Object.freeze(['aiapp-core-staging']) }),
  Object.freeze({ order: 3, workerNames: Object.freeze(['aiapp-store-worker-staging']) }),
  Object.freeze({
    order: 4,
    workerNames: Object.freeze([
      'domon-site-staging',
      'aiapp-dsh-staging',
      'gitcell-staging',
      'aiapp-comfyui-worker-staging',
    ]),
  }),
]);

const TMP_PATH_TOKEN_RE = /(?:^|[\s"'=:(\[{]|file:\/\/)(\/tmp(?:\/[^\s"'`,;)\]}]+)?)/g;

export function findCandidateTmpPathViolations(doc) {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('candidate handshake artifact must be a JSON object');
  }
  const violations = [];
  let scannedStrings = 0;

  const visit = (value, jsonPath) => {
    if (typeof value === 'string') {
      scannedStrings += 1;
      TMP_PATH_TOKEN_RE.lastIndex = 0;
      let match = TMP_PATH_TOKEN_RE.exec(value);
      while (match !== null) {
        violations.push({ jsonPath, token: path.posix.normalize(match[1]) });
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
      for (const [key, child] of Object.entries(value)) {
        visit(child, jsonPath.length > 0 ? `${jsonPath}.${key}` : key);
      }
    }
  };

  visit(doc, '');
  return { violations, scannedStrings };
}

function resolveBindingOwner(repo, entry, resourceKind) {
  if (typeof entry.workerName === 'string' && entry.workerName.length > 0) {
    return entry.workerName;
  }
  if (repo.workers.length === 1) {
    return repo.workers[0].name;
  }
  throw new Error(
    `staging topology repo ${repo.repoId} has multiple workers; ${resourceKind} binding ${JSON.stringify(entry.binding)} needs an explicit workerName`,
  );
}

function buildWorkerReleaseTask(artifact, repoId, workerName) {
  const repo = artifact.repos[repoId];
  const worker = repo.workers.find((entry) => entry.name === workerName);
  if (worker === undefined) {
    throw new Error(`staging topology repo ${repoId} declares no worker ${JSON.stringify(workerName)}`);
  }
  const primaryWorkerName = repo.workers[0].name;
  const d1 = repo.bindings.d1
    .filter((entry) => resolveBindingOwner(repo, entry, 'd1') === workerName)
    .map((entry) => ({
      binding: entry.binding,
      databaseName: entry.databaseName,
      ...(typeof entry.migrationsDir === 'string' ? { migrationsDir: entry.migrationsDir } : {}),
      idPlaceholder: D1_DATABASE_ID_PLACEHOLDER,
    }));
  const kv = repo.bindings.kv
    .filter((entry) => resolveBindingOwner(repo, entry, 'kv') === workerName)
    .map((entry) => ({
      binding: entry.binding,
      namespaceName: entry.namespaceName,
      idPlaceholder: KV_NAMESPACE_ID_PLACEHOLDER,
    }));
  const secrets =
    workerName === primaryWorkerName
      ? repo.bindings.secrets.map((entry) => ({
          key: entry.key,
          minLength: entry.minLength,
          required: entry.required === true,
          command: `wrangler secret put ${entry.key}${ENV_STAGING_REPOS.has(repoId) ? ' --env staging' : ''}`,
        }))
      : [];
  return {
    workerName,
    repoId,
    repoName: repo.repoName,
    configPath: worker.configPath,
    primaryOrigin: repo.primaryOrigin,
    accountIdPlaceholder: ACCOUNT_ID_PLACEHOLDER,
    d1,
    kv,
    secrets,
  };
}

export function buildDeploymentOrder(artifact, reposInput) {
  const selectedRepos = normalizeSelectedRepos(reposInput);
  const selected = new Set(selectedRepos);
  const repoByWorker = new Map();
  for (const repoId of selectedRepos) {
    for (const worker of artifact.repos[repoId].workers) {
      if (repoByWorker.has(worker.name)) {
        throw new Error(`staging topology declares duplicate worker name ${JSON.stringify(worker.name)}`);
      }
      repoByWorker.set(worker.name, repoId);
    }
  }
  const covered = new Set();
  const steps = [];
  for (const step of STAGING_DEPLOY_ORDER_STEPS) {
    const workers = [];
    for (const workerName of step.workerNames) {
      const repoId = repoByWorker.get(workerName);
      if (repoId === undefined || !selected.has(repoId)) {
        continue;
      }
      covered.add(workerName);
      workers.push(buildWorkerReleaseTask(artifact, repoId, workerName));
    }
    if (workers.length > 0) {
      steps.push({ order: step.order, workers });
    }
  }
  for (const [workerName, repoId] of repoByWorker) {
    if (selected.has(repoId) && !covered.has(workerName)) {
      throw new Error(
        `staging topology worker ${JSON.stringify(workerName)} (${repoId}) is not covered by STAGING_DEPLOY_ORDER_STEPS`,
      );
    }
  }
  return steps;
}

function resolveSyncDir(options) {
  const envDir = options.env?.AIAPP_6REPO_SYNC_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) {
    return path.resolve(envDir.trim());
  }
  return path.join(tmpdir(), 'aiapp-6repo-sync');
}

function loadCandidateHandshake(syncDir, file) {
  const filePath = path.join(syncDir, file);
  if (!existsSync(filePath)) {
    return { file, path: filePath, exists: false, scannedStrings: 0, tmpPathViolations: [] };
  }
  let doc;
  try {
    doc = parseSafeJson(readFileSync(filePath, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse candidate handshake ${filePath}: ${detail}`);
  }
  const { violations, scannedStrings } = findCandidateTmpPathViolations(doc);
  return { file, path: filePath, exists: true, scannedStrings, tmpPathViolations: violations };
}

export function buildReleaseReadinessReport(options = {}) {
  const selectedRepos = normalizeSelectedRepos(options.repos);
  const { artifact, topologySource, topologyPath } = loadAuditTopology({
    topologyPath: options.topologyPath ?? null,
    useDefaultTopology: options.useDefaultTopology === true,
  });
  const repoDirs = resolveRepoDirs({
    topology: artifact,
    workspaceDir: options.workspaceDir ?? null,
    repoOverrides: options.repoOverrides ?? {},
    coreRootDir: options.coreRootDir ?? REPO_ROOT,
  });

  const auditReport = auditSixRepoStaging({
    mode: 'template',
    repos: selectedRepos,
    topologyPath: options.topologyPath ?? null,
    useDefaultTopology: options.useDefaultTopology === true,
    workspaceDir: options.workspaceDir ?? null,
    repoOverrides: options.repoOverrides ?? {},
    coreRootDir: options.coreRootDir ?? REPO_ROOT,
  });

  const missingRunbooks = [];
  for (const repoId of selectedRepos) {
    const runbookPath = path.join(repoDirs[repoId], 'docs', 'STAGING_RUNBOOK.md');
    if (!existsSync(runbookPath)) {
      missingRunbooks.push(repoId);
    }
  }

  const syncDir = resolveSyncDir(options);
  const candidateHandshakes = CANDIDATE_HANDSHAKE_FILES.map((file) =>
    loadCandidateHandshake(syncDir, file),
  );
  const deploymentOrder = buildDeploymentOrder(artifact, selectedRepos);

  const blockers = [];
  if (auditReport.summary.repos.drifted > 0 || auditReport.summary.workers.drifted > 0) {
    blockers.push({
      kind: 'staging-drift',
      driftedRepos: auditReport.driftedRepos,
      repos: auditReport.summary.repos.drifted,
      workers: auditReport.summary.workers.drifted,
    });
  }
  for (const repoId of missingRunbooks) {
    blockers.push({
      kind: 'missing-runbook',
      repoId,
      expectedPath: path.join(repoDirs[repoId], 'docs', 'STAGING_RUNBOOK.md'),
    });
  }
  for (const handshake of candidateHandshakes) {
    if (handshake.exists && handshake.tmpPathViolations.length > 0) {
      blockers.push({
        kind: 'candidate-tmp-path',
        file: handshake.file,
        violations: handshake.tmpPathViolations,
      });
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ready: blockers.length === 0,
    selectedRepos,
    topologySource,
    topologyPath,
    topologyDigest: artifact.topologyDigest,
    audit: auditReport,
    missingRunbooks,
    candidateHandshakes,
    deploymentOrder,
    blockers,
  };
}

export function parseReadinessCliArgs(argv) {
  const opts = {
    json: false,
    repos: null,
    topologyPath: null,
    useDefaultTopology: false,
    workspaceDir: null,
    repoOverrides: {},
    help: false,
  };

  const appendRepos = (rawValue) => {
    const parsed = parseRepoSelectionList(rawValue);
    if (opts.repos === null) {
      opts.repos = parsed;
      return;
    }
    const seen = new Set(opts.repos);
    for (const repoId of parsed) {
      if (!seen.has(repoId)) {
        seen.add(repoId);
        opts.repos.push(repoId);
      }
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--use-default-topology') {
      opts.useDefaultTopology = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--repos') {
      const value = argv[i + 1];
      appendRepos(value);
      i += 1;
    } else if (arg.startsWith('--repos=')) {
      appendRepos(arg.slice('--repos='.length));
    } else if (arg === '--topology') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error('--topology requires a file path');
      }
      opts.topologyPath = value;
      i += 1;
    } else if (arg === '--workspace-dir') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error('--workspace-dir requires a directory path');
      }
      opts.workspaceDir = value;
      i += 1;
    } else if (arg === '--repo-dir') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || !value.includes('=')) {
        throw new Error('--repo-dir requires <repoId>=<dir>');
      }
      const eqIdx = value.indexOf('=');
      const repoId = value.slice(0, eqIdx);
      const dirPath = value.slice(eqIdx + 1);
      if (!isStagingRepoId(repoId) || dirPath.trim().length === 0) {
        throw new Error(`Invalid --repo-dir argument: ${value}`);
      }
      opts.repoOverrides[repoId] = dirPath;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

const USAGE_TEXT = [
  'Usage: node scripts/staging-release-readiness.mjs [options]',
  '  --json                   Emit the structured readiness report as JSON to stdout',
  '  --repos <comma-list>     Scope the report to the given repositories (core, store, dsh, domon, gitcell, comfyui)',
  '  --topology <path>        Explicit staging-topology.json path (fail-closed on digest/schema error)',
  '  --use-default-topology   Use the built-in DEFAULT_STAGING_TOPOLOGY without reading the sync file',
  '  --workspace-dir <dir>    Parent directory containing the six aiapp-* repositories',
  '  --repo-dir <id>=<dir>    Override the directory for a single repository (repeatable)',
  '  --help, -h               Show this help text',
  '',
  'Environment: AIAPP_6REPO_SYNC_DIR overrides the sync directory',
  `            (default: ${path.join(tmpdir(), 'aiapp-6repo-sync')}).`,
  'Exit code 0 means ready; exit code 1 means blockers were found or an input failed validation.',
  '',
].join('\n');

function formatTextReport(report) {
  const lines = [
    `staging release readiness (repos=${report.selectedRepos.join(',')}, source=${report.topologySource}, driftMode=template)`,
    `topologyDigest=${report.topologyDigest}`,
    `audit: repos(total=${String(report.audit.summary.repos.total)}, aligned=${String(report.audit.summary.repos.aligned)}, template-only=${String(report.audit.summary.repos.templateOnly)}, drifted=${String(report.audit.summary.repos.drifted)}) ` +
      `workers(total=${String(report.audit.summary.workers.total)}, aligned=${String(report.audit.summary.workers.aligned)}, template-only=${String(report.audit.summary.workers.templateOnly)}, drifted=${String(report.audit.summary.workers.drifted)})`,
    `missingRunbooks: ${report.missingRunbooks.length > 0 ? report.missingRunbooks.join(', ') : 'none'}`,
    'candidateHandshakes:',
  ];
  for (const handshake of report.candidateHandshakes) {
    lines.push(
      `  - ${handshake.file}: ${handshake.exists ? 'present' : 'absent'}, tmpPathViolations=${String(handshake.tmpPathViolations.length)}`,
    );
  }
  lines.push('deployment order:');
  for (const step of report.deploymentOrder) {
    for (const worker of step.workers) {
      lines.push(
        `  ${String(step.order)}. ${worker.workerName} (${worker.repoName}) config=${worker.configPath} d1=${String(worker.d1.length)} kv=${String(worker.kv.length)} secrets=${String(worker.secrets.length)}`,
      );
    }
  }
  lines.push(report.ready ? 'verdict: READY' : 'verdict: NOT-READY');
  if (!report.ready) {
    lines.push('blockers:');
    for (const blocker of report.blockers) {
      if (blocker.kind === 'staging-drift') {
        lines.push(`  - [staging-drift] drifted repos=${String(blocker.repos)}, workers=${String(blocker.workers)} (${blocker.driftedRepos.join(', ')})`);
      } else if (blocker.kind === 'missing-runbook') {
        lines.push(`  - [missing-runbook] ${blocker.repoId}: expected ${blocker.expectedPath}`);
      } else {
        const details = blocker.violations
          .map((violation) => `${violation.jsonPath}=${violation.token}`)
          .join('; ');
        lines.push(`  - [candidate-tmp-path] ${blocker.file}: ${details}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function runReadinessCli(argv, streamOptions = {}) {
  const stdout = streamOptions.stdout ?? process.stdout;
  const stderr = streamOptions.stderr ?? process.stderr;
  const env = streamOptions.env ?? process.env;

  let cli;
  try {
    cli = parseReadinessCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`staging-release-readiness failed: ${message}\n`);
    return 1;
  }
  if (cli.help) {
    stdout.write(USAGE_TEXT);
    return 0;
  }

  try {
    const report = buildReleaseReadinessReport({
      repos: cli.repos,
      topologyPath: cli.topologyPath,
      useDefaultTopology: cli.useDefaultTopology,
      workspaceDir: cli.workspaceDir,
      repoOverrides: cli.repoOverrides,
      env,
    });
    stdout.write(cli.json ? `${JSON.stringify(report, null, 2)}\n` : formatTextReport(report));
    return report.ready ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`staging-release-readiness failed: ${message}\n`);
    return 1;
  }
}

const isDirectCli =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  const exitCode = runReadinessCli(process.argv.slice(2));
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
