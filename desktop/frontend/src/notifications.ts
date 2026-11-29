import type { Locale } from './locale';
import type { NotificationRequest } from '../../electron/api';

export const NOTIFICATION_KINDS = ['question', 'approval', 'completed', 'failed', 'disconnected'] as const;
export type NotificationKind = NotificationRequest['kind'];
export type NotificationPreferences = { enabled: boolean } & Record<NotificationKind, boolean>;
export type NotificationTarget = NonNullable<NotificationRequest['target']>;
export type NotificationBridge = {
  permission: () => Promise<boolean>;
  requestPermission: () => Promise<'granted' | 'denied' | 'default'>;
  show: (notification: NotificationRequest) => Promise<void>;
  onOpen: (handler: (target: string) => void) => Promise<() => void>;
  updateTray: (label: string, attention: boolean, language: Locale) => Promise<void>;
};

export const defaultNotifications: NotificationPreferences = {
  enabled: true, question: true, approval: true, completed: true, failed: true, disconnected: true,
};

export function notificationsFrom(value: unknown): NotificationPreferences {
  const given = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  return Object.fromEntries(Object.entries(defaultNotifications).map(([key, fallback]) => [
    key, typeof given[key] === 'boolean' ? given[key] : fallback,
  ])) as NotificationPreferences;
}

export function notificationOf(kind: NotificationKind, locale: Locale, target?: NotificationTarget, sessionName = ''): NotificationRequest {
  return { kind, locale, target: target ?? null, sessionName };
}

export function notificationTarget(value: string): NotificationTarget | null {
  if (value === '') return null;
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('notification_target_invalid');
  const item = parsed as Record<string, unknown>;
  if (typeof item.sessionId !== 'string' || item.sessionId === '' || typeof item.projectRoot !== 'string') throw new Error('notification_target_invalid');
  return { sessionId: item.sessionId, projectRoot: item.projectRoot };
}
