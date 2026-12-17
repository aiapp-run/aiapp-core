import { resolveAndVerifyKernelIdentity } from './kernel-identity.js';

interface HostCapabilities {
  platform: string;
  supportsDeviceFileRead: boolean;
  buildMode: string;
  hasTestHarnessCommands: boolean;
}

interface SelectFileResponse {
  status: 'selected' | 'cancelled';
  handle?: string;
  displayName?: string | null;
  platform: string;
}

interface PingResponse {
  ok: boolean;
  plugin: string;
  version: string;
  capabilities: string[];
}

interface ReadSelectedFileResponse {
  ok: boolean;
  version: string;
  fileRef: string;
  content: string;
  utf8Bytes: number;
  bytes: number;
  charLength: number;
}

interface DeviceFileReaderServices {
  ping(): Promise<PingResponse>;
  readSelectedFile(input: { fileRef: string }): Promise<ReadSelectedFileResponse>;
}

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const UNKNOWN_HANDLE = 'aiapp-file-ref://00000000-0000-0000-0000-000000000000';
const UNAUTH_PATH = '/etc/hostname';

type TauriUiLocale = 'zh-CN' | 'en';

const TAURI_UI_COPY: Record<TauriUiLocale, {
  heading: string;
  ping: string;
  selectRead: string;
  release: string;
  checkUnauth: string;
  toggleLabel: string;
}> = {
  en: {
    heading: 'aiapp-core Tauri Desktop',
    ping: 'Ping Plugin (Alt+P)',
    selectRead: 'Select & Read File (Alt+S)',
    release: 'Release Handle (Alt+R)',
    checkUnauth: 'Check Unauth Guards (Alt+U)',
    toggleLabel: '中文',
  },
  'zh-CN': {
    heading: 'aiapp-core Tauri 桌面端',
    ping: '检测插件 (Alt+P)',
    selectRead: '选择并读取文件 (Alt+S)',
    release: '释放句柄 (Alt+R)',
    checkUnauth: '检查未授权拦截 (Alt+U)',
    toggleLabel: 'EN',
  },
};

function detectTauriUiLocale(): TauriUiLocale {
  try {
    const saved = localStorage.getItem('aiapp_locale') ?? localStorage.getItem('domon:locale');
    if (saved && saved.toLowerCase().startsWith('zh')) return 'zh-CN';
    if (saved && saved.toLowerCase().startsWith('en')) return 'en';
  } catch {
  }
  const nav = typeof navigator !== 'undefined' ? (navigator.languages?.[0] ?? navigator.language ?? '') : '';
  return String(nav).toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

let currentUiLocale: TauriUiLocale = detectTauriUiLocale();

function applyTauriUiLocale(locale: TauriUiLocale): void {
  currentUiLocale = locale;
  const copy = TAURI_UI_COPY[locale];
  document.documentElement.lang = locale;
  const set = (id: string, text: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set('tauri-heading', copy.heading);
  set('btn-ping', copy.ping);
  set('btn-select-read', copy.selectRead);
  set('btn-release', copy.release);
  set('btn-check-unauth', copy.checkUnauth);
  set('btn-lang-toggle', copy.toggleLabel);
  try {
    localStorage.setItem('aiapp_locale', locale);
  } catch {
  }
}

let activeServices: DeviceFileReaderServices | null = null;
let lastHandle: string | null = null;
let busy = false;

function getInvoke(): TauriInvokeFn {
  const tauriGlobal = (globalThis as { __TAURI__?: { core?: { invoke?: TauriInvokeFn } } }).__TAURI__;
  const fn = tauriGlobal?.core?.invoke;
  if (typeof fn !== 'function') {
    throw new Error('__TAURI__.core.invoke is unavailable');
  }
  return fn;
}

async function invoke<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return await getInvoke()(cmd, args);
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.message === 'string' && rec.message.length > 0) {
      return rec.message;
    }
  }
  return String(err);
}

