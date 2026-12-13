import { expect, test } from '@playwright/test';

import { ContractError, parseAppPackageAiappManifest } from '../src/contracts/index.js';

test('parseAppPackageAiappManifest accepts minimal and full Constitution §3.1 manifests', () => {
  const minimal = parseAppPackageAiappManifest({
    schemaVersion: 1,
    id: 'demo-app',
    render: 'static',
    executionTarget: 'shared-isolate',
  });
  expect(minimal).toEqual({
    schemaVersion: 1,
    id: 'demo-app',
    render: 'static',
    executionTarget: 'shared-isolate',
  });

  const full = parseAppPackageAiappManifest({
    schemaVersion: 1,
    id: 'aiapp-gitcell',
    render: 'ssr',
    executionTarget: 'stateful-worker',
    allowedEgress: ['https://api.example.com'],
    requiredServices: ['billing'],
    devProfile: false,
    services: {
      gitcell: {
        providerAppId: 'aiapp-gitcell',
        exportName: 'gitcell',
        interfaceVersion: 1,
        sideEffect: 'write',
        operations: {
          gitcellGetHead: { sideEffect: 'read' },
          gitcellWriteFile: { sideEffect: 'write' },
          gitcellDeleteFile: { sideEffect: 'destructive' },
        },
        largeObjects: {
          transport: 'stream',
          endpoints: ['/api/v1/repos/{owner}/{repo}/raw/{filepath}'],
        },
      },
    },
  });
  expect(full.id).toBe('aiapp-gitcell');
  expect(full.services?.['gitcell']?.operations?.['gitcellDeleteFile']?.sideEffect).toBe('destructive');
  expect(full.services?.['gitcell']?.largeObjects?.transport).toBe('stream');
});

test('parseAppPackageAiappManifest refuses mixed #dsh keys and invalid §3.1 fields', () => {
  expect(() =>
    parseAppPackageAiappManifest({
      schemaVersion: 1,
      id: 'demo-app',
      render: 'static',
      executionTarget: 'shared-isolate',
      manifestVersion: 1,
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppPackageAiappManifest({
      schemaVersion: 1,
      id: 'demo-app',
      render: 'hybrid',
      executionTarget: 'shared-isolate',
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppPackageAiappManifest({
      schemaVersion: 1,
      id: 'demo-app',
      render: 'ssr',
      executionTarget: 'node-legacy',
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppPackageAiappManifest({
      schemaVersion: 1,
      id: 'demo-app',
      render: 'ssr',
      executionTarget: 'stateful-worker',
      allowedEgress: ['https://api.example.com/path'],
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppPackageAiappManifest({
      schemaVersion: 1,
      id: 'demo-app',
      render: 'ssr',
      executionTarget: 'stateful-worker',
      services: {
        gitcell: {
          providerAppId: 'aiapp-gitcell',
          exportName: 'gitcell',
          interfaceVersion: '1',
          sideEffect: 'read',
        },
      },
    }),
  ).toThrow(ContractError);

  expect(() =>
    parseAppPackageAiappManifest({
      schemaVersion: 1,
      id: 'demo-app',
      render: 'ssr',
      executionTarget: 'stateful-worker',
      services: {
        gitcell: {
          providerAppId: 'aiapp-gitcell',
          exportName: 'gitcell',
          interfaceVersion: 1,
          sideEffect: 'write',
          largeObjects: {
            transport: 'inline-json',
            endpoints: ['/raw'],
          },
        },
      },
    }),
  ).toThrow(ContractError);
});
