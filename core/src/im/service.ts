/**
 * @experimental Unified IM automation service with strict allowlist admission,
 * SQLite inbound deduplication, idempotent outbound receipts (`uncertain` never
 * auto-retried), SSRF-safe media fetching, and `source = 'im'` permission isolation.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';
import { KernelError } from '../errors.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type {
  ImAdapter,
  ImAllowlist,
  ImApprovalReplyRequest,
  ImInboundMessage,
  ImInboundResult,
  ImOutboundMessage,
  ImReceipt,
  ImReceiptStatus,
  ImService,
  ImServiceStatus,
} from './types.js';

export interface ImServiceOptions {
  readonly db?: SqliteDatabase;
  readonly allowlist?: ImAllowlist;
  readonly onDispatch?: (message: ImInboundMessage & { readonly source: 'im' }) => Promise<void> | void;
  readonly now?: () => number;
  readonly maxMediaBytes?: number;
}

const DEFAULT_MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const DEFAULT_MEDIA_TIMEOUT_MS = 10_000;

export function contentHashOfOutbound(message: ImOutboundMessage): string {
  const canonical = JSON.stringify({
    chatKey: message.chatKey,
    replyToMessageKey: message.replyToMessageKey ?? null,
    text: message.text,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function isDisallowedIpv4(addr: string): boolean {
  const parts = addr.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // unspecified 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isDisallowedIpv6(addr: string): boolean {
  const lower = addr.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // link-local
  if (lower.startsWith('ff')) return true; // multicast
  if (lower.startsWith('::ffff:')) {
    const v4 = lower.slice('::ffff:'.length);
    if (isIPv4(v4)) return isDisallowedIpv4(v4);
  }
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

function assertSafeIp(ip: string): void {
  if (isIPv4(ip)) {
    if (isDisallowedIpv4(ip)) throw new KernelError('im_media_ssrf_blocked', { detail: ip });
    return;
  }
  if (isIPv6(ip)) {
    if (isDisallowedIpv6(ip)) throw new KernelError('im_media_ssrf_blocked', { detail: ip });
    return;
  }
  throw new KernelError('im_media_ssrf_blocked', { detail: ip });
}

async function assertSafeMediaUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new KernelError('im_media_url_invalid', { detail: rawUrl });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new KernelError('im_media_protocol_blocked', { detail: parsed.protocol });
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isLoopbackHostname(hostname)) {
    throw new KernelError('im_media_ssrf_blocked', { detail: hostname });
  }
  if (isIPv4(hostname) || isIPv6(hostname)) {
    assertSafeIp(hostname);
    return parsed;
  }
  const records = await lookup(hostname, { all: true });
  if (records.length === 0) {
    throw new KernelError('im_media_dns_failed', { detail: hostname });
  }
  for (const record of records) {
    assertSafeIp(record.address);
  }
  return parsed;
}

interface RawReceiptRow {
  operation_id: string;
  chat_key: string;
  content_hash: string;
  status: ImReceiptStatus;
  platform_ref: string | null;
  created_at: number;
  updated_at: number;
}

function receiptFromRow(row: RawReceiptRow, reused: boolean): ImReceipt {
  return {
    operationId: row.operation_id,
    chatKey: row.chat_key,
    contentHash: row.content_hash,
    status: row.status,
    platformRef: row.platform_ref,
    reused,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create the unified IM automation service.
 */