async function sha256HexPrefix16(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function renderStatus(statusSummary: string, details: unknown): void {
  const summaryEl = document.getElementById('status-summary');
  const detailsEl = document.getElementById('details-output');
  if (summaryEl) {
    summaryEl.textContent = statusSummary;
  }
  if (detailsEl) {
    detailsEl.textContent = JSON.stringify(details, null, 2);
  }
  document.title = `aiapp-core Tauri Desktop | ${statusSummary}`;
}

function toPrintableAsciiSummary(summary: string): string {
  const sanitized = summary.replace(/[^\x20-\x7e]/g, '?').slice(0, 160);
  return sanitized.length > 0 ? sanitized : 'status=unknown';
}

async function updateStatus(statusSummary: string, details: unknown): Promise<void> {
  const safeSummary = toPrintableAsciiSummary(statusSummary);
  renderStatus(safeSummary, details);
  await invoke('update_window_status_title', { statusSummary: safeSummary });
}

function ensureServices(): DeviceFileReaderServices {
  if (!activeServices) {
    throw new Error('DSH plugin services are not mounted');
  }
  return activeServices;
}

async function runExclusive(action: () => Promise<void>): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  try {
    await action();
  } catch (err) {
    const code = extractErrorCode(err);
    const summary = `error=${code.slice(0, 64)}`;
    renderStatus(summary, { ok: false, errorCode: code });
    try {
      await invoke('update_window_status_title', {
        statusSummary: toPrintableAsciiSummary(summary),
      });
    } catch {
      // ignore if Tauri IPC is unavailable
    }
  } finally {
    busy = false;
  }
}

async function handlePing(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    const ping = await services.ping();
    await updateStatus(`ping=ok|ver=${ping.version}`, { ping });
  });
}

async function handleSelectAndRead(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    const sel = await invoke<SelectFileResponse>('select_scoped_file');
    if (!sel || sel.status === 'cancelled') {
      await updateStatus('select=cancelled|bytes=0', {
        status: 'cancelled',
        platform: sel?.platform ?? 'unknown',
      });
      return;
    }
    if (!sel.handle) {
      throw new Error('select_scoped_file returned selected without handle');
    }
    lastHandle = sel.handle;
    const res = await services.readSelectedFile({ fileRef: sel.handle });
    const sha256Prefix = await sha256HexPrefix16(res.content);
    await updateStatus(`select=ok|utf8Bytes=${res.utf8Bytes}|sha256=${sha256Prefix}`, {
      status: 'selected',
      platform: sel.platform,
      displayName: sel.displayName ?? null,
      version: res.version,
      utf8Bytes: res.utf8Bytes,
      charLength: res.charLength,
      sha256Prefix16: sha256Prefix,
    });
  });
}

async function handleRelease(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    if (!lastHandle) {
      await updateStatus('release=err|reread=no_handle', { ok: false, reason: 'no_handle' });
      return;
    }
    const targetHandle = lastHandle;
    await invoke('release_scoped_file', { fileRef: targetHandle });

    let rereadCode = 'unexpected_success';
    try {
      await services.readSelectedFile({ fileRef: targetHandle });
    } catch (err) {
      const code = extractErrorCode(err);
      rereadCode = code === 'handle_released' || code.includes('handle_released')
        ? 'handle_released'
        : code;
    }
    lastHandle = null;
    await updateStatus(`release=ok|reread=${rereadCode}`, {
      released: true,
      rereadCode,
    });
  });
}

async function handleCheckUnauth(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    let unauthPathCode = 'unexpected_success';
    let unauthHandleCode = 'unexpected_success';

    try {
      await services.readSelectedFile({ fileRef: UNAUTH_PATH });
    } catch (err) {
      unauthPathCode = extractErrorCode(err);
    }

    try {
      await services.readSelectedFile({ fileRef: UNKNOWN_HANDLE });
    } catch (err) {
      unauthHandleCode = extractErrorCode(err);
    }

    const pathDenied = unauthPathCode !== 'unexpected_success';
    const handleDenied = unauthHandleCode !== 'unexpected_success';
    await updateStatus(
      `unauth_path=${pathDenied ? 'denied' : 'allowed'}|unauth_handle=${handleDenied ? 'denied' : 'allowed'}`,
      {
        unauthPathCode,
        unauthHandleCode,
      },
    );
  });
}

