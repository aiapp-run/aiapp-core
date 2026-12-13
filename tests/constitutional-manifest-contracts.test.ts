import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { parseJsonText } from '../src/build/repro-json.js';
import {
  ContractError,
  MAX_ALLOWED_EGRESS,
  MAX_REQUIRED_SERVICES,
  canonicalJson,
  digestOfJson,
  parseAppDeclaration,
  parseCompositionLock,
  parseDshDualNamespacePackage,
  parsePluginManifest,
} from '../src/contracts/index.js';

function makeMinimalLock(appOverrides?: Record<string, unknown>, serviceRefs?: unknown[]) {
  return {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: {
      id: 'sample-app',
      environment: 'local',
      domains: ['http://127.0.0.1:8787'],
      ...appOverrides,
    },
    plugins: [
      {
        id: 'sample-plugin',
        version: '1.0.0',
        source: { kind: 'local' },
        selectedExports: ['shell'],
      },
    ],
    hostInterfaceVersion: null,
    artifacts: [
      {
        role: 'shell-source',
        digest: `sha256:${'a'.repeat(64)}`,
        mediaType: 'text/html',
        byteSize: 12,
      },
      {
        role: 'index-html',
        digest: `sha256:${'b'.repeat(64)}`,
        mediaType: 'text/html',
        byteSize: 24,
      },
    ],
    ...(serviceRefs !== undefined ? { serviceRefs } : {}),
  };
}

test('parses valid render, executionTarget, allowedEgress, requiredServices, and sideEffect across contracts', () => {
  const plugin = parsePluginManifest({
    schemaVersion: 1,
    id: '@acme/widget-pack',
    version: '1.2.3',
    requiredServices: ['media', 'auth-core'],
    allowedEgress: ['https://cdn.example.com', 'http://127.0.0.1:8787'],
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
      widget: {
        kind: 'view',
        entry: './widget.tsx',
        requiredServices: ['media'],
        allowedEgress: ['https://api.example.com'],
      },
      api: {
        kind: 'host',
        entry: './host.ts',
        interfaceVersion: 1,
        sideEffect: 'write',
        requiredServices: ['auth-core'],
      },
    },
  });

  expect(plugin.requiredServices).toEqual(['media', 'auth-core']);
  expect(plugin.allowedEgress).toEqual(['https://cdn.example.com', 'http://127.0.0.1:8787']);
  expect(plugin.exports.api?.sideEffect).toBe('write');
  expect(plugin.exports.widget?.requiredServices).toEqual(['media']);
  expect(plugin.exports.widget?.allowedEgress).toEqual(['https://api.example.com']);

  const app = parseAppDeclaration({
    schemaVersion: 1,
    id: 'sample-app',
    name: 'Sample App',
    environment: 'local',
    domains: ['http://127.0.0.1:8787'],
    render: 'ssr',
    executionTarget: 'stateful-worker',
    allowedEgress: ['https://api.example.com'],
    requiredServices: ['media'],
    plugins: [{ id: '@acme/widget-pack', version: '1.2.3', exports: ['shell', 'widget', 'api'] }],
    serviceRefs: [
      {
        alias: 'media',
        providerAppId: 'media-app',
        exportName: 'host',
        interfaceVersion: 1,
        scopes: ['media:write'],
        sideEffect: 'billing',
      },
    ],
  });

  expect(app.render).toBe('ssr');
  expect(app.executionTarget).toBe('stateful-worker');
  expect(app.allowedEgress).toEqual(['https://api.example.com']);
  expect(app.requiredServices).toEqual(['media']);
  expect(app.serviceRefs?.[0]?.sideEffect).toBe('billing');

  const lock = parseCompositionLock(
    makeMinimalLock(
      {
        render: 'ssr',
        executionTarget: 'external-sandbox',
        allowedEgress: ['https://api.example.com'],
      },
      [
        {
          alias: 'media',
          providerAppId: 'media-app',
          exportName: 'host',
          interfaceVersion: 1,
          sideEffect: 'destructive',
        },
      ],
    ),
  );

  expect(lock.app.render).toBe('ssr');
  expect(lock.app.executionTarget).toBe('external-sandbox');
  expect(lock.app.allowedEgress).toEqual(['https://api.example.com']);
  expect(lock.serviceRefs?.[0]?.sideEffect).toBe('destructive');
});

