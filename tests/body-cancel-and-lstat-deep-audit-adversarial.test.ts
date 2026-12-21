import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveIsolateConsentToken } from '../src/contracts/isolate-dispatch.js';
import type { Digest } from '../src/contracts/types.js';
import { createPluginIsolateDispatcher } from '../src/runtime/isolate-dispatcher.js';
import {
  readBoundedResponseBytes,
  readBoundedResponseText,
  ResponseTooLargeError,
} from '../scripts/safe-json.mjs';

const DIGEST: Digest = 'sha256:' + 'a'.repeat(64);

test.describe('body-cancel on bad Content-Length and lstatSync symlink rejection', () => {
  test('createPluginIsolateDispatcher cancels response.body on invalid or oversized Content-Length', async () => {
    for (const badCl of ['0x10', '1e2', '', '9007199254740993', '99999999']) {
      let cancelled = false;
      const dispatcher = createPluginIsolateDispatcher({
        loader: {
          async get() {
            return {
              artifactDigest: DIGEST,
              entrypoint: {
                getEntrypoint() {
                  return {
                    async fetch(): Promise<Response> {
                      const body = new ReadableStream<Uint8Array>({
                        cancel() {
                          cancelled = true;
                        },
                      });
                      return new Response(body, {
                        status: 200,
                        headers: { 'content-length': badCl },
                      });
                    },
                  };
                },
              },
            };
          },
        },
        async bindWorker() {
          throw new Error('not called by mock loader');
        },
      });

      await expect(
        dispatcher.dispatch(
          {
            pluginId: 'demo-plugin',
            service: 'ping',
            environment: 'dev',
            input: { hello: 'world' },
            handle: { key: 'aiapp-isolate:demo-plugin-v1', artifactDigest: DIGEST },
            consent: {
              pluginId: 'demo-plugin',
              artifactDigest: DIGEST,
              decision: 'granted',
              token: deriveIsolateConsentToken({ pluginId: 'demo-plugin', artifactDigest: DIGEST }),
            },
            declaredCapabilities: ['appdata'],
            requestedCapabilities: ['appdata'],
            limits: { cpuMs: 50, subRequests: 0 },
          },
          { maxResponseBytes: 1024 },
        ),
      ).rejects.toThrow(/content-length|exceeds max/);
      expect(cancelled, `Isolate response body must be cancelled for Content-Length ${JSON.stringify(badCl)}`).toBe(true);
    }
  });

  test('scripts/safe-json.mjs readBoundedResponseBytes cancels body on malformed or oversized Content-Length', async () => {
    for (const badCl of ['0x10', '1e2', '']) {
      let cancelled = false;
      const res = new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { 'content-length': badCl } },
      );
      await expect(readBoundedResponseBytes(res, 1024)).rejects.toThrow(RangeError);
      expect(cancelled).toBe(true);
    }

    let oversizedCancelled = false;
    const oversizedRes = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          oversizedCancelled = true;
        },
      }),
      { status: 200, headers: { 'content-length': '2048' } },
    );
    await expect(readBoundedResponseBytes(oversizedRes, 1024)).rejects.toThrow(ResponseTooLargeError);
    expect(oversizedCancelled).toBe(true);

    await expect(readBoundedResponseText({ body: null }, -1)).rejects.toThrow(RangeError);
    await expect(readBoundedResponseText({ body: null }, 1.5)).rejects.toThrow(RangeError);
    await expect(
      readBoundedResponseText(
        new Response(null, { status: 200, headers: { 'content-length': '2048' } }),
        1024,
      ),
    ).rejects.toThrow(ResponseTooLargeError);
    await expect(readBoundedResponseText({ body: null }, 0)).resolves.toBe('');
  });

  test('packAppCandidate rejects symlinked app.json via lstatSync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiapp-core-pack-sym-'));
    try {
      const realAppJson = join(dir, 'real-app.json');
      const linkAppJson = join(dir, 'link-app.json');
      writeFileSync(realAppJson, '{}');
      symlinkSync(realAppJson, linkAppJson);

      const proc = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'scripts/pack-app-candidate.mjs',
          '--app-json',
          linkAppJson,
          '--out',
          join(dir, 'out'),
          '--origin',
          'http://127.0.0.1:4173',
        ],
        { encoding: 'utf8' },
      );
      expect(proc.status).not.toBe(0);
      expect(proc.stderr).toMatch(/regular non-symlink file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
