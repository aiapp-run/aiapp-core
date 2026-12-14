#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const STAGING_CONFIG_DIST = path.join(REPO_ROOT, 'dist', 'control', 'staging-config.js');

const stagingConfigModule = existsSync(STAGING_CONFIG_DIST)
  ? await import(pathToFileURL(STAGING_CONFIG_DIST).href)
  : null;

function requireStagingConfig() {
  if (stagingConfigModule === null) {
    throw new Error(
      `Missing built module ${STAGING_CONFIG_DIST}. Run "pnpm run build" before executing scripts/audit-6repo-staging.mjs.`,
    );
  }
  return stagingConfigModule;
}

function resolveWorktreeMainRepo(rootDir) {
  const dotGitPath = path.join(rootDir, '.git');
  try {
    const st = lstatSync(dotGitPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, 'utf8'));
  if (!match?.[1]) {
    return null;
  }
  const gitDir = path.resolve(rootDir, match[1].trim());
  const commonDirFile = path.join(gitDir, 'commondir');
  if (existsSync(commonDirFile)) {
    const commonDir = path.resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim());
    if (path.basename(commonDir) === '.git') {
      return path.dirname(commonDir);
    }
  }
  const worktreesDir = path.dirname(gitDir);
  const dotGitDir = path.dirname(worktreesDir);
  if (path.basename(worktreesDir) === 'worktrees' && path.basename(dotGitDir) === '.git') {
    return path.dirname(dotGitDir);
  }
  return null;
}

function hasSiblingRepos(dir) {
  return (
    existsSync(path.join(dir, 'aiapp-auth')) ||
    existsSync(path.join(dir, 'aiapp-store')) ||
    existsSync(path.join(dir, 'aiapp-dsh')) ||
    existsSync(path.join(dir, 'aiapp-domon')) ||
    existsSync(path.join(dir, 'aiapp-gitcell')) ||
    existsSync(path.join(dir, 'aiapp-comfyui'))
  );
}

export function parseRepoSelectionList(raw) {
  const { STAGING_REPO_IDS, isStagingRepoId } = requireStagingConfig();
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`--repos requires a comma-separated list of repo IDs (${STAGING_REPO_IDS.join(', ')})`);
  }
  const selected = [];
  const seen = new Set();
  for (const part of raw.split(',')) {
    const repoId = part.trim();
    if (repoId.length === 0) {
      throw new Error(`--repos contains an empty entry in ${JSON.stringify(raw)}`);
    }
    if (!isStagingRepoId(repoId)) {
      throw new Error(
        `Invalid repo ID ${JSON.stringify(repoId)} in --repos: expected one of ${STAGING_REPO_IDS.join(', ')}`,
      );
    }
    if (!seen.has(repoId)) {
      seen.add(repoId);
      selected.push(repoId);
    }
  }
  return selected;
}

export function normalizeSelectedRepos(reposInput) {
  const { STAGING_REPO_IDS, isStagingRepoId } = requireStagingConfig();
  if (reposInput === undefined || reposInput === null) {
    return [...STAGING_REPO_IDS];
  }
  if (typeof reposInput === 'string') {
    return parseRepoSelectionList(reposInput);
  }
  if (!Array.isArray(reposInput) || reposInput.length === 0) {
    throw new Error(`repos must be a non-empty list of repo IDs (${STAGING_REPO_IDS.join(', ')})`);
  }
  const selected = [];
  const seen = new Set();
  for (const item of reposInput) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error('repos contains an empty or non-string repo ID');
    }
    const repoId = item.trim();
    if (!isStagingRepoId(repoId)) {
      throw new Error(
        `Invalid repo ID ${JSON.stringify(repoId)}: expected one of ${STAGING_REPO_IDS.join(', ')}`,
      );
    }
    if (!seen.has(repoId)) {
      seen.add(repoId);
      selected.push(repoId);
    }
  }
  return selected;
}

export function shouldFailAuditReport(report, { failOnDrift = false, requireAligned = false } = {}) {
  if (
    requireAligned &&
    (report.summary.repos.aligned !== report.summary.repos.total ||
      report.summary.workers.aligned !== report.summary.workers.total)
  ) {
    return true;
  }
  if (failOnDrift && (report.summary.repos.drifted > 0 || report.summary.workers.drifted > 0)) {
    return true;
  }
  return false;
}

export function resolveDefaultWorkspaceDir(rootDir = REPO_ROOT) {
  const envDir = process.env.AIAPP_REPOS_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) {
    return path.resolve(envDir.trim());
  }
  const parentDir = path.resolve(rootDir, '..');
  if (hasSiblingRepos(parentDir)) {
    return parentDir;
  }
  const mainRepo = resolveWorktreeMainRepo(rootDir);
  if (mainRepo !== null) {
    const mainParent = path.resolve(mainRepo, '..');
    if (hasSiblingRepos(mainParent)) {
      return mainParent;
    }
  }
  return parentDir;
}

