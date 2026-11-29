import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { NotificationRequest } from './api.js';

export const APP_PAGE = 'app://ligule/index.html';
export const DEV_PAGE = 'http://localhost:5188/';
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const PRODUCTION_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; font-src 'self'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const DEVELOPMENT_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self' ws://localhost:5188; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export function developmentCsp(nonce: unknown): string {
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9+/]{43}=$/u.test(nonce)) throw new Error('desktop_development_nonce_invalid');
  return DEVELOPMENT_CSP.replace("script-src 'self'", `script-src 'self' 'nonce-${nonce}'`);
}

export function approvedPage(value: string, expected: string): boolean {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.href === expected && url.username === '' && url.password === '';
  } catch { return false; }
}

export function assertSender(event: IpcMainInvokeEvent, window: BrowserWindow, page: string): void {
  if (window.isDestroyed() || event.sender !== window.webContents || event.sender.isDestroyed()
    || event.senderFrame === null || event.senderFrame !== window.webContents.mainFrame
    || !approvedPage(event.senderFrame.url, page)) throw new Error('desktop_sender_rejected');
}

declare const rendererFrame: unique symbol;
export type RendererFrame = string & { readonly [rendererFrame]: true };

export function parseFrameObject(text: string): Record<string, unknown> | undefined {
  let frame: unknown;
  try { frame = JSON.parse(text); } catch { return undefined; }
  return frame !== null && typeof frame === 'object' && !Array.isArray(frame)
    ? frame as Record<string, unknown> : undefined;
}

export function validateFrame(value: unknown): RendererFrame {
  const text = requiredText(value, MAX_FRAME_BYTES, 'desktop_frame_invalid', false);
  if (text.includes('\n') || text.includes('\r')) throw new Error('desktop_frame_invalid');
  const frame = parseFrameObject(text);
  if (frame === undefined) throw new Error('desktop_frame_invalid');
  if (typeof frame.id === 'string' && frame.id.startsWith('desktop-main:')) throw new Error('desktop_ipc_reserved_id');
  return text as RendererFrame;
}

export function requiredText(value: unknown, limit: number, error: string, controls = true): string {
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value) > limit
    || (controls && /[\u0000-\u001f\u007f]/u.test(value))) throw new Error(error);
  return value;
}

export function validateDefaultName(value: unknown): string {
  const name = requiredText(value, 128, 'desktop_export_name_invalid');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u.test(name) || name.includes('..')) throw new Error('desktop_export_name_invalid');
  return name;
}

export interface DesktopNotification {
  title: string;
  body: string;
  target: string;
  openLabel: string;
}

const NOTIFICATION_LABELS: Record<NotificationRequest['kind'], readonly [string, string]> = {
  question: ['需要你的回答', 'Your answer is needed'],
  approval: ['有操作等待审批', 'An action needs approval'],
  completed: ['本轮已完成', 'Turn completed'],
  failed: ['本轮运行失败', 'Turn failed'],
  disconnected: ['连接已中断', 'Connection interrupted'],
};

export function validateNotification(value: unknown): DesktopNotification {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('desktop_notification_invalid');
  const item = value as Record<string, unknown>;
  if (Object.keys(item).length !== 4 || !['kind', 'sessionName', 'target', 'locale'].every(key => Object.hasOwn(item, key))
    || typeof item.kind !== 'string' || !Object.hasOwn(NOTIFICATION_LABELS, item.kind)
    || typeof item.sessionName !== 'string' || item.sessionName.length > 120 || /[\u0000-\u001f\u007f]/u.test(item.sessionName)
    || (item.locale !== 'zh' && item.locale !== 'en')) throw new Error('desktop_notification_invalid');
  let target = '';
  if (item.target !== null) {
    if (typeof item.target !== 'object' || Array.isArray(item.target)) throw new Error('desktop_notification_invalid');
    const fields = item.target as Record<string, unknown>;
    if (Object.keys(fields).length !== 2 || typeof fields.sessionId !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(fields.sessionId)
      || typeof fields.projectRoot !== 'string' || (fields.projectRoot !== '' && !isAbsolute(fields.projectRoot))
      || /[\u0000-\u001f\u007f]/u.test(fields.projectRoot)) throw new Error('desktop_notification_invalid');
    target = JSON.stringify({ sessionId: fields.sessionId, projectRoot: fields.projectRoot });
    if (Buffer.byteLength(target) > 16 * 1024) throw new Error('desktop_notification_invalid');
  }
  const label = NOTIFICATION_LABELS[item.kind as NotificationRequest['kind']][item.locale === 'zh' ? 0 : 1];
  return {
    title: 'ligule',
    body: item.sessionName === '' ? label : `${item.sessionName} · ${label}`,
    target,
    openLabel: item.locale === 'zh' ? '打开会话' : 'Open conversation',
  };
}

export function resourcePath(root: string, address: string): string {
  const url = new URL(address);
  if (url.protocol !== 'app:' || url.hostname !== 'ligule' || url.port !== '' || url.username !== '' || url.password !== '' || url.search !== '') throw new Error('desktop_resource_rejected');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.includes('\\') || pathname.includes('\0')) throw new Error('desktop_resource_rejected');
  const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
  const inside = relative(root, file);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error('desktop_resource_rejected');
  return file;
}
