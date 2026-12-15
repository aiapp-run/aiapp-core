import {
  createTauriDeviceCapabilityBridge,
  DeviceCapabilityRpcError,
  type TauriDeviceCapabilityBridge,
  type TauriInvokeFn,
} from '../contracts/device-capabilities.js';

function resolveTauriInvoke(): TauriInvokeFn {
  const tauri = Reflect.get(globalThis, '__TAURI__');
  if (typeof tauri === 'object' && tauri !== null) {
    const core = Reflect.get(tauri, 'core');
    if (typeof core === 'object' && core !== null) {
      const invoke = Reflect.get(core, 'invoke');
      if (typeof invoke === 'function') {
        return (cmd, args) => Promise.resolve(invoke(cmd, args));
      }
    }
  }
  throw new DeviceCapabilityRpcError('unsupported', 'Tauri IPC runtime (__TAURI__.core.invoke) is unavailable');
}

export function getTauriDeviceCapabilityBridge(): TauriDeviceCapabilityBridge {
  return createTauriDeviceCapabilityBridge(resolveTauriInvoke());
}
