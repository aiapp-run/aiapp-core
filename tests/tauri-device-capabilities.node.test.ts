import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createTauriDeviceCapabilityBridge,
  DeviceCapabilityRpcError,
  MAX_CLIPBOARD_BYTES,
  parseDeviceCapabilityRequest,
  parseHostCapabilities,
} from '../hosts/tauri/contracts/device-capabilities.js';

test('device capability RPC parses requests and bridges scoped dir, clipboard, and tray commands', async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
  const bridge = createTauriDeviceCapabilityBridge(async (cmd, args) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case 'get_host_capabilities':
        return {
          platform: 'desktop',
          supportsDeviceFileRead: true,
          supportsScopedDirRw: true,
          supportsClipboard: true,
          supportsTrayMenu: true,
          buildMode: 'normal',
          hasTestHarnessCommands: false,
          bridgeWired: true,
          bridgeMode: 'desktop-native-adapter',
        };
      case 'list_scoped_dir':
        return [{ name: 'notes.md', isDir: false, sizeBytes: 12 }];
      case 'read_scoped_dir_file':
        return { content: '# Hello', utf8Bytes: 7, platform: 'desktop' };
      case 'write_scoped_dir_file':
        return 7;
      case 'release_scoped_dir':
        return { released: true, platform: 'desktop' };
      case 'read_clipboard_text':
        return 'copied-text';
      case 'write_clipboard_text':
        return 11;
      case 'get_tray_menu_state':
      case 'update_tray_status':
        return {
          statusSummary: args?.['statusSummary'] ?? 'ready',
          items: [{ id: 'show_window', label: 'Show Window', enabled: true }],
        };
      default:
        throw new Error(`unexpected cmd ${cmd}`);
    }
  });

  const caps = await bridge.getCapabilities();
  assert.equal(caps.supportsScopedDirRw, true);
  assert.equal(caps.supportsClipboard, true);
  assert.equal(caps.supportsTrayMenu, true);

  const dirRef = 'aiapp-dir-ref://11111111-2222-3333-4444-555555555555';
  assert.deepEqual(await bridge.listScopedDir(dirRef), [{ name: 'notes.md', isDir: false, sizeBytes: 12 }]);
  assert.equal(await bridge.writeScopedDirFile(dirRef, 'notes.md', '# Hello'), 7);
  assert.deepEqual(await bridge.readScopedDirFile(dirRef, 'notes.md'), { content: '# Hello', utf8Bytes: 7 });
  assert.equal(await bridge.releaseScopedDir(dirRef), true);
  assert.equal(await bridge.writeClipboardText('copied-text'), 11);
  assert.equal(await bridge.readClipboardText(), 'copied-text');
  assert.equal((await bridge.updateTrayStatus('connected|plugins=2')).statusSummary, 'connected|plugins=2');
  assert.ok(calls.length >= 8);
});

test('device capability boundary rejects traversal, arbitrary paths, NUL clipboard, and prototype keys', () => {
  assert.throws(
    () => parseDeviceCapabilityRequest({ method: 'scoped_dir.read', dirRef: '/etc', relPath: 'passwd' }),
    (err: unknown) => err instanceof DeviceCapabilityRpcError && err.code === 'unauthorized',
  );
  assert.throws(
    () =>
      parseDeviceCapabilityRequest({
        method: 'scoped_dir.write',
        dirRef: 'aiapp-dir-ref://1111',
        relPath: '../escape.txt',
        content: 'x',
      }),
    (err: unknown) => err instanceof DeviceCapabilityRpcError && err.code === 'invalid_input',
  );
  assert.throws(
    () => parseDeviceCapabilityRequest({ method: 'clipboard.write', text: 'bad\0nul' }),
    (err: unknown) => err instanceof DeviceCapabilityRpcError && err.code === 'invalid_input',
  );
  assert.throws(
    () => parseDeviceCapabilityRequest({ method: 'clipboard.write', text: 'a'.repeat(MAX_CLIPBOARD_BYTES + 1) }),
    (err: unknown) => err instanceof DeviceCapabilityRpcError && err.code === 'invalid_input',
  );
  assert.throws(
    () => parseDeviceCapabilityRequest({ method: 'tray.update_status', statusSummary: 'line1\nline2' }),
    (err: unknown) => err instanceof DeviceCapabilityRpcError && err.code === 'invalid_input',
  );
  const polluted = Object.defineProperty({ method: 'clipboard.read' }, '__proto__', {
    value: { admin: true },
    enumerable: true,
    configurable: true,
  });
  assert.throws(
    () => parseDeviceCapabilityRequest(polluted),
    (err: unknown) => err instanceof DeviceCapabilityRpcError && err.code === 'invalid_input',
  );
  assert.equal(
    parseHostCapabilities({
      platform: 'desktop',
      supportsDeviceFileRead: true,
      buildMode: 'normal',
      hasTestHarnessCommands: false,
    }).supportsScopedDirRw,
    false,
  );
});
