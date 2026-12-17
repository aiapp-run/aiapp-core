#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeJson } from './safe-json.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const PLACEHOLDER_UUID = '00000000-0000-0000-0000-000000000000';
const PLACEHOLDER_KV_HEX = '00000000000000000000000000000000';
const PLACEHOLDER_PREFIX = 'placeholder-';
const ALLOWED_ENVS = new Set(['staging', 'production']);
const ALLOWED_PRESETS = new Set(['official', 'self-host']);
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function stripJsoncComments(source) {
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
  return out.replace(/,\s*([}\]])/g, '$1');
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function resolveDefaultAuthIssuer({ preset, env, domain, authIssuer }) {
  if (typeof authIssuer === 'string' && authIssuer.trim().length > 0) {
    return new URL(authIssuer.trim()).origin;
  }
  if (preset === 'self-host') {
    if (typeof domain !== 'string' || !DOMAIN_RE.test(domain.trim())) {
      throw new Error('--domain <root-domain> is required when --preset self-host is selected');
    }
    const prefix = env === 'staging' ? 'staging-auth' : 'auth';
    return `https://${prefix}.${domain.trim().toLowerCase()}`;
  }
  return env === 'staging' ? 'https://staging-auth.aiapp.run' : 'https://auth.domon.ai';
}

function rewriteSingleOriginForSelfHost(rawValue, { env, domain, authIssuer }) {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return rawValue;
  }
  const host = parsed.hostname.toLowerCase();
  const suffix = parsed.pathname === '/' ? '' : parsed.pathname;
  const subPrefix = env === 'staging' ? 'staging-' : '';
  if (host.includes('auth')) {
    return `${authIssuer}${suffix}`;
  }
  if (host.includes('store')) {
    return `https://${subPrefix}store.${domain}${suffix}`;
  }
  if (host.includes('git')) {
    return `https://${subPrefix}git.${domain}${suffix}`;
  }
  if (host.includes('comfy')) {
    return `https://${subPrefix}comfyui.${domain}${suffix}`;
  }
  if (host.includes('vivari')) {
    return `https://${subPrefix}vivari.${domain}${suffix}`;
  }
  if (host.includes('dsh')) {
    return `https://${subPrefix}dsh.${domain}${suffix}`;
  }
  if (host.includes('core')) {
    return `https://${subPrefix}core.${domain}${suffix}`;
  }
  if (host.includes('domon') || host === 'aiapp.run' || host.endsWith('.aiapp.run') || host.endsWith('.example.com') || host === 'example.com') {
    return `https://${subPrefix}app.${domain}${suffix}`;
  }
  return rawValue;
}

function rewriteSingleOriginForOfficial(rawValue, { env, authIssuer }) {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return rawValue;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'example.com' && !host.endsWith('.example.com')) {
    return rawValue;
  }
  const suffix = parsed.pathname === '/' ? '' : parsed.pathname;
  const subPrefix = env === 'staging' ? 'staging-' : '';
  if (host.includes('auth')) {
    return `${authIssuer}${suffix}`;
  }
  if (host.includes('store')) {
    return `https://${subPrefix}store.aiapp.run${suffix}`;
  }
  if (host.includes('git')) {
    return `https://${subPrefix}git.aiapp.run${suffix}`;
  }
  if (host.includes('comfy')) {
    return `https://${subPrefix}comfyui.aiapp.run${suffix}`;
  }
  if (host.includes('vivari')) {
    return `https://${subPrefix}vivari.aiapp.run${suffix}`;
  }
  if (host.includes('dsh')) {
    return `https://${subPrefix}dsh.aiapp.run${suffix}`;
  }
  if (host.includes('core')) {
    return `https://${subPrefix}core.aiapp.run${suffix}`;
  }
  return env === 'staging' ? `https://staging.domon.ai${suffix}` : `https://domon.ai${suffix}`;
}

