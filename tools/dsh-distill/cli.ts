/**
 * CLI for deterministic DSH minimal kernel & upstream storage distillation.
 *
 * Usage:
 *   tsx tools/dsh-distill/cli.ts distill --version 0.2.2-rc.4 [--git-dir <path>] [--out <dir>]
 *   tsx tools/dsh-distill/cli.ts distill-npm --version 0.4.0-alpha.2 [--out <dir>] [--package-root <dir>] [--update-sources true]
 *   tsx tools/dsh-distill/cli.ts verify --version 0.2.2-rc.4 [--dir <dir>]
 *   tsx tools/dsh-distill/cli.ts dual-build --version 0.2.2-rc.4 [--git-dir <path>]
 *   tsx tools/dsh-distill/cli.ts probe --git-dir <path> --tag dsh-v0.2.2-rc.5
 */
import {
  distillFromNpmPackages,
  distillRelease,
  dualBuildVerify,
  probeUpstreamTag,
  verifyDistilledDirectory,
} from './index.js';

function usage(): never {
  console.error(
    'usage:\n' +
      '  tsx tools/dsh-distill/cli.ts distill --version <ver> [--git-dir <path>] [--out <dir>] [--vendor-input <dir>]\n' +
      '  tsx tools/dsh-distill/cli.ts distill-npm --version <ver> [--out <dir>] [--package-root <dir>] [--update-sources true]\n' +
      '  tsx tools/dsh-distill/cli.ts verify --version <ver> [--dir <dir>]\n' +
      '  tsx tools/dsh-distill/cli.ts dual-build --version <ver> [--git-dir <path>] [--vendor-input <dir>]\n' +
      '  tsx tools/dsh-distill/cli.ts probe --git-dir <path> --tag <tag>',
  );
  process.exit(2);
}

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (!key.startsWith('--')) usage();
    const val = args[++i];
    if (!val) usage();
    out[key.slice(2)] = val;
  }
  return out;
}

function main(): void {
  const rawArgs = process.argv.slice(2);
  const [command, ...rest] = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
  if (!command) usage();
  const flags = parseFlags(rest);

  if (command === 'distill') {
    const version = flags['version'];
    if (!version) usage();
    const res = distillRelease({
      version,
      gitDir: flags['git-dir'],
      outDir: flags['out'],
      vendorInputDir: flags['vendor-input'],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'distill-npm') {
    const version = flags['version'];
    if (!version) usage();
    const res = distillFromNpmPackages({
      version,
      outDir: flags['out'],
      packageRootDir: flags['package-root'],
      updateSources: flags['update-sources'] === 'true',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'verify') {
    const version = flags['version'];
    if (!version) usage();
    const res = verifyDistilledDirectory({ version, dir: flags['dir'] });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'dual-build') {
    const version = flags['version'];
    if (!version) usage();
    const res = dualBuildVerify({
      version,
      gitDir: flags['git-dir'],
      vendorInputDir: flags['vendor-input'],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'probe') {
    const gitDir = flags['git-dir'];
    const tag = flags['tag'];
    if (!gitDir || !tag) usage();
    const res = probeUpstreamTag({ gitDir, tag });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  usage();
}

try {
  main();
} catch (err: unknown) {
  console.error(`dsh-distill failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