function wireControls(): void {
  document.getElementById('btn-ping')?.addEventListener('click', () => {
    void handlePing();
  });
  document.getElementById('btn-select-read')?.addEventListener('click', () => {
    void handleSelectAndRead();
  });
  document.getElementById('btn-release')?.addEventListener('click', () => {
    void handleRelease();
  });
  document.getElementById('btn-check-unauth')?.addEventListener('click', () => {
    void handleCheckUnauth();
  });

  window.addEventListener('keydown', (event: KeyboardEvent) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    switch (event.key.toLowerCase()) {
      case 'p':
        event.preventDefault();
        void handlePing();
        break;
      case 's':
        event.preventDefault();
        void handleSelectAndRead();
        break;
      case 'r':
        event.preventDefault();
        void handleRelease();
        break;
      case 'u':
        event.preventDefault();
        void handleCheckUnauth();
        break;
      default:
        break;
    }
  });
}

async function bootstrap(): Promise<void> {
  if (typeof (globalThis as { process?: unknown }).process === 'undefined') {
    (globalThis as { process: unknown }).process = {
      env: {},
      argv: [],
      execArgv: [],
      platform: 'linux',
      versions: { node: '22.0.0' },
      nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
        queueMicrotask(() => fn(...args)),
    };
  }

  applyTauriUiLocale(currentUiLocale);
  document.getElementById('btn-lang-toggle')?.addEventListener('click', () => {
    applyTauriUiLocale(currentUiLocale === 'zh-CN' ? 'en' : 'zh-CN');
  });
  wireControls();

  const { openTrustedAppBaseContext, hostLoaderStatus } = await import('./dsh-kernel-base.js');
  const deviceFileReaderPlugin = await import('./device-file-reader-host.js');

  const { ctx, mount } = await openTrustedAppBaseContext();
  await mount.batch([{ id: 'device-file-reader', plugin: deviceFileReaderPlugin }]);

  const loaderStatus = hostLoaderStatus(ctx) as {
    implementation?: string;
    entries?: Array<{ id: string; active: boolean }>;
  };
  const loaderEntry = loaderStatus.entries?.find((entry) => entry.id === 'device-file-reader');
  const loaderActive = loaderEntry?.active === true;
  if (!loaderActive) {
    throw new Error('device-file-reader loader entry is not active');
  }

  const services = ctx.aiappHost?.services as DeviceFileReaderServices | undefined;
  if (!services) {
    throw new Error('aiappHost.services not registered by device-file-reader');
  }
  activeServices = services;

  const { declaredSelection, runtimeProof } = await resolveAndVerifyKernelIdentity(loaderActive);

  const shortCommit = declaredSelection.upstreamCommit.slice(0, 8);
  const bannerEl = document.getElementById('kernel-banner');
  if (bannerEl) {
    bannerEl.textContent = `DSH Kernel ${declaredSelection.upstreamTag} (${shortCommit}) + device-file-reader@1.1.0`;
  }

  const capabilities = await invoke<HostCapabilities>('get_host_capabilities');
  const statusSummary = `ready=1|mode=normal|ver=1.1.0|tag=${declaredSelection.upstreamTag}|c=${shortCommit}|ksha=${runtimeProof.loadedKernelSha256.slice(7, 19)}`.slice(0, 160);
  await updateStatus(statusSummary, {
    ready: true,
    capabilities,
    plugin: 'device-file-reader@1.1.0',
    declaredSelection,
    runtimeProof,
  });
}

void bootstrap().catch(async (err) => {
  const code = extractErrorCode(err);
  renderStatus(`init_error=${code.slice(0, 64)}`, { ok: false, error: code });
  try {
    await invoke('update_window_status_title', {
      statusSummary: `init_error=${code.slice(0, 64)}`,
    });
  } catch {
    // ignore if Tauri IPC is unavailable
  }
});
