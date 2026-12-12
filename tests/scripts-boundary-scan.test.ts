import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, test } from '@playwright/test';
import { createSourceFile, isIdentifier, isPropertyAccessExpression, ScriptTarget } from 'typescript';
import type { Node, SourceFile } from 'typescript';

import {
  ResponseTooLargeError,
  SAFE_JSON_MAX_DEPTH,
  UnsafeJsonError,
  discardResponseBody,
  parseDecimalInt,
  parseSafeJson,
  readBoundedResponseText,
} from '../scripts/safe-json.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SAFE_JSON_FILE = 'safe-json.mjs';

interface ForbiddenPattern {
  readonly re: RegExp;
  readonly label: string;
  readonly allowedFile?: string;
}

const FORBIDDEN_PATTERNS: readonly ForbiddenPattern[] = [
  { re: /\bas\s+any\b|\bas\s+unknown\s+as\b/, label: 'unsafe cast' },
  { re: /@ts-ignore|@ts-expect-error/, label: '@ts-ignore / @ts-expect-error' },
  { re: /\bNumber\.isInteger\s*\(/, label: 'Number.isInteger( (use Number.isSafeInteger()' },
  { re: /\bnew\s+TextDecoder\s*\((?![^)]*\bfatal\s*:\s*true\b)/, label: 'non-fatal new TextDecoder(' },
  { re: /\bJSON\.parse\s*\(/, label: 'bare JSON.parse( (use parseSafeJson)', allowedFile: SAFE_JSON_FILE },
  { re: /\.(?:text|json)\s*\(\s*\)/, label: 'unbounded .text() / .json() (use readBoundedResponseText)' },
  { re: /\bshell\s*:\s*true\b/, label: 'shell: true (use argv array without shell)' },
  { re: /\bexecSync\s*\(/, label: 'execSync( (use execFileSync / spawnSync with argv)' },
  { re: /\bMath\.random\s*\(/, label: 'Math.random( (use node:crypto CSPRNG)' },
];

function productionScripts(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:[cm]?js|[cm]?ts)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

function scanViolations(root: string): { readonly fileCount: number; readonly violations: readonly string[] } {
  const violations: string[] = [];
  const files = [
    ...productionScripts(join(root, 'scripts')),
    ...productionScripts(join(root, 'hosts', 'tauri', 'scripts')),
  ];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    for (const { re, label, allowedFile } of FORBIDDEN_PATTERNS) {
      if (allowedFile !== undefined && basename(file) === allowedFile) continue;
      lines.forEach((line, index) => {
        if (re.test(line)) violations.push(`${label}: ${relative(root, file)}:${index + 1}: ${line.trim()}`);
      });
    }
  }
  return { fileCount: files.length, violations };
}

function nested(depth: number): string {
  return '['.repeat(depth) + ']'.repeat(depth);
}

function productionSourcesUnder(dir: string): string[] {
  let entries: readonly Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productionSourcesUnder(child));
    else if (/\.(?:[cm]?[jt]s)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) out.push(child);
  }
  return out;
}

function bareJsonParseLines(source: SourceFile): readonly number[] {
  const lines: number[] = [];
  const visit = (node: Node): void => {
    if (
      isPropertyAccessExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === 'JSON' &&
      node.name.text === 'parse'
    ) {
      lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return lines;
}

function bareJsonParseScan(
  root: string,
  srcDirs: readonly string[],
): { readonly fileCount: number; readonly violations: readonly string[] } {
  const violations: string[] = [];
  let fileCount = 0;
  for (const dir of srcDirs) {
    for (const file of productionSourcesUnder(join(root, dir))) {
      fileCount += 1;
      const source = createSourceFile(file, readFileSync(file, 'utf8'), ScriptTarget.Latest);
      for (const line of bareJsonParseLines(source)) {
        violations.push(`bare JSON.parse( (use parseSafeJson): ${relative(root, file)}:${String(line)}`);
      }
    }
  }
  return { fileCount, violations };
}

test.describe('scripts/ boundary: zero-allowlist structural scan and safe input behavior', () => {
  test('scripts/ production sources carry zero unsafe casts, Number.isInteger(, non-fatal TextDecoder, bare JSON.parse(, or unbounded .text()/.json()', () => {
    const { fileCount, violations } = scanViolations(REPO_ROOT);
    expect(fileCount).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  test('the scripts scan fails closed on fixtures and exempts only scripts/safe-json.mjs and test files', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'scripts-boundary-scan-'));
    try {
      mkdirSync(join(fixtureRoot, 'scripts'), { recursive: true });
      writeFileSync(
        join(fixtureRoot, 'scripts', 'bad.mjs'),
        [
          'export const a = (v) => Number.isInteger(v);',
          'export const b = new TextDecoder().decode(new Uint8Array());',
          'export const c = JSON.parse("{}");',
          'export const d = async (r) => r.text();',
          'export const e = async (r) => r.json();',
          'export const f = 1 as any;',
          '// @ts-ignore',
          'export const g = { shell: true };',
          'export const h = () => execSync("echo 1");',
          'export const i = () => Math.random();',
        ].join('\n'),
      );
      writeFileSync(join(fixtureRoot, 'scripts', SAFE_JSON_FILE), 'export const p = (t) => JSON.parse(t);\n');
      writeFileSync(join(fixtureRoot, 'scripts', 'bad.test.mjs'), 'export const t = JSON.parse("{}");\n');
      writeFileSync(join(fixtureRoot, 'scripts', 'good.mjs'), "export const d = new TextDecoder('utf-8', { fatal: true });\n");
      const { violations } = scanViolations(fixtureRoot);
      expect(violations).toHaveLength(10);
      expect(violations.every((entry) => entry.includes('bad.mjs'))).toBe(true);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test('src/control and src/runtime production sources carry zero bare JSON.parse( calls', () => {
    const { fileCount, violations } = bareJsonParseScan(REPO_ROOT, ['src/control', 'src/runtime']);
    expect(fileCount).toBeGreaterThan(40);
    expect(violations).toEqual([]);
  });

  test('the src scan fails closed on a real JSON.parse( call and stays silent for comment- and string-only mentions', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'src-boundary-scan-'));
    try {
      mkdirSync(join(fixtureRoot, 'src', 'control'), { recursive: true });
      writeFileSync(
        join(fixtureRoot, 'src', 'control', 'mixed.ts'),
        [
          'const real = JSON.parse("{}");',
          '// mentions JSON.parse( in prose',
          'const noted = "JSON.parse( inside a string";',
          'export const ok = real;',
        ].join('\n'),
      );
      writeFileSync(join(fixtureRoot, 'src', 'control', 'mixed.test.ts'), 'const t = JSON.parse("{}");\n');
      const { fileCount, violations } = bareJsonParseScan(fixtureRoot, ['src/control']);
      expect(fileCount).toBe(1);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('mixed.ts:1');
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test('parseSafeJson refuses prototype-pollution keys at any nesting and enforces the iterative depth ceiling', () => {
    expect(parseSafeJson('{"a":[{"b":1}]}')).toEqual({ a: [{ b: 1 }] });
    for (const raw of ['{"__proto__":{"x":1}}', '{"a":{"constructor":{}}}', '[{"ok":1},{"deep":{"prototype":true}}]']) {
      expect(() => parseSafeJson(raw)).toThrow(UnsafeJsonError);
    }
    expect(() => parseSafeJson(nested(SAFE_JSON_MAX_DEPTH))).not.toThrow();
    expect(() => parseSafeJson(nested(SAFE_JSON_MAX_DEPTH + 1))).toThrow(UnsafeJsonError);
    expect(() => parseSafeJson('{')).toThrow(SyntaxError);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  test('readBoundedResponseText caps oversized bodies, rejects invalid UTF-8, and discardResponseBody cancels the stream', async () => {
    expect(await readBoundedResponseText(new Response('hello'), 16)).toBe('hello');
    expect(await readBoundedResponseText({ body: null }, 16)).toBe('');
    await expect(readBoundedResponseText(new Response('x'.repeat(64)), 16)).rejects.toBeInstanceOf(ResponseTooLargeError);
    await expect(readBoundedResponseText(new Response(new Uint8Array([0xc3, 0x28])), 16)).rejects.toBeInstanceOf(TypeError);

    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        cancelled = true;
      },
    });
    await discardResponseBody(new Response(stream));
    expect(cancelled).toBe(true);
  });

  test('parseDecimalInt accepts only plain decimal safe integers', () => {
    expect(parseDecimalInt('15000')).toBe(15000);
    expect(parseDecimalInt(' 80 ')).toBe(80);
    for (const raw of ['', '  ', '0x10', '1e2', '-1', '1.5', '10abc', '9007199254740993', undefined, 15000]) {
      expect(Number.isNaN(parseDecimalInt(raw))).toBe(true);
    }
  });

  test('staging-smoke-check CLI refuses hex, scientific, and trailing-garbage --timeout-ms and --concurrency values that Number() used to accept', async () => {
    const moduleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'staging-smoke-check.mjs')).href;
    const { parseSmokeCliArgs } = await import(moduleUrl);
    for (const flag of ['--timeout-ms', '--concurrency']) {
      for (const value of ['0x10', '1e2', '10abc', '0', '-5', '1.5']) {
        expect(() => parseSmokeCliArgs([flag, value]), `${flag} ${value}`).toThrow(/requires a positive integer/);
      }
    }
    expect(parseSmokeCliArgs(['--timeout-ms', '15000']).timeoutMs).toBe(15000);
    expect(parseSmokeCliArgs(['--concurrency', '4']).concurrency).toBe(4);
  });
});
