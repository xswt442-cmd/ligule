/**
 * @experimental Minimal Telegram Bot HTTP API adapter.
 */
import { KernelError } from '../../errors.js';
import { isLoopbackHostname } from '../service.js';
import type { ImAdapter, ImOutboundMessage } from '../types.js';

export interface TelegramAdapterOptions {
  readonly id?: string;
  readonly tokenEnv: string;
  readonly apiBaseUrl?: string;
  readonly allowInsecureLoopback?: boolean;
  readonly timeoutMs?: number;
}

function checkedBaseUrl(raw: string, allowInsecureLoopback: boolean): string {
  const parsed = new URL(raw);
  if (parsed.protocol === 'https:') return raw.replace(/\/+$/, '');
  if (parsed.protocol === 'http:' && allowInsecureLoopback && isLoopbackHostname(parsed.hostname)) {
    return raw.replace(/\/+$/, '');
  }
  throw new KernelError('im_adapter_insecure_url', { detail: parsed.protocol });
}

export function createTelegramAdapter(options: TelegramAdapterOptions): ImAdapter & {
  pollUpdates(offset?: number): Promise<unknown[]>;
} {
  const id = options.id ?? 'telegram';
  const baseUrl = checkedBaseUrl(options.apiBaseUrl ?? 'https://api.telegram.org', options.allowInsecureLoopback === true);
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
  };
}