test('parses #aiapp namespace fields and propagates requiredServices and allowedEgress to derived manifest', () => {
  const parsed = parseDshDualNamespacePackage({
    name: '@acme/ssr-shell',
    version: '0.2.0',
    aiapp: {
      phase: 'build',
      render: 'ssr',
      executionTarget: 'stateful-worker',
      allowedEgress: ['https://assets.example.com'],
      requiredServices: ['identity'],
      staticHtml: true,
      exports: {
        shell: { kind: 'shell', entry: './shell.html' },
      },
    },
  });

  expect(parsed.aiapp?.render).toBe('ssr');
  expect(parsed.aiapp?.executionTarget).toBe('stateful-worker');
  expect(parsed.manifest?.allowedEgress).toEqual(['https://assets.example.com']);
  expect(parsed.manifest?.requiredServices).toEqual(['identity']);
});

test('fails closed on invalid values, wrong export kinds, non-canonical egress, duplicates, bounds, and #dsh smuggling', () => {
  // Invalid render / executionTarget / sideEffect
  expect(() =>
    parseAppDeclaration({
      schemaVersion: 1,
      id: 'bad-render',
      name: 'Bad Render',
      environment: 'local',
      domains: ['http://127.0.0.1:8787'],
      render: 'csr',
      plugins: [{ id: 'sample-plugin', version: '1.0.0', exports: ['shell'] }],
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppDeclaration({
      schemaVersion: 1,
      id: 'bad-target',
      name: 'Bad Target',
      environment: 'local',
      domains: ['http://127.0.0.1:8787'],
      executionTarget: 'docker-root',
      plugins: [{ id: 'sample-plugin', version: '1.0.0', exports: ['shell'] }],
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppDeclaration({
      schemaVersion: 1,
      id: 'bad-side-effect',
      name: 'Bad SideEffect',
      environment: 'local',
      domains: ['http://127.0.0.1:8787'],
      plugins: [{ id: 'sample-plugin', version: '1.0.0', exports: ['shell'] }],
      serviceRefs: [
        {
          alias: 'svc',
          providerAppId: 'provider-app',
          exportName: 'host',
          interfaceVersion: 1,
          sideEffect: 'admin',
        },
      ],
    }),
  ).toThrow(ContractError);

  // sideEffect on non-host export
  for (const kind of ['shell', 'public-detail', 'client', 'view', 'library']) {
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-export-side-effect',
        version: '1.0.0',
        exports: {
          main: { kind, entry: './entry.js', sideEffect: 'read' },
        },
      }),
    ).toThrow(ContractError);
  }

  // requiredServices / allowedEgress on static HTML exports
  for (const kind of ['shell', 'public-detail']) {
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-static-req',
        version: '1.0.0',
        exports: {
          page: { kind, entry: './page.html', requiredServices: ['svc'] },
        },
      }),
    ).toThrow(ContractError);

    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-static-egress',
        version: '1.0.0',
        exports: {
          page: { kind, entry: './page.html', allowedEgress: ['https://example.com'] },
        },
      }),
    ).toThrow(ContractError);
  }

  // Non-canonical allowedEgress, duplicates, and > MAX_ALLOWED_EGRESS
  const badOrigins = [
    'https://example.com/',
    'https://EXAMPLE.COM',
    'https://example.com:443',
    'ftp://example.com',
    'https://user:pass@example.com',
    ' https://example.com',
    'https://example.com ',
  ];
  for (const origin of badOrigins) {
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-egress',
        version: '1.0.0',
        allowedEgress: [origin],
        exports: { shell: { kind: 'shell', entry: './shell.html' } },
      }),
    ).toThrow(ContractError);
  }

  expect(() =>
    parsePluginManifest({
      schemaVersion: 1,
      id: 'dup-egress',
      version: '1.0.0',
      allowedEgress: ['https://example.com', 'https://example.com'],
      exports: { shell: { kind: 'shell', entry: './shell.html' } },
    }),
  ).toThrow(ContractError);

  expect(() =>
    parsePluginManifest({
      schemaVersion: 1,
      id: 'too-many-egress',
      version: '1.0.0',
      allowedEgress: Array.from(
        { length: MAX_ALLOWED_EGRESS + 1 },
        (_, i) => `https://e${i}.example.com`,
      ),
      exports: { shell: { kind: 'shell', entry: './shell.html' } },
    }),
  ).toThrow(ContractError);

  // Invalid requiredServices alias patterns, duplicates, > MAX_REQUIRED_SERVICES
  for (const badAlias of ['', 'BadAlias', '1svc', 'svc with space', 'svc/path']) {
    expect(() =>
      parsePluginManifest({
        schemaVersion: 1,
        id: 'bad-alias',
        version: '1.0.0',
        requiredServices: [badAlias],
        exports: { shell: { kind: 'shell', entry: './shell.html' } },
      }),
    ).toThrow(ContractError);
  }

  expect(() =>
    parsePluginManifest({
      schemaVersion: 1,
      id: 'dup-alias',
      version: '1.0.0',
      requiredServices: ['media', 'media'],
      exports: { shell: { kind: 'shell', entry: './shell.html' } },
    }),
  ).toThrow(ContractError);

  expect(() =>
    parsePluginManifest({
      schemaVersion: 1,
      id: 'too-many-services',
      version: '1.0.0',
      requiredServices: Array.from({ length: MAX_REQUIRED_SERVICES + 1 }, (_, i) => `svc-${i}`),
      exports: { shell: { kind: 'shell', entry: './shell.html' } },
    }),
  ).toThrow(ContractError);

  // render / executionTarget smuggled into #dsh
  expect(() =>
    parseDshDualNamespacePackage({
      name: '@acme/smuggled-dsh',
      version: '1.0.0',
      dsh: {
        manifestVersion: 1,
        render: 'ssr',
      },
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseDshDualNamespacePackage({
      name: '@acme/smuggled-target',
      version: '1.0.0',
      dsh: {
        manifestVersion: 1,
        executionTarget: 'stateful-worker',
      },
    }),
  ).toThrow(ContractError);

  // Unbound requiredServices in parseAppDeclaration
  expect(() =>
    parseAppDeclaration({
      schemaVersion: 1,
      id: 'unbound-app',
      name: 'Unbound App',
      environment: 'local',
      domains: ['http://127.0.0.1:8787'],
      requiredServices: ['media'],
      plugins: [{ id: 'sample-plugin', version: '1.0.0', exports: ['shell'] }],
    }),
  ).toThrow(ContractError);
});

