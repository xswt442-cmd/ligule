/**
 * @experimental Minimal Telegram Bot HTTP API adapter.
 */
import { KernelError } from '../../errors.js';
import { checkedAdapterBaseUrl } from './shared.js';
import type { ImAdapter, ImOutboundMessage } from '../types.js';

export interface TelegramAdapterOptions {
  readonly id?: string;
  readonly tokenEnv: string;
  readonly apiBaseUrl?: string;
  readonly allowInsecureLoopback?: boolean;
  readonly timeoutMs?: number;
}

export interface TelegramApprovalCallback {
  readonly callbackQueryId: string;
  readonly chatKey: string;
  readonly senderId: string;
  readonly requestId: string;
  readonly decision: 'allow' | 'deny';
  readonly source: 'im';
}

export interface TelegramInboundUpdate {
  readonly updateId: number;
  readonly messageKey: string;
  readonly chatKey: string;
  readonly senderId: string;
  readonly text: string;
  readonly addressed: boolean;
}

export function parseTelegramInboundMessage(update: unknown): TelegramInboundUpdate | undefined {
  if (typeof update !== 'object' || update === null) return undefined;
  const rec = update as {
    update_id?: unknown;
    message?: {
      message_id?: unknown;
      text?: unknown;
      chat?: { id?: unknown; type?: unknown };
      from?: { id?: unknown };
    };
  };
  if (typeof rec.update_id !== 'number' || !Number.isSafeInteger(rec.update_id)) return undefined;
  const msg = rec.message;
  if (!msg || typeof msg.text !== 'string' || msg.text.trim() === '') return undefined;
  const chatId = msg.chat?.id;
  const senderId = msg.from?.id;
  if ((typeof chatId !== 'string' && typeof chatId !== 'number') || (typeof senderId !== 'string' && typeof senderId !== 'number')) {
    return undefined;
  }
  const msgId = msg.message_id === undefined ? String(rec.update_id) : String(msg.message_id);
  return {
    updateId: rec.update_id,
    messageKey: `tg:${chatId}:${msgId}`,
    chatKey: String(chatId),
    senderId: String(senderId),
    text: msg.text,
    addressed: true,
  };
}

export function parseTelegramApprovalCallback(update: unknown): TelegramApprovalCallback | undefined {
  if (typeof update !== 'object' || update === null) return undefined;
  const cb = (update as { callback_query?: unknown }).callback_query;
  if (typeof cb !== 'object' || cb === null) return undefined;
  const record = cb as {
    id?: unknown;
    data?: unknown;
    from?: { id?: unknown };
    message?: { chat?: { id?: unknown } };
  };
  if (typeof record.id !== 'string' || typeof record.data !== 'string') return undefined;
  const match = /^(allow|deny):([A-Za-z0-9._-]{1,160})$/.exec(record.data);
  if (!match) return undefined;
  const chatId = record.message?.chat?.id;
  const senderId = record.from?.id;
  if ((typeof chatId !== 'string' && typeof chatId !== 'number') || (typeof senderId !== 'string' && typeof senderId !== 'number')) {
    return undefined;
  }
  return {
    callbackQueryId: record.id,
    chatKey: String(chatId),
    senderId: String(senderId),
    requestId: match[2]!,
    decision: match[1] as 'allow' | 'deny',
    source: 'im',
  };
}

export function createTelegramAdapter(options: TelegramAdapterOptions): ImAdapter & {
  pollUpdates(offset?: number): Promise<unknown[]>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
} {
  const id = options.id ?? 'telegram';
  const baseUrl = checkedAdapterBaseUrl(options.apiBaseUrl ?? 'https://api.telegram.org', options.allowInsecureLoopback === true);
  const timeoutMs = options.timeoutMs ?? 10_000;

  function requireToken(): string {
    const token = process.env[options.tokenEnv];
    if (!token || token.trim().length === 0) {
      throw new KernelError('im_telegram_token_missing', { detail: options.tokenEnv });
    }
    return token.trim();
  }

  return {
    id,
    async sendMessage(message: ImOutboundMessage): Promise<{ readonly platformRef?: string }> {
      const token = requireToken();
      const response = await fetch(`${baseUrl}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chatKey,
          text: message.text,
          ...(message.replyToMessageKey === undefined ? {} : { reply_to_message_id: message.replyToMessageKey }),
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new KernelError('im_telegram_send_failed', { detail: String(response.status) });
      }
      const data = await response.json() as { ok?: boolean; result?: { message_id?: number | string } };
      if (data.ok !== true) {
        throw new KernelError('im_telegram_send_rejected');
      }
      return data.result?.message_id === undefined
        ? {}
        : { platformRef: String(data.result.message_id) };
    },
    async pollUpdates(offset?: number): Promise<unknown[]> {
      const token = requireToken();
      const query = offset === undefined ? '' : `?offset=${encodeURIComponent(String(offset))}`;
      const response = await fetch(`${baseUrl}/bot${token}/getUpdates${query}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new KernelError('im_telegram_poll_failed', { detail: String(response.status) });
      }
      const data = await response.json() as { ok?: boolean; result?: unknown[] };
      if (data.ok !== true || !Array.isArray(data.result)) {
        throw new KernelError('im_telegram_poll_invalid');
      }
      return data.result;
    },
    async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
      const token = requireToken();
      const response = await fetch(`${baseUrl}/bot${token}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          callback_query_id: callbackQueryId,
          ...(text === undefined ? {} : { text }),
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new KernelError('im_telegram_callback_failed', { detail: String(response.status) });
      }
      const data = await response.json() as { ok?: boolean };
      if (data.ok !== true) {
        throw new KernelError('im_telegram_callback_rejected');
      }
    },
  };
}