export function renderPresetVars(vars, options) {
  const { preset, env, domain, authIssuer } = options;
  const resolvedAuthIssuer = resolveDefaultAuthIssuer({ preset, env, domain, authIssuer });
  const input = isPlainRecord(vars) ? vars : {};
  const out = {};

  for (const [key, rawVal] of Object.entries(input)) {
    if (typeof rawVal !== 'string') {
      out[key] = rawVal;
      continue;
    }
    if (preset === 'official') {
      if (key === 'AIAPP_AUTH_ISSUER' || key === 'DOMON_AUTH_ISSUER' || key === 'AUTH_ISSUER') {
        if (rawVal.trim().length > 0 || key === 'AIAPP_AUTH_ISSUER') {
          out[key] = resolvedAuthIssuer;
          continue;
        }
      }
      if (key === 'SSO_ISSUER' && rawVal.trim().length > 0) {
        const suffix = rawVal.includes('/api/auth') ? '/api/auth' : '';
        out[key] = `${resolvedAuthIssuer}${suffix}`;
        continue;
      }
      if (key === 'DSH_SSO_VERIFY_URL' && rawVal.trim().length > 0) {
        out[key] = `${resolvedAuthIssuer}/api/auth/get-session`;
        continue;
      }
      if (rawVal.includes(',')) {
        out[key] = rawVal
          .split(',')
          .map((part) => rewriteSingleOriginForOfficial(part, { env, authIssuer: resolvedAuthIssuer }))
          .join(',');
        continue;
      }
      out[key] = rewriteSingleOriginForOfficial(rawVal, { env, authIssuer: resolvedAuthIssuer });
      continue;
    }

    const normalizedDomain = domain.trim().toLowerCase();
    if (key === 'AIAPP_AUTH_ISSUER' || key === 'DOMON_AUTH_ISSUER' || key === 'AUTH_ISSUER') {
      out[key] = resolvedAuthIssuer;
      continue;
    }
    if (key === 'SSO_ISSUER') {
      const suffix = rawVal.includes('/api/auth') ? '/api/auth' : '';
      out[key] = `${resolvedAuthIssuer}${suffix}`;
      continue;
    }
    if (rawVal.includes(',')) {
      const rewritten = rawVal
        .split(',')
        .map((part) => rewriteSingleOriginForSelfHost(part, { env, domain: normalizedDomain, authIssuer: resolvedAuthIssuer }))
        .join(',');
      out[key] = rewritten;
      continue;
    }
    out[key] = rewriteSingleOriginForSelfHost(rawVal, {
      env,
      domain: normalizedDomain,
      authIssuer: resolvedAuthIssuer,
    });
  }

  return out;
}

export function isPlaceholderResourceId(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  return (
    trimmed.length === 0 ||
    trimmed === PLACEHOLDER_UUID ||
    trimmed === PLACEHOLDER_KV_HEX ||
    trimmed.startsWith(PLACEHOLDER_PREFIX) ||
    /^(?:YOUR|REPLACE_WITH)[_-]/i.test(trimmed)
  );
}

const PLACEHOLDER_VALUE_RE = `(?:${PLACEHOLDER_UUID}|${PLACEHOLDER_KV_HEX}|placeholder-[^"]*|REPLACE_WITH_[^"]*)`;

function findJsoncObjectSpan(source, keyName, fromIndex = 0, limitIndex = source.length) {
  const escaped = keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyRe = new RegExp(`"${escaped}"\\s*:\\s*\\{`);
  let inString = false;
  let escapedChar = false;
  let scanDepth = 0;
  let i = fromIndex;
  while (i < limitIndex) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      if (escapedChar) {
        escapedChar = false;
      } else if (ch === '\\') {
        escapedChar = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < limitIndex && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < limitIndex && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '{') {
      scanDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      scanDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (scanDepth === 1) {
        const slice = source.slice(i, limitIndex);
        const match = keyRe.exec(slice);
        if (match && match.index === 0) {
          const openBrace = i + match[0].length - 1;
          let depth = 0;
          let j = openBrace;
          let innerStr = false;
          let innerEsc = false;
          while (j < limitIndex) {
            const c = source[j];
            const n = source[j + 1];
            if (innerStr) {
              if (innerEsc) innerEsc = false;
              else if (c === '\\') innerEsc = true;
              else if (c === '"') innerStr = false;
              j += 1;
              continue;
            }
            if (c === '/' && n === '/') {
              j += 2;
              while (j < limitIndex && source[j] !== '\n') j += 1;
              continue;
            }
            if (c === '/' && n === '*') {
              j += 2;
              while (j < limitIndex && !(source[j] === '*' && source[j + 1] === '/')) j += 1;
              j += 2;
              continue;
            }
            if (c === '"') {
              innerStr = true;
            } else if (c === '{') {
              depth += 1;
            } else if (c === '}') {
              depth -= 1;
              if (depth === 0) {
                return { start: openBrace, end: j + 1 };
              }
            }
            j += 1;
          }
        }
      }
      inString = true;
      i += 1;
      continue;
    }
    i += 1;
  }
  return null;
}

