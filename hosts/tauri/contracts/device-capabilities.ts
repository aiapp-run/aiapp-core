export const DIR_REF_PREFIX = 'aiapp-dir-ref://';
export const MAX_CLIPBOARD_BYTES = 1024 * 1024;
export const MAX_TRAY_STATUS_BYTES = 160;
const MAX_REL_PATH_BYTES = 1024;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type DeviceCapabilityErrorCode =
  | 'unsupported'
  | 'cancelled'
  | 'picker_unavailable'
  | 'unauthorized'
  | 'handle_released'
  | 'scope_mismatch'
  | 'invalid_input'
  | 'io_error';

export class DeviceCapabilityRpcError extends Error {
  readonly code: DeviceCapabilityErrorCode;

  constructor(code: DeviceCapabilityErrorCode, message: string) {
    super(message);
    this.name = 'DeviceCapabilityRpcError';
    this.code = code;
  }
}

export interface ScopedDirEntry {
  readonly name: string;
  readonly isDir: boolean;
  readonly sizeBytes: number;
}

export interface TrayMenuItem {
  readonly id: 'show_window' | 'open_domon' | 'open_store' | 'toggle_workspace' | 'quit';
  readonly label: string;
  readonly enabled: boolean;
}

export interface TrayMenuSnapshot {
  readonly statusSummary: string;
  readonly items: readonly TrayMenuItem[];
}

export interface HostCapabilities {
  readonly platform: string;
  readonly supportsDeviceFileRead: boolean;
  readonly supportsScopedDirRw: boolean;
  readonly supportsClipboard: boolean;
  readonly supportsTrayMenu: boolean;
  readonly buildMode: string;
  readonly hasTestHarnessCommands: boolean;
  readonly bridgeWired: boolean;
  readonly bridgeMode: string;
}

export type DeviceCapabilityRequest =
  | { readonly method: 'scoped_dir.list'; readonly dirRef: string; readonly relDir?: string }
  | { readonly method: 'scoped_dir.read'; readonly dirRef: string; readonly relPath: string }
  | { readonly method: 'scoped_dir.write'; readonly dirRef: string; readonly relPath: string; readonly content: string }
  | { readonly method: 'scoped_dir.release'; readonly dirRef: string }
  | { readonly method: 'clipboard.read' }
  | { readonly method: 'clipboard.write'; readonly text: string }
  | { readonly method: 'tray.get_state' }
  | { readonly method: 'tray.update_status'; readonly statusSummary: string };

export type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function isPlainSafeObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return false;
  }
  return true;
}

function assertSafeDirRef(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith(DIR_REF_PREFIX) || raw.length <= DIR_REF_PREFIX.length || raw.length > 160) {
    throw new DeviceCapabilityRpcError('unauthorized', `dirRef must start with ${DIR_REF_PREFIX}`);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new DeviceCapabilityRpcError('invalid_input', 'dirRef contains control characters');
  }
  return raw;
}

function assertSafeRelativePath(raw: unknown, allowEmpty: boolean): string {
  if (typeof raw !== 'string') {
    throw new DeviceCapabilityRpcError('invalid_input', 'relative path must be a string');
  }
  if (raw.length === 0) {
    if (allowEmpty) return '';
    throw new DeviceCapabilityRpcError('invalid_input', 'relative path must be non-empty');
  }
  if (raw.length > MAX_REL_PATH_BYTES || raw.startsWith('/') || raw.includes('\\') || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new DeviceCapabilityRpcError('invalid_input', 'relative path contains forbidden prefix or characters');
  }
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new DeviceCapabilityRpcError('invalid_input', 'relative path traversal is forbidden');
    }
  }
  return raw;
}

function assertClipboardText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new DeviceCapabilityRpcError('invalid_input', 'clipboard text must be a string');
  }
  if (raw.includes('\0')) {
    throw new DeviceCapabilityRpcError('invalid_input', 'clipboard text must not contain NUL bytes');
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_CLIPBOARD_BYTES) {
    throw new DeviceCapabilityRpcError('invalid_input', `clipboard text exceeds max ${MAX_CLIPBOARD_BYTES} bytes`);
  }
  return raw;
}

function assertTrayStatusSummary(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TRAY_STATUS_BYTES) {
    throw new DeviceCapabilityRpcError('invalid_input', `statusSummary must be 1..${MAX_TRAY_STATUS_BYTES} bytes`);
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new DeviceCapabilityRpcError('invalid_input', 'statusSummary must be printable single-line ASCII');
    }
  }
  return raw;
}

