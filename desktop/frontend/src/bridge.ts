import type { DesktopAppInfo } from '../../electron/api';
import { createIpcTransport, createWsTransport, type ClientTransport } from './transport';
import type { StreamSettleWatermarks } from './session-stream';

export { createIpcTransport, createWsTransport, type ClientTransport };

let activeCursorProvider: (() => { readonly sessionId: string; readonly cursor: number; readonly watermarks?: StreamSettleWatermarks } | undefined) | undefined;

export function registerActiveSessionCursorProvider(
  provider: (() => { readonly sessionId: string; readonly cursor: number; readonly watermarks?: StreamSettleWatermarks } | undefined) | undefined,
): void {
  activeCursorProvider = provider;
}

export function selectClientTransport(): ClientTransport {
  if (typeof window !== 'undefined' && window.liguleDesktop !== undefined) {
    return createIpcTransport();
  }
  return createWsTransport({
    getReplayCursor: () => activeCursorProvider?.(),
  });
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
