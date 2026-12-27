import type { DesktopAppInfo } from '../../electron/api';
import type { Transport } from './protocol';
import { createIpcTransport, createWsTransport, type ClientTransport } from './transport';

export { createIpcTransport, createWsTransport, type ClientTransport };

// Preload 只交回固定用途的接口；React 不接触 Electron IPC 或 Node 对象。
export function electronTransport(): Transport {
  return createIpcTransport();
}

export function selectClientTransport(): ClientTransport {
  if (typeof window !== 'undefined' && window.liguleDesktop !== undefined) {
    return createIpcTransport();
  }
  return createWsTransport();
}

export async function saveExportPath(defaultName: string): Promise<string | null> {
  const api = window.liguleDesktop;
  if (api === undefined) return defaultName;
  return await api.saveExportPath(defaultName);
}

export async function selectWorkspaceDirectory(defaultPath: string): Promise<string | null> {
  const api = window.liguleDesktop;
  if (api === undefined) {
    if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
      const value = window.prompt('Workspace directory path', defaultPath);
      return value !== null && value.trim() !== '' ? value.trim() : null;
    }
    return null;
  }
  return await api.selectWorkspaceDirectory(defaultPath);
}

export async function readDesktopAppInfo(): Promise<DesktopAppInfo | null> {
  const api = window.liguleDesktop;
  return api === undefined ? null : await api.appInfo();
}