export function parseDeviceCapabilityRequest(raw: unknown): DeviceCapabilityRequest {
  if (!isPlainSafeObject(raw)) {
    throw new DeviceCapabilityRpcError('invalid_input', 'RPC request must be a plain safe object');
  }
  const method = raw['method'];
  switch (method) {
    case 'scoped_dir.list': {
      const dirRef = assertSafeDirRef(raw['dirRef']);
      const relDir = raw['relDir'] === undefined ? undefined : assertSafeRelativePath(raw['relDir'], true);
      return relDir === undefined ? { method, dirRef } : { method, dirRef, relDir };
    }
    case 'scoped_dir.read':
      return {
        method,
        dirRef: assertSafeDirRef(raw['dirRef']),
        relPath: assertSafeRelativePath(raw['relPath'], false),
      };
    case 'scoped_dir.write': {
      const content = raw['content'];
      if (typeof content !== 'string') {
        throw new DeviceCapabilityRpcError('invalid_input', 'scoped_dir.write content must be a string');
      }
      return {
        method,
        dirRef: assertSafeDirRef(raw['dirRef']),
        relPath: assertSafeRelativePath(raw['relPath'], false),
        content,
      };
    }
    case 'scoped_dir.release':
      return { method, dirRef: assertSafeDirRef(raw['dirRef']) };
    case 'clipboard.read':
      return { method };
    case 'clipboard.write':
      return { method, text: assertClipboardText(raw['text']) };
    case 'tray.get_state':
      return { method };
    case 'tray.update_status':
      return { method, statusSummary: assertTrayStatusSummary(raw['statusSummary']) };
    default:
      throw new DeviceCapabilityRpcError('unsupported', 'unsupported device capability RPC method');
  }
}

export function parseHostCapabilities(raw: unknown): HostCapabilities {
  if (!isPlainSafeObject(raw)) {
    throw new DeviceCapabilityRpcError('io_error', 'get_host_capabilities returned invalid payload');
  }
  const str = (key: string): string => {
    const val = raw[key];
    if (typeof val !== 'string') {
      throw new DeviceCapabilityRpcError('io_error', `get_host_capabilities.${key} must be string`);
    }
    return val;
  };
  const bool = (key: string, fallback?: boolean): boolean => {
    const val = raw[key];
    if (typeof val === 'boolean') return val;
    if (val === undefined && fallback !== undefined) return fallback;
    throw new DeviceCapabilityRpcError('io_error', `get_host_capabilities.${key} must be boolean`);
  };
  return {
    platform: str('platform'),
    supportsDeviceFileRead: bool('supportsDeviceFileRead'),
    supportsScopedDirRw: bool('supportsScopedDirRw', false),
    supportsClipboard: bool('supportsClipboard', false),
    supportsTrayMenu: bool('supportsTrayMenu', false),
    buildMode: str('buildMode'),
    hasTestHarnessCommands: bool('hasTestHarnessCommands'),
    bridgeWired: bool('bridgeWired', true),
    bridgeMode: raw['bridgeMode'] === undefined ? 'desktop-native-adapter' : str('bridgeMode'),
  };
}

export interface TauriDeviceCapabilityBridge {
  getCapabilities(): Promise<HostCapabilities>;
  dispatch(request: DeviceCapabilityRequest): Promise<unknown>;
  listScopedDir(dirRef: string, relDir?: string): Promise<readonly ScopedDirEntry[]>;
  readScopedDirFile(dirRef: string, relPath: string): Promise<{ readonly content: string; readonly utf8Bytes: number }>;
  writeScopedDirFile(dirRef: string, relPath: string, content: string): Promise<number>;
  releaseScopedDir(dirRef: string): Promise<boolean>;
  readClipboardText(): Promise<string>;
  writeClipboardText(text: string): Promise<number>;
  getTrayMenuState(): Promise<TrayMenuSnapshot>;
  updateTrayStatus(statusSummary: string): Promise<TrayMenuSnapshot>;
}

