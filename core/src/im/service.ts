/**
 * @experimental Unified IM automation service with strict allowlist admission,
 * SQLite inbound deduplication, idempotent outbound receipts (`uncertain` never
 * auto-retried), SSRF-safe media fetching, and `source = 'im'` permission isolation.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { classifyAddress, requestNetworkBinaryTarget, resolveTarget } from '../capability/network.js';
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
  readonly validateGrant?: (grantId: string) => Promise<void> | void;
  readonly onDispatch?: (message: ImInboundMessage & { readonly source: 'im' }) => Promise<void | { sessionId?: string; runId?: string; errorCode?: string }> | void | { sessionId?: string; runId?: string; errorCode?: string };
  readonly deferredInboundDispatch?: boolean;
  readonly now?: () => number;
  readonly maxMediaBytes?: number;
}

const DEFAULT_MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const DEFAULT_MEDIA_TIMEOUT_MS = 10_000;

export function contentHashOfOutbound(message: ImOutboundMessage, adapterId?: string): string {
  const canonical = JSON.stringify({
    ...(adapterId === undefined ? {} : { adapterId }),
    chatKey: message.chatKey,
    replyToMessageKey: message.replyToMessageKey ?? null,
    text: message.text,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost') return true;
  return classifyAddress(lower) === 'loopback';
}

async function resolveSafeMediaTarget(rawUrl: string) {
  const target = await resolveTarget(rawUrl);
  if (target.failure !== undefined || (target.scheme !== 'http:' && target.scheme !== 'https:')) {
    const isProtocol = (() => {
      try {
        const parsed = new URL(rawUrl);
        return parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
      } catch {
        return false;
      }
    })();
    if (isProtocol) {
      throw new KernelError('im_media_protocol_blocked', { detail: rawUrl });
    }
    throw new KernelError('im_media_url_invalid', { detail: rawUrl });
  }
  if (target.class !== 'public') {
    throw new KernelError('im_media_ssrf_blocked', { detail: target.class });
  }
  return target;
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

  let closed = false;
  const activeOperations = new Set<Promise<unknown>>();
  const activeOpStorage = new AsyncLocalStorage<Promise<void>>();
  let draining = false;
  let drainRequested = false;

  function trackOperation<T>(fn: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new KernelError('im_service_closed'));
    let resolveTracked!: () => void;
    const tracked = new Promise<void>((resolve) => { resolveTracked = resolve; });
    activeOperations.add(tracked);
    const promise = Promise.resolve().then(() => activeOpStorage.run(tracked, fn));
    promise.then(
      () => { activeOperations.delete(tracked); resolveTracked(); },
      () => { activeOperations.delete(tracked); resolveTracked(); },
    );
    return promise;
  }

  function drainInbound(): void {
    if (closed || options.deferredInboundDispatch !== true || options.onDispatch === undefined) return;
    if (draining) { drainRequested = true; return; }
    draining = true;
    void trackOperation(async () => {
      const database = requireDb();
      while (!closed) {
        const message = database.transaction(tx => {
          const row = tx.prepare(`SELECT message_key AS messageKey, chat_key AS chatKey, seq,
            source_id AS sourceId, sender_id AS senderId, addressed, body AS text, grant_id AS grantId
            FROM im_messages WHERE dispatch_state = 'pending' AND body IS NOT NULL AND grant_id IS NOT NULL
            ORDER BY retry_at, created_at, message_key LIMIT 1;`).get() as unknown as (Omit<ImInboundMessage, 'addressed'> & { addressed: number }) | undefined;
          if (row === undefined) return undefined;
          const claim = tx.prepare("UPDATE im_messages SET dispatch_state = 'dispatching', attempts = attempts + 1 WHERE message_key = ? AND dispatch_state = 'pending';").run(row.messageKey);
          return Number(claim.changes) === 1 ? { ...row, addressed: Boolean(row.addressed) } : undefined;
        });
        if (message === undefined) break;
        try {
          if (!allowedChats.has(message.chatKey) || !allowedSenders.has(message.senderId)) throw new KernelError('im_not_allowlisted');
          await options.validateGrant?.(message.grantId);
          const outcome = await options.onDispatch!({ ...message, source: 'im' });
          database.prepare("UPDATE im_messages SET dispatch_state = ?, session_id = ?, run_id = ?, error_code = ? WHERE message_key = ? AND dispatch_state = 'dispatching';").run(outcome?.errorCode === undefined ? 'dispatched' : 'failed', outcome?.sessionId ?? null, outcome?.runId ?? null, outcome?.errorCode ?? null, message.messageKey);
        } catch (error) {
          // Once dispatch is claimed, its effects may have occurred. Never rerun it automatically.
          const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'im_dispatch_failed';
          database.prepare("UPDATE im_messages SET dispatch_state = 'failed', error_code = ? WHERE message_key = ? AND dispatch_state = 'dispatching';").run(code, message.messageKey);
        }
      }
    }).catch(error => { process.stderr.write(`im_inbound_drain_failed: ${String(error)}\n`); }).finally(() => {
      draining = false;
      if (drainRequested) { drainRequested = false; drainInbound(); }
    });
  }

  return {
    allowlist,
    registerAdapter(adapter: ImAdapter): void {
      adapters.set(adapter.id, adapter);
    },
    ingestInbound(message: ImInboundMessage): Promise<ImInboundResult> {
      return trackOperation(async () => {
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
      if (options.validateGrant !== undefined) {
        try {
          await options.validateGrant(message.grantId);
        } catch {
          return {
            accepted: false,
            deduplicated: false,
            reason: 'missing_grant',
            source: 'im',
            messageKey: message.messageKey,
            grantId: message.grantId,
          };
        }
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

      if (options.deferredInboundDispatch === true) {
        const inserted = database.prepare(`INSERT OR IGNORE INTO im_messages
          (message_key, chat_key, seq, source_id, sender_id, addressed, dispatch_state, created_at, body, grant_id)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?);`).run(message.messageKey, message.chatKey, message.seq,
          message.sourceId, message.senderId, message.addressed ? 1 : 0, now(), message.text, message.grantId);
        drainInbound();
        const accepted = Number(inserted.changes) === 1;
        return { accepted, deduplicated: !accepted, source: 'im', messageKey: message.messageKey, grantId: message.grantId };
      }

      const canDispatch = options.onDispatch !== undefined;
      const claimed = database.transaction((tx) => {
        const existing = tx.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?;')
          .get(message.messageKey) as unknown as { dispatch_state: string } | undefined;
        if (existing === undefined) {
          tx.prepare(`
            INSERT INTO im_messages (
              message_key, chat_key, seq, source_id, sender_id, addressed, dispatch_state, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
          `).run(
            message.messageKey,
            message.chatKey,
            message.seq,
            message.sourceId,
            message.senderId,
            message.addressed ? 1 : 0,
            canDispatch ? 'dispatching' : 'pending',
            now(),
          );
          return true;
        }
        if (existing.dispatch_state === 'pending' && canDispatch) {
          const updated = tx.prepare(
            "UPDATE im_messages SET dispatch_state = 'dispatching' WHERE message_key = ? AND dispatch_state = 'pending';",
          ).run(message.messageKey);
          return Number(updated.changes) > 0;
        }
        return false;
      });

      if (!claimed) {
        return {
          accepted: false,
          deduplicated: true,
          source: 'im',
          messageKey: message.messageKey,
          grantId: message.grantId,
        };
      }

      if (options.onDispatch !== undefined) {
        try {
          await options.onDispatch({ ...message, source: 'im' });
        } catch (error) {
          database.prepare("UPDATE im_messages SET dispatch_state = 'pending' WHERE message_key = ? AND dispatch_state = 'dispatching';").run(message.messageKey);
          throw error;
        }
        database.prepare("UPDATE im_messages SET dispatch_state = 'dispatched' WHERE message_key = ? AND dispatch_state = 'dispatching';").run(message.messageKey);
      }

      return {
        accepted: true,
        deduplicated: false,
        source: 'im',
        messageKey: message.messageKey,
        grantId: message.grantId,
      };
      });
    },
    sendOutbound(adapterId: string, message: ImOutboundMessage): Promise<ImReceipt> {
      return trackOperation(async () => {
      const database = requireDb();
      const adapter = adapters.get(adapterId);
      if (!adapter) throw new KernelError('im_adapter_not_found', { detail: adapterId });
      if (!message.operationId || message.operationId.trim().length === 0) {
        throw new KernelError('im_operation_id_required');
      }

      const contentHash = contentHashOfOutbound(message, adapterId);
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
      // Pre-send configuration errors (missing token, insecure URL) remove the pending row so the caller can fix config and retry.
      try {
        const sent = await adapter.sendMessage(message);
        const updatedAt = now();
        database.prepare(`
          UPDATE im_receipts SET status = 'confirmed', platform_ref = ?, updated_at = ?
          WHERE operation_id = ?;
        `).run(sent.platformRef ?? null, updatedAt, message.operationId);
        const finalRow = database.prepare('SELECT * FROM im_receipts WHERE operation_id = ?;').get(message.operationId) as unknown as RawReceiptRow;
        return receiptFromRow(finalRow, false);
      } catch (error) {
        const code = error instanceof KernelError ? error.code : undefined;
        if (
          code === 'im_telegram_token_missing'
          || code === 'im_feishu_token_missing'
          || code === 'im_feishu_auth_failed'
          || code === 'im_feishu_auth_rejected'
          || code === 'im_adapter_insecure_url'
        ) {
          database.prepare('DELETE FROM im_receipts WHERE operation_id = ? AND status = \'uncertain\';').run(message.operationId);
          throw error;
        }
        const updatedAt = now();
        database.prepare(`
          UPDATE im_receipts SET status = 'uncertain', updated_at = ?
          WHERE operation_id = ?;
        `).run(updatedAt, message.operationId);
        const uncertainRow = database.prepare('SELECT * FROM im_receipts WHERE operation_id = ?;').get(message.operationId) as unknown as RawReceiptRow;
        return receiptFromRow(uncertainRow, false);
      }
      });
    },
    async fetchMedia(rawUrl: string, timeoutMs = DEFAULT_MEDIA_TIMEOUT_MS) {
      const target = await resolveSafeMediaTarget(rawUrl);
      let response: Awaited<ReturnType<typeof requestNetworkBinaryTarget>>;
      try {
        response = await requestNetworkBinaryTarget(target, {
          method: 'GET',
          maxBytes: maxMediaBytes,
          timeoutMs,
        });
      } catch (error) {
        if (error instanceof KernelError && error.code === 'network_redirect_denied') {
          throw new KernelError('im_media_redirect_blocked', { detail: error.detail });
        }
        throw error;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new KernelError('im_media_fetch_failed', { detail: String(response.status) });
      }
      return {
        url: target.url,
        contentType: response.contentType || 'application/octet-stream',
        bytes: response.bytes,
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
        const pendingRow = db.prepare("SELECT COUNT(*) AS count FROM im_messages WHERE dispatch_state IN ('pending', 'dispatching');").get() as { count?: number } | undefined;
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
    open(): void {
      closed = false;
      drainInbound();
    },
    async close(): Promise<void> {
      const currentOp = activeOpStorage.getStore();
      if (currentOp !== undefined && activeOperations.has(currentOp)) {
        throw new KernelError('im_close_reentrant_forbidden');
      }
      closed = true;
      if (activeOperations.size > 0) {
        await Promise.allSettled([...activeOperations]);
      }
    },
  };
}