export function resolveRepoDirs({
  topology,
  workspaceDir = null,
  repoOverrides = {},
  coreRootDir = REPO_ROOT,
}) {
  const { STAGING_REPO_IDS } = requireStagingConfig();
  const resolvedWorkspace =
    workspaceDir !== null ? path.resolve(workspaceDir) : resolveDefaultWorkspaceDir(coreRootDir);
  const dirs = {};
  for (const repoId of STAGING_REPO_IDS) {
    if (typeof repoOverrides[repoId] === 'string' && repoOverrides[repoId].length > 0) {
      dirs[repoId] = path.resolve(repoOverrides[repoId]);
    } else if (workspaceDir === null && repoId === 'core') {
      dirs[repoId] = path.resolve(coreRootDir);
    } else {
      dirs[repoId] = path.join(resolvedWorkspace, topology.repos[repoId].repoName);
    }
  }
  return dirs;
}

export function loadAuditTopology({ topologyPath = null, useDefaultTopology = false } = {}) {
  const {
    DEFAULT_STAGING_TOPOLOGY,
    DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH,
    buildStagingTopologyArtifact,
    loadStagingTopologyArtifact,
  } = requireStagingConfig();
  if (useDefaultTopology) {
    return {
      artifact: buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY),
      topologySource: 'default-builtin',
      topologyPath: null,
    };
  }
  if (topologyPath !== null) {
    const resolved = path.resolve(topologyPath);
    return {
      artifact: loadStagingTopologyArtifact(resolved),
      topologySource: 'artifact-file',
      topologyPath: resolved,
    };
  }
  if (existsSync(DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH)) {
    return {
      artifact: loadStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH),
      topologySource: 'artifact-file',
      topologyPath: DEFAULT_STAGING_TOPOLOGY_ARTIFACT_PATH,
    };
  }
  return {
    artifact: buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY),
    topologySource: 'default-builtin',
    topologyPath: null,
  };
}