export function createTauriDeviceCapabilityBridge(invoke: TauriInvokeFn): TauriDeviceCapabilityBridge {
  const dispatch = async (rawRequest: DeviceCapabilityRequest): Promise<unknown> => {
    const req = parseDeviceCapabilityRequest(rawRequest);
    switch (req.method) {
      case 'scoped_dir.list':
        return invoke('list_scoped_dir', {
          dirRef: req.dirRef,
          ...(req.relDir !== undefined ? { relDir: req.relDir } : {}),
        });
      case 'scoped_dir.read':
        return invoke('read_scoped_dir_file', { dirRef: req.dirRef, relPath: req.relPath });
      case 'scoped_dir.write':
        return invoke('write_scoped_dir_file', { dirRef: req.dirRef, relPath: req.relPath, content: req.content });
      case 'scoped_dir.release':
        return invoke('release_scoped_dir', { dirRef: req.dirRef });
      case 'clipboard.read':
        return invoke('read_clipboard_text', {});
      case 'clipboard.write':
        return invoke('write_clipboard_text', { text: req.text });
      case 'tray.get_state':
        return invoke('get_tray_menu_state', {});
      case 'tray.update_status':
        return invoke('update_tray_status', { statusSummary: req.statusSummary });
      default: {
        const _exhaustive: never = req;
        return _exhaustive;
      }
    }
  };

  return {
    async getCapabilities() {
      return parseHostCapabilities(await invoke('get_host_capabilities', {}));
    },
    dispatch,
    async listScopedDir(dirRef, relDir) {
      const raw = await dispatch(relDir === undefined ? { method: 'scoped_dir.list', dirRef } : { method: 'scoped_dir.list', dirRef, relDir });
      if (!Array.isArray(raw)) {
        throw new DeviceCapabilityRpcError('io_error', 'list_scoped_dir returned non-array');
      }
      return raw.map((item) => {
        if (!isPlainSafeObject(item) || typeof item['name'] !== 'string' || typeof item['isDir'] !== 'boolean' || typeof item['sizeBytes'] !== 'number') {
          throw new DeviceCapabilityRpcError('io_error', 'list_scoped_dir returned invalid entry');
        }
        return { name: item['name'], isDir: item['isDir'], sizeBytes: item['sizeBytes'] };
      });
    },
    async readScopedDirFile(dirRef, relPath) {
      const raw = await dispatch({ method: 'scoped_dir.read', dirRef, relPath });
      if (!isPlainSafeObject(raw) || typeof raw['content'] !== 'string') {
        throw new DeviceCapabilityRpcError('io_error', 'read_scoped_dir_file returned invalid payload');
      }
      return {
        content: raw['content'],
        utf8Bytes: typeof raw['utf8Bytes'] === 'number' ? raw['utf8Bytes'] : raw['content'].length,
      };
    },
    async writeScopedDirFile(dirRef, relPath, content) {
      const raw = await dispatch({ method: 'scoped_dir.write', dirRef, relPath, content });
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
        throw new DeviceCapabilityRpcError('io_error', 'write_scoped_dir_file returned invalid byte count');
      }
      return raw;
    },
    async releaseScopedDir(dirRef) {
      const raw = await dispatch({ method: 'scoped_dir.release', dirRef });
      return isPlainSafeObject(raw) && raw['released'] === true;
    },
    async readClipboardText() {
      const raw = await dispatch({ method: 'clipboard.read' });
      if (typeof raw !== 'string') {
        throw new DeviceCapabilityRpcError('io_error', 'read_clipboard_text returned non-string');
      }
      return raw;
    },
    async writeClipboardText(text) {
      const raw = await dispatch({ method: 'clipboard.write', text });
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
        throw new DeviceCapabilityRpcError('io_error', 'write_clipboard_text returned invalid byte count');
      }
      return raw;
    },
    async getTrayMenuState() {
      const raw = await dispatch({ method: 'tray.get_state' });
      if (!isPlainSafeObject(raw) || typeof raw['statusSummary'] !== 'string' || !Array.isArray(raw['items'])) {
        throw new DeviceCapabilityRpcError('io_error', 'get_tray_menu_state returned invalid snapshot');
      }
      const items: TrayMenuItem[] = [];
      for (const item of raw['items']) {
        if (
          !isPlainSafeObject(item) ||
          (item['id'] !== 'show_window' &&
            item['id'] !== 'open_domon' &&
            item['id'] !== 'open_store' &&
            item['id'] !== 'toggle_workspace' &&
            item['id'] !== 'quit') ||
          typeof item['label'] !== 'string' ||
          typeof item['enabled'] !== 'boolean'
        ) {
          throw new DeviceCapabilityRpcError('io_error', 'get_tray_menu_state returned invalid item');
        }
        items.push({ id: item['id'], label: item['label'], enabled: item['enabled'] });
      }
      return { statusSummary: raw['statusSummary'], items };
    },
    async updateTrayStatus(statusSummary) {
      const raw = await dispatch({ method: 'tray.update_status', statusSummary });
      if (!isPlainSafeObject(raw) || typeof raw['statusSummary'] !== 'string' || !Array.isArray(raw['items'])) {
        throw new DeviceCapabilityRpcError('io_error', 'update_tray_status returned invalid snapshot');
      }
      return {
        statusSummary: raw['statusSummary'],
        items: (await this.getTrayMenuState()).items,
      };
    },
  };
}