function patchObjectBlockField(configText, anchorKey, anchorVal, targetKey, realId, regionStart = 0, regionEnd = configText.length) {
  const head = configText.slice(0, regionStart);
  const region = configText.slice(regionStart, regionEnd);
  const tail = configText.slice(regionEnd);

  const escapedAnchorKey = anchorKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedAnchorVal = anchorVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const anchorRe = new RegExp(`"${escapedAnchorKey}"\\s*:\\s*"${escapedAnchorVal}"`, 'g');
  const escapedTargetKey = targetKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetRe = new RegExp(`("${escapedTargetKey}"\\s*:\\s*")(${PLACEHOLDER_VALUE_RE})(")`, 'g');

  let out = region;
  let changed = false;
  let match;
  while ((match = anchorRe.exec(out)) !== null) {
    const startBrace = out.lastIndexOf('{', match.index);
    const endBrace = out.indexOf('}', match.index);
    if (startBrace === -1 || endBrace === -1 || endBrace < startBrace) continue;
    const block = out.slice(startBrace, endBrace + 1);
    const updatedBlock = block.replace(targetRe, (_m, prefix, _oldId, suffix) => {
      changed = true;
      return `${prefix}${realId}${suffix}`;
    });
    if (updatedBlock !== block) {
      out = out.slice(0, startBrace) + updatedBlock + out.slice(endBrace + 1);
      anchorRe.lastIndex = startBrace + updatedBlock.length;
    }
  }
  return { text: head + out + tail, changed };
}

function resolveTargetRanges(configText, env, hasNamedEnv) {
  const envSpan = findJsoncObjectSpan(configText, 'env');
  if (hasNamedEnv === true && typeof env === 'string') {
    if (!envSpan) return [];
    const targetSpan = findJsoncObjectSpan(configText, env, envSpan.start, envSpan.end);
    return targetSpan ? [[targetSpan.start, targetSpan.end]] : [];
  }
  if (hasNamedEnv === false && envSpan) {
    return [
      [0, envSpan.start],
      [envSpan.end, configText.length],
    ];
  }
  return [[0, configText.length]];
}

export function patchWranglerPlaceholderIds(configText, scoped = {}) {
  let nextText = configText;
  let changed = false;
  const patchedBindings = [];

  const applyScopedPatch = (anchorKey, anchorVal, targetKey, realId, label) => {
    const ranges = resolveTargetRanges(nextText, scoped.env, scoped.hasNamedEnv);
    for (let idx = 0; idx < ranges.length; idx += 1) {
      const updatedRanges = resolveTargetRanges(nextText, scoped.env, scoped.hasNamedEnv);
      if (idx >= updatedRanges.length) break;
      const [start, end] = updatedRanges[idx];
      const res = patchObjectBlockField(nextText, anchorKey, anchorVal, targetKey, realId, start, end);
      if (res.changed) {
        nextText = res.text;
        changed = true;
        patchedBindings.push(label);
      }
    }
  };

  const d1Map = isPlainRecord(scoped.d1ByDatabaseName) ? scoped.d1ByDatabaseName : {};
  for (const [dbName, realId] of Object.entries(d1Map)) {
    if (typeof realId !== 'string' || realId.trim().length === 0 || isPlaceholderResourceId(realId)) {
      continue;
    }
    applyScopedPatch('database_name', dbName, 'database_id', realId, `d1:${dbName}`);
  }

  const kvMap = isPlainRecord(scoped.kvByBinding) ? scoped.kvByBinding : {};
  for (const [bindingName, realId] of Object.entries(kvMap)) {
    if (typeof realId !== 'string' || realId.trim().length === 0 || isPlaceholderResourceId(realId)) {
      continue;
    }
    applyScopedPatch('binding', bindingName, 'id', realId, `kv:${bindingName}`);
  }

  return { text: nextText, changed, patchedBindings };
}