export function auditSixRepoStaging(options = {}) {
  const {
    aggregateRepoAuditVerdict,
    auditRepoConfigAgainstTopology,
    parseJsonc,
    summarizeStagingAuditVerdicts,
  } = requireStagingConfig();
  const mode = options.mode ?? 'template';
  if (mode !== 'template' && mode !== 'deploy') {
    throw new Error(`Invalid mode "${String(mode)}": expected "template" or "deploy"`);
  }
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

  const repos = {};
  const allWorkers = [];

  for (const repoId of selectedRepos) {
    const repo = artifact.repos[repoId];
    const repoDir = repoDirs[repoId];
    const workerResults = [];

    for (const worker of repo.workers) {
      const absConfigPath = path.join(repoDir, worker.configPath);
      const exampleConfigPath = `${absConfigPath}.example`;
      const effectiveConfigPath =
        !existsSync(absConfigPath) && mode === 'template' && existsSync(exampleConfigPath)
          ? exampleConfigPath
          : absConfigPath;
      let verdict;
      if (!existsSync(effectiveConfigPath)) {
        verdict = {
          kind: 'drifted',
          repoId,
          workerName: worker.name,
          issues: [
            {
              kind: 'invalid-config',
              repoId,
              workerName: worker.name,
              detail: `missing wrangler config at ${worker.configPath}`,
            },
          ],
        };
      } else {
        try {
          const rawText = readFileSync(effectiveConfigPath, 'utf8');
          const parsedConfig = parseJsonc(rawText, effectiveConfigPath);
          verdict = auditRepoConfigAgainstTopology({
            repoId,
            workerName: worker.name,
            configPath: worker.configPath,
            configInput: parsedConfig,
            topology: artifact,
            mode,
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          verdict = {
            kind: 'drifted',
            repoId,
            workerName: worker.name,
            issues: [
              {
                kind: 'invalid-config',
                repoId,
                workerName: worker.name,
                detail,
              },
            ],
          };
        }
      }

      const workerEntry = {
        repoId,
        repoName: repo.repoName,
        workerName: worker.name,
        role: worker.role,
        configPath: worker.configPath,
        verdict,
      };
      workerResults.push(workerEntry);
      allWorkers.push(workerEntry);
    }

    const repoVerdict = aggregateRepoAuditVerdict({ repo, workerResults });
    repos[repoId] = {
      repoId,
      repoName: repo.repoName,
      verdict: repoVerdict,
      workers: workerResults,
    };
  }

  const driftedRepos = selectedRepos.filter((id) => repos[id].verdict.kind === 'drifted');

  return {
    schemaVersion: artifact.schemaVersion,
    mode,
    topologySource,
    topologyPath,
    topologyDigest: artifact.topologyDigest,
    selectedRepos,
    driftedRepos,
    repos,
    workers: allWorkers,
    summary: {
      repos: summarizeStagingAuditVerdicts(selectedRepos.map((id) => repos[id].verdict)),
      workers: summarizeStagingAuditVerdicts(allWorkers.map((entry) => entry.verdict)),
    },
  };
}

function formatTextReport(report) {
  const { formatStagingTopologyAuditIssue } = requireStagingConfig();
  const lines = [
    `6-repo staging topology audit (mode=${report.mode}, source=${report.topologySource}, repos=${report.selectedRepos.join(',')})`,
    `topologyDigest=${report.topologyDigest}`,
  ];
  if (report.topologyPath !== null) {
    lines.push(`topologyPath=${report.topologyPath}`);
  }
  lines.push('');

  for (const repoId of report.selectedRepos) {
    const repoSummary = report.repos[repoId];
    lines.push(`${repoId} (${repoSummary.repoName}): ${repoSummary.verdict.kind}`);
    for (const worker of repoSummary.workers) {
      const verdict = worker.verdict;
      lines.push(`  - ${worker.workerName} [${worker.configPath}]: ${verdict.kind}`);
      if (verdict.kind === 'template-only') {
        for (const placeholder of verdict.pendingPlaceholders) {
          lines.push(`      pending: ${placeholder}`);
        }
      } else if (verdict.kind === 'drifted') {
        for (const issue of verdict.issues) {
          lines.push(`      drift: ${formatStagingTopologyAuditIssue(issue)}`);
        }
      }
    }
  }

  lines.push('');
  lines.push(
    `summary: repos(total=${String(report.summary.repos.total)}, aligned=${String(report.summary.repos.aligned)}, template-only=${String(report.summary.repos.templateOnly)}, drifted=${String(report.summary.repos.drifted)}) ` +
      `workers(total=${String(report.summary.workers.total)}, aligned=${String(report.summary.workers.aligned)}, template-only=${String(report.summary.workers.templateOnly)}, drifted=${String(report.summary.workers.drifted)})`,
  );
  return `${lines.join('\n')}\n`;
}

export function parseCliArgs(argv) {
  const { isStagingRepoId } = requireStagingConfig();
  const opts = {
    json: false,
    mode: 'template',
    repos: null,
    topologyPath: null,
    useDefaultTopology: false,
    workspaceDir: null,
    repoOverrides: {},
    failOnDrift: false,
    requireAligned: false,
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
    } else if (arg === '--fail-on-drift') {
      opts.failOnDrift = true;
    } else if (arg === '--require-aligned') {
      opts.requireAligned = true;
    } else if (arg === '--use-default-topology') {
      opts.useDefaultTopology = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--mode') {
      const value = argv[i + 1];
      if (value !== 'template' && value !== 'deploy') {
        throw new Error(`--mode requires "template" or "deploy", got ${JSON.stringify(value)}`);
      }
      opts.mode = value;
      i += 1;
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

function usageText() {
  const { STAGING_REPO_IDS } = requireStagingConfig();
  return [
    'Usage: node scripts/audit-6repo-staging.mjs [options]',
    '  --json                   Emit the structured JSON staging topology audit report to stdout',
    '  --mode <template|deploy> Validation mode (default: template)',
    `  --repos <comma-list>     Audit only the specified repositories (${STAGING_REPO_IDS.join(',')})`,
    '  --topology <path>        Explicit staging-topology.json path (fail-closed on digest/schema error)',
    '  --use-default-topology   Use built-in DEFAULT_STAGING_TOPOLOGY without reading the sync file',
    '  --workspace-dir <dir>    Parent directory containing all six aiapp-* repositories',
    '  --repo-dir <id>=<dir>    Override the directory for a single repository (repeatable)',
    '  --fail-on-drift          Exit 1 if any selected worker or repository verdict is drifted',
    '  --require-aligned        Exit 1 if any selected worker or repository verdict is not aligned',
    '  --help, -h               Show this help text',
    '',
  ].join('\n');
}

const isDirectCli =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  try {
    requireStagingConfig();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      process.stdout.write(usageText());
      process.exit(0);
    }
    const report = auditSixRepoStaging(cli);
    if (cli.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatTextReport(report));
    }
    if (shouldFailAuditReport(report, cli)) {
      process.exit(1);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`audit-6repo-staging failed: ${message}\n`);
    process.exit(1);
  }
}
