/**
 * @experimental Minimal Feishu (Lark) OpenAPI adapter.
 */
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { KernelError } from '../../errors.js';
import { checkedAdapterBaseUrl } from './shared.js';
import type { ImAdapter, ImOutboundMessage } from '../types.js';

export interface FeishuAdapterOptions {
  readonly id?: string;
  readonly tokenEnv?: string;
  readonly appIdEnv?: string;
  readonly appSecretEnv?: string;
  readonly encryptKeyEnv?: string;
  readonly apiBaseUrl?: string;
  readonly allowInsecureLoopback?: boolean;
  readonly timeoutMs?: number;
}

export type FeishuParsedEvent =
  | { readonly kind: 'challenge'; readonly challenge: string }
  | {
    readonly kind: 'message';
    readonly messageKey: string;
    readonly chatKey: string;
    readonly senderId: string;
    readonly text: string;
    readonly addressed: boolean;
  };

export function parseFeishuInboundEvent(body: unknown): FeishuParsedEvent | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const rec = body as {
    type?: unknown;
    challenge?: unknown;
    header?: { event_type?: unknown; event_id?: unknown };
    event?: {
      sender?: { sender_id?: { open_id?: unknown; user_id?: unknown } };
      message?: {
        message_id?: unknown;
        chat_id?: unknown;
        message_type?: unknown;
        content?: unknown;
      };
    };
  };
  if (rec.type === 'url_verification' && typeof rec.challenge === 'string') {
    return { kind: 'challenge', challenge: rec.challenge };
  }
  if (rec.header?.event_type !== 'im.message.receive_v1') return undefined;
  const msg = rec.event?.message;
  if (!msg || msg.message_type !== 'text' || typeof msg.chat_id !== 'string' || typeof msg.message_id !== 'string') {
    return undefined;
  }
  const senderOpenId = rec.event?.sender?.sender_id?.open_id ?? rec.event?.sender?.sender_id?.user_id;
  if (typeof senderOpenId !== 'string' || senderOpenId === '') return undefined;
  let text = '';
  if (typeof msg.content === 'string') {
    try {
      const parsed = JSON.parse(msg.content) as { text?: unknown };
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch {
      return undefined;
    }
  }
  if (text.trim() === '') return undefined;
  return {
    kind: 'message',
    messageKey: `feishu:${msg.message_id}`,
    chatKey: msg.chat_id,
    senderId: senderOpenId,
    text,
    addressed: true,
  };
}

export function createFeishuAdapter(options: FeishuAdapterOptions): ImAdapter & {
  sendCard(message: Omit<ImOutboundMessage, 'text'>, card: Record<string, unknown>): Promise<{ readonly platformRef?: string }>;
  verifyEventSignature(timestamp: string, nonce: string, rawBody: string, signature: string): boolean;
  decodeEvent(rawBody: string): unknown;
} {
  const id = options.id ?? 'feishu';
  const baseUrl = checkedAdapterBaseUrl(options.apiBaseUrl ?? 'https://open.feishu.cn', options.allowInsecureLoopback === true);
  const timeoutMs = options.timeoutMs ?? 10_000;

  let cachedToken: { readonly value: string; readonly expiresAt: number } | undefined;

  async function requireToken(): Promise<string> {
    if (options.tokenEnv !== undefined) {
      const token = process.env[options.tokenEnv];
      if (!token || token.trim().length === 0) {
        throw new KernelError('im_feishu_token_missing', { detail: options.tokenEnv });
      }
      return token.trim();
    }
    if (options.appIdEnv !== undefined && options.appSecretEnv !== undefined) {
      if (cachedToken !== undefined && cachedToken.expiresAt > Date.now() + 30_000) {
        return cachedToken.value;
      }
      const appId = process.env[options.appIdEnv]?.trim();
      const appSecret = process.env[options.appSecretEnv]?.trim();
      if (!appId || !appSecret) {
        throw new KernelError('im_feishu_token_missing', { detail: `${options.appIdEnv}/${options.appSecretEnv}` });
      }
      const response = await fetch(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new KernelError('im_feishu_auth_failed', { detail: String(response.status) });
      }
      const data = await response.json() as { code?: number; tenant_access_token?: string; expire?: number };
      if (data.code !== 0 || typeof data.tenant_access_token !== 'string' || data.tenant_access_token.length === 0) {
        throw new KernelError('im_feishu_auth_rejected', { detail: String(data.code) });
      }
      cachedToken = {
        value: data.tenant_access_token,
        expiresAt: Date.now() + (typeof data.expire === 'number' && data.expire > 0 ? data.expire * 1000 : 3_600_000),
      };
      return cachedToken.value;
    }
    throw new KernelError('im_feishu_token_missing', { detail: 'configure tokenEnv or appIdEnv+appSecretEnv' });
  }

  async function postMessage(
    chatKey: string,
    msgType: 'text' | 'interactive',
    content: Record<string, unknown>,
    replyToMessageKey?: string,
  ): Promise<{ readonly platformRef?: string }> {
    const token = await requireToken();
    const isReply = typeof replyToMessageKey === 'string' && replyToMessageKey.length > 0;
    const url = isReply
      ? `${baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(replyToMessageKey)}/reply`
      : `${baseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`;
    const body = isReply
      ? { msg_type: msgType, content: JSON.stringify(content) }
      : { receive_id: chatKey, msg_type: msgType, content: JSON.stringify(content) };
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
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
  }

  return {
    id,
    sendMessage(message: ImOutboundMessage): Promise<{ readonly platformRef?: string }> {
      return postMessage(message.chatKey, 'text', { text: message.text }, message.replyToMessageKey);
    },
    sendCard(message: Omit<ImOutboundMessage, 'text'>, card: Record<string, unknown>): Promise<{ readonly platformRef?: string }> {
      return postMessage(message.chatKey, 'interactive', card, message.replyToMessageKey);
    },
    decodeEvent(rawBody) {
      const body: unknown = JSON.parse(rawBody);
      if (typeof body !== 'object' || body === null || !('encrypt' in body)) return body;
      const key = options.encryptKeyEnv && process.env[options.encryptKeyEnv];
      if (!key?.trim() || typeof body.encrypt !== 'string') throw new KernelError('im_feishu_invalid_envelope');
      const bytes = Buffer.from(body.encrypt, 'base64');
      const decipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), bytes.subarray(0, 16));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString('utf8'));
    },
    verifyEventSignature(timestamp: string, nonce: string, rawBody: string, signature: string): boolean {
      const encryptKey = options.encryptKeyEnv ? process.env[options.encryptKeyEnv] : undefined;
      if (!encryptKey?.trim() || !timestamp.trim() || !nonce.trim()) return false;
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
