/**
 * @experimental Minimal Feishu (Lark) OpenAPI adapter.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { KernelError } from '../../errors.js';
import { checkedAdapterBaseUrl } from './shared.js';
import type { ImAdapter, ImOutboundMessage } from '../types.js';

export interface FeishuAdapterOptions {
  readonly id?: string;
  readonly tokenEnv: string;
  readonly encryptKeyEnv?: string;
  readonly apiBaseUrl?: string;
  readonly allowInsecureLoopback?: boolean;
  readonly timeoutMs?: number;
}

export function createFeishuAdapter(options: FeishuAdapterOptions): ImAdapter & {
  sendCard(message: Omit<ImOutboundMessage, 'text'>, card: Record<string, unknown>): Promise<{ readonly platformRef?: string }>;
  verifyEventSignature(timestamp: string, nonce: string, rawBody: string, signature: string): boolean;
} {
  const id = options.id ?? 'feishu';
  const baseUrl = checkedAdapterBaseUrl(options.apiBaseUrl ?? 'https://open.feishu.cn', options.allowInsecureLoopback === true);
  const timeoutMs = options.timeoutMs ?? 10_000;

  function requireToken(): string {
    const token = process.env[options.tokenEnv];
    if (!token || token.trim().length === 0) {
      throw new KernelError('im_feishu_token_missing', { detail: options.tokenEnv });
    }
    return token.trim();
  }

  return {
    id,
    async sendMessage(message: ImOutboundMessage): Promise<{ readonly platformRef?: string }> {
      const token = requireToken();
      const response = await fetch(`${baseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: message.chatKey,
          msg_type: 'text',
          content: JSON.stringify({ text: message.text }),
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new KernelError('im_feishu_send_failed', { detail: String(response.status) });
      }
      const data = await response.json() as { code?: number; data?: { message_id?: string } };
      if (data.code !== 0) {
        throw new KernelError('im_feishu_send_rejected', { detail: String(data.code) });
      }
      return data.data?.message_id === undefined
        ? {}
        : { platformRef: data.data.message_id };
    },
    async sendCard(message: Omit<ImOutboundMessage, 'text'>, card: Record<string, unknown>): Promise<{ readonly platformRef?: string }> {
      const token = requireToken();
      const response = await fetch(`${baseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: message.chatKey,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new KernelError('im_feishu_send_failed', { detail: String(response.status) });
      }
      const data = await response.json() as { code?: number; data?: { message_id?: string } };
      if (data.code !== 0) {
        throw new KernelError('im_feishu_send_rejected', { detail: String(data.code) });
      }
      return data.data?.message_id === undefined
        ? {}
        : { platformRef: data.data.message_id };
    },
    verifyEventSignature(timestamp: string, nonce: string, rawBody: string, signature: string): boolean {
      const encryptKey = options.encryptKeyEnv ? process.env[options.encryptKeyEnv] : undefined;
      if (!encryptKey || encryptKey.length === 0) return false;
      const expectedHex = createHash('sha256')
        .update(timestamp)
        .update(nonce)
        .update(encryptKey)
        .update(rawBody)
        .digest('hex');
      const cleaned = signature.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(cleaned)) return false;
      return timingSafeEqual(Buffer.from(cleaned, 'hex'), Buffer.from(expectedHex, 'hex'));
    },
  };
}