export function createImService(options: ImServiceOptions = {}): ImService {
  const db = options.db;
  const allowlist: ImAllowlist = Object.freeze({
    allowedChatIds: Object.freeze([...(options.allowlist?.allowedChatIds ?? [])]),
    allowedSenderIds: Object.freeze([...(options.allowlist?.allowedSenderIds ?? [])]),
  });
  const allowedChats = new Set(allowlist.allowedChatIds);
  const allowedSenders = new Set(allowlist.allowedSenderIds);
  const now = options.now ?? Date.now;
  const maxMediaBytes = options.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;
  const adapters = new Map<string, ImAdapter>();

  function requireDb(): SqliteDatabase {
    if (!db) throw new KernelError('im_database_required');
    return db;
  }

  function assertApprovalBoundary(request: ImApprovalReplyRequest): void {
    if (request.source !== 'im') {
      throw new KernelError('im_source_invalid');
    }
    if (request.rememberScope !== undefined || request.rememberTarget !== undefined) {
      throw new KernelError('policy_memory_trusted_user_required');
    }
  }

  return {
    allowlist,
    registerAdapter(adapter: ImAdapter): void {
      adapters.set(adapter.id, adapter);
    },
    async ingestInbound(message: ImInboundMessage): Promise<ImInboundResult> {
      const database = requireDb();
      if (!message.grantId || message.grantId.trim().length === 0) {
        return {
          accepted: false,
          deduplicated: false,
          reason: 'missing_grant',
          source: 'im',
          messageKey: message.messageKey,
          grantId: message.grantId,
        };
      }
      if (!allowedChats.has(message.chatKey) || !allowedSenders.has(message.senderId)) {
        return {
          accepted: false,
          deduplicated: false,
          reason: 'not_allowlisted',
          source: 'im',
          messageKey: message.messageKey,
          grantId: message.grantId,
        };
      }

      const inserted = database.transaction((tx) => {
        const existing = tx.prepare('SELECT message_key FROM im_messages WHERE message_key = ?;').get(message.messageKey);
        if (existing !== undefined) return false;
        tx.prepare(`
          INSERT INTO im_messages (
            message_key, chat_key, seq, source_id, sender_id, addressed, dispatch_state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?);
        `).run(
          message.messageKey,
          message.chatKey,
          message.seq,
          message.sourceId,
          message.senderId,
          message.addressed ? 1 : 0,
          now(),
        );
        return true;
      });

      if (!inserted) {
        return {
          accepted: false,
          deduplicated: true,
          source: 'im',
          messageKey: message.messageKey,
          grantId: message.grantId,
        };
      }

      if (options.onDispatch !== undefined) {
        await options.onDispatch({ ...message, source: 'im' });
        database.prepare("UPDATE im_messages SET dispatch_state = 'dispatched' WHERE message_key = ?;").run(message.messageKey);
      }

      return {
        accepted: true,
        deduplicated: false,
        source: 'im',
        messageKey: message.messageKey,
        grantId: message.grantId,
      };
    },
    async sendOutbound(adapterId: string, message: ImOutboundMessage): Promise<ImReceipt> {
      const database = requireDb();
      const adapter = adapters.get(adapterId);
      if (!adapter) throw new KernelError('im_adapter_not_found', { detail: adapterId });
      if (!message.operationId || message.operationId.trim().length === 0) {
        throw new KernelError('im_operation_id_required');
      }

      const contentHash = contentHashOfOutbound(message);
      const ts = now();
      const existing = database.transaction((tx) => {
        const row = tx.prepare('SELECT * FROM im_receipts WHERE operation_id = ?;').get(message.operationId) as unknown as RawReceiptRow | undefined;
        if (row !== undefined) {
          if (row.content_hash !== contentHash) {
            throw new KernelError('im_operation_conflict', { detail: message.operationId });
          }
          return row;
        }
        tx.prepare(`
          INSERT INTO im_receipts (operation_id, chat_key, content_hash, status, platform_ref, created_at, updated_at)
          VALUES (?, ?, ?, 'uncertain', NULL, ?, ?);
        `).run(message.operationId, message.chatKey, contentHash, ts, ts);
        return undefined;
      });

      if (existing !== undefined) {
        return receiptFromRow(existing, true);
      }

      // Send exactly once. Any timeout/transport failure leaves the receipt as `uncertain` and never retries.
      try {
        const sent = await adapter.sendMessage(message);
        const updatedAt = now();
        database.prepare(`
          UPDATE im_receipts SET status = 'confirmed', platform_ref = ?, updated_at = ?
          WHERE operation_id = ?;
        `).run(sent.platformRef ?? null, updatedAt, message.operationId);
        const finalRow = database.prepare('SELECT * FROM im_receipts WHERE operation_id = ?;').get(message.operationId) as unknown as RawReceiptRow;
        return receiptFromRow(finalRow, false);
      } catch {
        const updatedAt = now();
        database.prepare(`
          UPDATE im_receipts SET status = 'uncertain', updated_at = ?
          WHERE operation_id = ?;
        `).run(updatedAt, message.operationId);
        const uncertainRow = database.prepare('SELECT * FROM im_receipts WHERE operation_id = ?;').get(message.operationId) as unknown as RawReceiptRow;
        return receiptFromRow(uncertainRow, false);
      }
    },
    async fetchMedia(rawUrl: string, timeoutMs = DEFAULT_MEDIA_TIMEOUT_MS) {
      const parsed = await assertSafeMediaUrl(rawUrl);
      const response = await fetch(parsed, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new KernelError('im_media_redirect_blocked', { detail: String(response.status) });
      }
      if (!response.ok) {
        throw new KernelError('im_media_fetch_failed', { detail: String(response.status) });
      }
      const arrayBuf = await response.arrayBuffer();
      if (arrayBuf.byteLength > maxMediaBytes) {
        throw new KernelError('im_media_too_large', { detail: String(arrayBuf.byteLength) });
      }
      return {
        url: parsed.toString(),
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
        bytes: new Uint8Array(arrayBuf),
      };
    },
    assertApprovalBoundary,
    status(): ImServiceStatus {
      const receiptsByStatus: Record<ImReceiptStatus, number> = {
        confirmed: 0,
        failed: 0,
        partial: 0,
        uncertain: 0,
      };
      let pendingMessages = 0;
      if (db) {
        const pendingRow = db.prepare("SELECT COUNT(*) AS count FROM im_messages WHERE dispatch_state = 'pending';").get() as { count?: number } | undefined;
        pendingMessages = typeof pendingRow?.count === 'number' ? pendingRow.count : 0;
        const receiptRows = db.prepare('SELECT status, COUNT(*) AS count FROM im_receipts GROUP BY status;').all() as unknown as { status: ImReceiptStatus; count: number }[];
        for (const row of receiptRows) {
          if (row.status in receiptsByStatus) {
            receiptsByStatus[row.status] = row.count;
          }
        }
      }
      return {
        adapters: [...adapters.keys()],
        allowlistChats: allowedChats.size,
        allowlistSenders: allowedSenders.size,
        pendingMessages,
        receiptsByStatus,
      };
    },
  };
}