test('buildApp enforces requiredServices binding, locks optional fields, and preserves byte-identical legacy lock digests', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'core-const-manifest-'));
  try {
    const pluginDir = join(scratch, 'plugin');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'shell.html'), '<!doctype html><html><body>hello</body></html>\n');
    writeFileSync(join(pluginDir, 'client.ts'), 'export const mounted = true;\n');

    const baseManifest = {
      schemaVersion: 1,
      id: 'hello-plugin',
      version: '1.0.0',
      exports: {
        shell: { kind: 'shell', entry: './shell.html' },
        client: { kind: 'client', entry: './client.ts', requiredServices: ['media'] },
      },
    };
    writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(baseManifest, null, 2));

    // 1. Fails closed when plugin export declares requiredServices: ['media'] without binding in serviceRefs
    const unboundAppPath = join(scratch, 'unbound.app.json');
    writeFileSync(
      unboundAppPath,
      JSON.stringify({
        schemaVersion: 1,
        id: 'unbound-build',
        name: 'Unbound Build',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        plugins: [{ id: 'hello-plugin', version: '1.0.0', exports: ['shell', 'client'] }],
      }),
    );

    await expect(
      buildApp({
        appJsonPath: unboundAppPath,
        workDir: join(scratch, 'work-unbound'),
        pluginDirs: { 'hello-plugin': pluginDir },
      }),
    ).rejects.toThrow(ContractError);

    // 2. Succeeds when bound and locks render, executionTarget, allowedEgress, and serviceRefs[].sideEffect
    const boundAppPath = join(scratch, 'bound.app.json');
    writeFileSync(
      boundAppPath,
      JSON.stringify({
        schemaVersion: 1,
        id: 'bound-build',
        name: 'Bound Build',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        render: 'ssr',
        executionTarget: 'stateful-worker',
        allowedEgress: ['https://cdn.example.com'],
        plugins: [{ id: 'hello-plugin', version: '1.0.0', exports: ['shell', 'client'] }],
        serviceRefs: [
          {
            alias: 'media',
            providerAppId: 'media-provider',
            exportName: 'host',
            interfaceVersion: 1,
            scopes: ['media:read'],
            sideEffect: 'read',
          },
        ],
      }),
    );

    const boundRes = await buildApp({
      appJsonPath: boundAppPath,
      workDir: join(scratch, 'work-bound'),
      pluginDirs: { 'hello-plugin': pluginDir },
    });
    expect(boundRes.lock.app.render).toBe('ssr');
    expect(boundRes.lock.app.executionTarget).toBe('stateful-worker');
    expect(boundRes.lock.app.allowedEgress).toEqual(['https://cdn.example.com']);
    expect(boundRes.lock.serviceRefs?.[0]?.sideEffect).toBe('read');

    // 3. Backward compatibility: omitting all 5 new optional fields yields byte-identical legacy lock JSON and digest
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'hello-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          client: { kind: 'client', entry: './client.ts' },
        },
      }),
    );
    const legacyAppPath = join(scratch, 'legacy.app.json');
    writeFileSync(
      legacyAppPath,
      JSON.stringify({
        schemaVersion: 1,
        id: 'legacy-build',
        name: 'Legacy Build',
        environment: 'local',
        domains: ['http://127.0.0.1:8787'],
        plugins: [{ id: 'hello-plugin', version: '1.0.0', exports: ['shell', 'client'] }],
      }),
    );

    const legacyWorkDir = join(scratch, 'work-legacy');
    const legacyRes = await buildApp({
      appJsonPath: legacyAppPath,
      workDir: legacyWorkDir,
      pluginDirs: { 'hello-plugin': pluginDir },
    });

    expect(Object.keys(legacyRes.lock.app).sort()).toEqual(['domains', 'environment', 'id']);
    const legacyExpectedShape = {
      schemaVersion: legacyRes.lock.schemaVersion,
      kernel: legacyRes.lock.kernel,
      app: {
        id: legacyRes.lock.app.id,
        environment: legacyRes.lock.app.environment,
        domains: legacyRes.lock.app.domains,
      },
      plugins: legacyRes.lock.plugins,
      hostInterfaceVersion: legacyRes.lock.hostInterfaceVersion,
      artifacts: legacyRes.lock.artifacts,
      exportDeps: legacyRes.lock.exportDeps,
    };
    expect(canonicalJson(legacyRes.lock)).toBe(canonicalJson(legacyExpectedShape));
    expect(digestOfJson(legacyRes.lock)).toBe(digestOfJson(legacyExpectedShape));
    const lockOnDisk = parseJsonText(
      readFileSync(join(legacyRes.workDir, 'lock.json'), 'utf8'),
      'lock.json',
      'composition lock',
    );
    expect(digestOfJson(lockOnDisk)).toBe(legacyRes.releaseId);

    // 4. Manifest-level requiredServices fails closed when unbound
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'hello-plugin',
        version: '1.0.0',
        requiredServices: ['billing-svc'],
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          client: { kind: 'client', entry: './client.ts' },
        },
      }),
    );
    await expect(
      buildApp({
        appJsonPath: legacyAppPath,
        workDir: join(scratch, 'work-manifest-req-fail'),
        pluginDirs: { 'hello-plugin': pluginDir },
      }),
    ).rejects.toThrow(ContractError);

    // 5. Unselected export's requiredServices does not fail buildApp
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'hello-plugin',
        version: '1.0.0',
        exports: {
          shell: { kind: 'shell', entry: './shell.html' },
          client: { kind: 'client', entry: './client.ts' },
          unused: { kind: 'view', entry: './client.ts', requiredServices: ['unselected-svc'] },
        },
      }),
    );
    const unselectedOk = await buildApp({
      appJsonPath: legacyAppPath,
      workDir: join(scratch, 'work-unselected-ok'),
      pluginDirs: { 'hello-plugin': pluginDir },
    });
    expect(unselectedOk.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