function detectVitePlugin(workerDir) {
  for (const candidate of ['vite.config.ts', 'vite.config.mjs', 'vite.config.js']) {
    const full = path.join(workerDir, candidate);
    if (existsSync(full)) {
      const content = readFileSync(full, 'utf8');
      if (content.includes('@cloudflare/vite-plugin')) {
        return true;
      }
    }
  }
  return false;
}

function detectBuildCommand(workerDir) {
  const pkgPath = path.join(workerDir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const pkg = parseSafeJson(readFileSync(pkgPath, 'utf8'));
  const scripts = isPlainRecord(pkg?.scripts) ? pkg.scripts : {};
  if (typeof scripts['worker:build'] === 'string') return 'pnpm run worker:build';
  if (typeof scripts.build === 'string') return 'pnpm run build';
  return null;
}

export function verifyViteRedirectedConfig(workerDir, expectedWorkerName, expectedBindings = {}) {
  const redirectPath = path.join(workerDir, '.wrangler', 'deploy', 'config.json');
  if (!existsSync(redirectPath)) {
    throw new Error(`Missing Vite deploy redirect config at ${redirectPath}. Run CLOUDFLARE_ENV=<env> build first.`);
  }
  const redirectObj = parseSafeJson(readFileSync(redirectPath, 'utf8'));
  if (!isPlainRecord(redirectObj) || typeof redirectObj.configPath !== 'string') {
    throw new Error(`Invalid .wrangler/deploy/config.json at ${redirectPath}`);
  }
  const targetConfigPath = path.resolve(path.dirname(redirectPath), redirectObj.configPath);
  if (!existsSync(targetConfigPath)) {
    throw new Error(`Redirected wrangler config does not exist: ${targetConfigPath}`);
  }
  const targetCfg = parseSafeJson(readFileSync(targetConfigPath, 'utf8'));
  if (!isPlainRecord(targetCfg)) {
    throw new Error(`Invalid JSON in redirected wrangler config: ${targetConfigPath}`);
  }
  if (targetCfg.name !== expectedWorkerName) {
    throw new Error(
      `Vite redirected config worker name mismatch: expected "${expectedWorkerName}", got "${String(targetCfg.name)}" in ${targetConfigPath}`,
    );
  }
  for (const expectedD1 of expectedBindings.d1 ?? []) {
    const found = Array.isArray(targetCfg.d1_databases)
      ? targetCfg.d1_databases.some((db) => db?.binding === expectedD1)
      : false;
    if (!found) {
      throw new Error(`Redirected config ${targetConfigPath} is missing D1 binding "${expectedD1}"`);
    }
  }
  for (const expectedR2 of expectedBindings.r2 ?? []) {
    const found = Array.isArray(targetCfg.r2_buckets)
      ? targetCfg.r2_buckets.some((bucket) => bucket?.binding === expectedR2)
      : false;
    if (!found) {
      throw new Error(`Redirected config ${targetConfigPath} is missing R2 binding "${expectedR2}"`);
    }
  }
  for (const expectedService of expectedBindings.services ?? []) {
    const bindingName = typeof expectedService === 'string' ? expectedService : expectedService.binding;
    const serviceName = typeof expectedService === 'string' ? undefined : expectedService.service;
    const matched = Array.isArray(targetCfg.services)
      ? targetCfg.services.find((svc) => svc?.binding === bindingName)
      : undefined;
    if (!matched) {
      throw new Error(`Redirected config ${targetConfigPath} is missing service binding "${bindingName}"`);
    }
    if (serviceName !== undefined && matched.service !== serviceName) {
      throw new Error(
        `Redirected config ${targetConfigPath} service binding "${bindingName}" expected "${serviceName}", got "${String(matched.service)}"`,
      );
    }
  }
  if (isPlainRecord(expectedBindings.vars)) {
    const targetVars = isPlainRecord(targetCfg.vars) ? targetCfg.vars : {};
    for (const [key, expectedVal] of Object.entries(expectedBindings.vars)) {
      if (targetVars[key] !== expectedVal) {
        throw new Error(
          `Redirected config ${targetConfigPath} var "${key}" expected "${expectedVal}", got "${String(targetVars[key])}"`,
        );
      }
    }
  }
  return {
    ok: true,
    redirectPath,
    targetConfigPath,
    workerName: targetCfg.name,
    targetEnvironment: targetCfg.targetEnvironment ?? null,
  };
}

export function resolveD1MigrationStrategy(workerDir, migrationsDir) {
  if (typeof migrationsDir !== 'string' || migrationsDir.trim().length === 0) {
    return { mode: 'runtime-auto', target: null };
  }
  const absDir = path.resolve(workerDir, migrationsDir);
  if (!existsSync(absDir)) {
    return { mode: 'runtime-auto', target: null };
  }
  const entries = readdirSync(absDir);
  const hasNumberedSql = entries.some((name) => /^\d+.*\.sql$/i.test(name));
  if (hasNumberedSql) {
    return { mode: 'wrangler-migrations', target: migrationsDir };
  }
  if (entries.includes('schema.sql')) {
    return { mode: 'schema-sql-execute', target: path.join(migrationsDir, 'schema.sql') };
  }
  return { mode: 'runtime-auto', target: null };
}

export function planWorkerDeploy(options = {}) {
  const workerDir = path.resolve(options.workerDir ?? process.cwd());
  const env = options.env ?? 'production';
  const preset = options.preset ?? 'official';
  const domain = options.domain;
  if (!ALLOWED_ENVS.has(env)) {
    throw new Error(`Invalid --env ${JSON.stringify(env)}: expected staging or production`);
  }
  if (!ALLOWED_PRESETS.has(preset)) {
    throw new Error(`Invalid --preset ${JSON.stringify(preset)}: expected official or self-host`);
  }

  const examplePath = path.join(workerDir, 'wrangler.jsonc.example');
  const localConfigPath = path.join(workerDir, 'wrangler.jsonc');
  const templatePath =
    preset === 'official'
      ? (existsSync(localConfigPath) ? localConfigPath : examplePath)
      : (existsSync(examplePath) ? examplePath : localConfigPath);
  if (!existsSync(templatePath)) {
    throw new Error(`Missing wrangler.jsonc.example (and wrangler.jsonc) in ${workerDir}`);
  }

  const rawCfg = parseSafeJson(stripJsoncComments(readFileSync(templatePath, 'utf8')));
  if (!isPlainRecord(rawCfg)) {
    throw new Error(`Invalid wrangler config in ${templatePath}`);
  }

  const envsObj = isPlainRecord(rawCfg.env) ? rawCfg.env : null;
  const hasNamedEnv = Boolean(envsObj && isPlainRecord(envsObj[env]));
  const envCfg = hasNamedEnv ? envsObj[env] : rawCfg;

  const workerName = typeof envCfg.name === 'string' ? envCfg.name : rawCfg.name;
  if (typeof workerName !== 'string' || workerName.length === 0) {
    throw new Error(`Could not resolve worker name for env=${env} in ${templatePath}`);
  }

  const authIssuer = resolveDefaultAuthIssuer({ preset, env, domain, authIssuer: options.authIssuer });
  const rawVars = isPlainRecord(envCfg.vars) ? envCfg.vars : {};
  const renderedVars = renderPresetVars(rawVars, { preset, env, domain, authIssuer });

  const d1 = (Array.isArray(envCfg.d1_databases) ? envCfg.d1_databases : []).map((db) => {
    const migrationsDir = db.migrations_dir ?? null;
    const strategy = resolveD1MigrationStrategy(workerDir, migrationsDir);
    return {
      binding: db.binding,
      databaseName: db.database_name,
      databaseId: db.database_id ?? PLACEHOLDER_UUID,
      needsProvision: isPlaceholderResourceId(db.database_id ?? PLACEHOLDER_UUID),
      migrationsDir,
      migrationStrategy: strategy.mode,
      migrationTarget: strategy.target,
    };
  });

  const r2 = (Array.isArray(envCfg.r2_buckets) ? envCfg.r2_buckets : []).map((bucket) => ({
    binding: bucket.binding,
    bucketName: bucket.bucket_name,
  }));

  const kv = (Array.isArray(envCfg.kv_namespaces) ? envCfg.kv_namespaces : []).map((ns) => ({
    binding: ns.binding,
    id: ns.id ?? PLACEHOLDER_UUID,
    needsProvision: isPlaceholderResourceId(ns.id ?? PLACEHOLDER_UUID),
  }));

  const secrets = Array.isArray(envCfg.secrets?.required)
    ? [...envCfg.secrets.required]
    : Array.isArray(rawCfg.secrets?.required)
      ? [...rawCfg.secrets.required]
      : [];

  const hasVitePlugin = detectVitePlugin(workerDir);
  const buildCmd = detectBuildCommand(workerDir);
  const deployEnvFlag = hasNamedEnv ? ` --env ${env}` : '';
  const dshSsoOverride =
    typeof renderedVars.DSH_SSO_VERIFY_URL === 'string' &&
    renderedVars.DSH_SSO_VERIFY_URL.length > 0 &&
    renderedVars.DSH_SSO_VERIFY_URL !== rawVars.DSH_SSO_VERIFY_URL
      ? ` --var DSH_SSO_VERIFY_URL:${renderedVars.DSH_SSO_VERIFY_URL}`
      : '';
  const buildAndDeploySteps = hasVitePlugin
    ? [
        `CLOUDFLARE_ENV=${env} ${buildCmd ?? 'pnpm exec vite build'}`,
        `verifyViteRedirectedConfig(${JSON.stringify(workerName)})`,
        'pnpm exec wrangler deploy',
      ]
    : [`pnpm exec wrangler deploy --config wrangler.jsonc${deployEnvFlag}${dshSsoOverride}`];

  return {
    workerDir,
    templatePath,
    localConfigPath,
    env,
    hasNamedEnv,
    preset,
    authIssuer,
    workerName,
    hasVitePlugin,
    buildCmd,
    buildAndDeploySteps,
    resources: { d1, r2, kv },
    secrets,
    vars: renderedVars,
  };
}

function runWranglerJson(workerDir, args) {
  const out = execFileSync('pnpm', ['exec', 'wrangler', ...args, '--json'], {
    cwd: workerDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseSafeJson(out);
}

function listR2Buckets(workerDir) {
  const out = execFileSync('pnpm', ['exec', 'wrangler', 'r2', 'bucket', 'list'], {
    cwd: workerDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return [...out.matchAll(/^name:\s+(\S+)\s*$/gm)].map((m) => m[1]);
}

export function parseD1TableCount(wranglerJson) {
  if (!Array.isArray(wranglerJson) || wranglerJson.length === 0) {
    throw new Error('Unexpected wrangler d1 execute --json response: expected non-empty array');
  }
  const first = wranglerJson[0];
  const row = Array.isArray(first?.results) ? first.results[0] : null;
  const cnt = row?.cnt;
  if (typeof cnt !== 'number' || !Number.isSafeInteger(cnt) || cnt < 0) {
    throw new Error(`Unexpected wrangler d1 table count value: ${JSON.stringify(cnt)}`);
  }
  return cnt;
}

function countRemoteD1UserTables(workerDir, databaseName, envArgs) {
  const parsed = runWranglerJson(workerDir, [
    'd1',
    'execute',
    databaseName,
    '--remote',
    '--command',
    "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    ...envArgs,
  ]);
  return parseD1TableCount(parsed);
}

export function applyWorkerDeploy(plan, options = {}) {
  if (options.dryRun !== false) {
    return { applied: false, plan };
  }

  execFileSync('pnpm', ['exec', 'wrangler', 'whoami'], {
    cwd: plan.workerDir,
    encoding: 'utf8',
    stdio: 'ignore',
  });

  if (!existsSync(plan.localConfigPath)) {
    writeFileSync(plan.localConfigPath, readFileSync(plan.templatePath, 'utf8'), 'utf8');
  }

  const d1ByDatabaseName = {};
  if (plan.resources.d1.length > 0) {
    const existingDbs = runWranglerJson(plan.workerDir, ['d1', 'list']);
    for (const db of plan.resources.d1) {
      let match = Array.isArray(existingDbs) ? existingDbs.find((item) => item?.name === db.databaseName) : null;
      if (!match) {
        match = runWranglerJson(plan.workerDir, ['d1', 'create', db.databaseName]);
      }
      const realId = match?.database_id ?? match?.uuid ?? match?.id;
      if (typeof realId === 'string' && realId.length > 0) {
        d1ByDatabaseName[db.databaseName] = realId;
      }
    }
  }

  const kvByBinding = {};
  if (plan.resources.kv.length > 0) {
    const existingKv = runWranglerJson(plan.workerDir, ['kv', 'namespace', 'list']);
    for (const ns of plan.resources.kv) {
      const title = `${plan.workerName}-${ns.binding}`;
      let match = Array.isArray(existingKv) ? existingKv.find((item) => item?.title === title) : null;
      if (!match) {
        match = runWranglerJson(plan.workerDir, ['kv', 'namespace', 'create', title]);
      }
      const realId = match?.id;
      if (typeof realId === 'string' && realId.length > 0) {
        kvByBinding[ns.binding] = realId;
      }
    }
  }

  if (plan.resources.r2.length > 0) {
    const existingBuckets = new Set(listR2Buckets(plan.workerDir));
    for (const bucket of plan.resources.r2) {
      if (!existingBuckets.has(bucket.bucketName)) {
        execFileSync('pnpm', ['exec', 'wrangler', 'r2', 'bucket', 'create', bucket.bucketName], {
          cwd: plan.workerDir,
          encoding: 'utf8',
          stdio: 'inherit',
        });
      }
    }
  }

  const currentCfgText = readFileSync(plan.localConfigPath, 'utf8');
  const patched = patchWranglerPlaceholderIds(currentCfgText, {
    env: plan.env,
    hasNamedEnv: plan.hasNamedEnv,
    d1ByDatabaseName,
    kvByBinding,
  });
  if (patched.changed) {
    writeFileSync(plan.localConfigPath, patched.text, 'utf8');
  }

  for (const db of plan.resources.d1) {
    const envArgs = plan.hasNamedEnv ? ['--env', plan.env] : [];
    if (db.migrationStrategy === 'wrangler-migrations' && db.migrationsDir) {
      execFileSync(
        'pnpm',
        ['exec', 'wrangler', 'd1', 'migrations', 'apply', db.databaseName, '--remote', ...envArgs],
        {
          cwd: plan.workerDir,
          encoding: 'utf8',
          stdio: 'inherit',
        },
      );
    } else if (db.migrationStrategy === 'schema-sql-execute' && db.migrationTarget) {
      const existingTables = countRemoteD1UserTables(plan.workerDir, db.databaseName, envArgs);
      if (existingTables === 0) {
        execFileSync(
          'pnpm',
          ['exec', 'wrangler', 'd1', 'execute', db.databaseName, '--remote', '--file', db.migrationTarget, ...envArgs],
          {
            cwd: plan.workerDir,
            encoding: 'utf8',
            stdio: 'inherit',
          },
        );
      }
    }
  }

  return {
    applied: true,
    patchedConfig: patched.changed,
    plan,
  };
}

function parseCliArgs(argv) {
  const opts = {
    env: 'production',
    preset: 'official',
    dryRun: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--worker-dir' && i + 1 < argv.length) {
      opts.workerDir = argv[++i];
    } else if (arg === '--env' && i + 1 < argv.length) {
      opts.env = argv[++i];
    } else if (arg === '--preset' && i + 1 < argv.length) {
      opts.preset = argv[++i];
    } else if (arg === '--domain' && i + 1 < argv.length) {
      opts.domain = argv[++i];
    } else if (arg === '--auth-issuer' && i + 1 < argv.length) {
      opts.authIssuer = argv[++i];
    } else if (arg === '--out-config' && i + 1 < argv.length) {
      opts.outConfig = argv[++i];
    } else if (arg === '--apply') {
      opts.dryRun = false;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const plan = planWorkerDeploy(opts);
  if (opts.outConfig) {
    const outPath = path.resolve(opts.outConfig);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  }
  const result = applyWorkerDeploy(plan, { dryRun: opts.dryRun });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[setup:deploy] worker=${plan.workerName} env=${plan.env} preset=${plan.preset} dryRun=${String(opts.dryRun)} steps=${plan.buildAndDeploySteps.join(' -> ')}\n`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`setup:deploy failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
