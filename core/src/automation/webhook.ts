/**
 * @experimental Fail-closed HMAC-SHA256 Webhook gateway bound to 127.0.0.1 by default.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { getAutomation, type AutomationRecord } from './cron.js';

export const DEFAULT_WEBHOOK_HOST = '127.0.0.1';
export const DEFAULT_WEBHOOK_MAX_SKEW_MS = 300_000;
export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

export interface WebhookTriggerContext {
  readonly automation: AutomationRecord;
  readonly eventId: string;
  readonly timestamp: number;
  readonly rawBody: string;
  readonly payload: unknown;
}

export interface WebhookTriggerResult {
  readonly status: 'succeeded' | 'failed';
  readonly sessionId?: string;
  readonly runId?: string;
}

export interface WebhookServerOptions {
  readonly db: SqliteDatabase;
  readonly secretEnv: string;
  readonly host?: string;
  readonly port?: number;
  readonly maxSkewMs?: number;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  readonly validateGrant: (automation: AutomationRecord) => Promise<void> | void;
  readonly onTrigger: (context: WebhookTriggerContext) => Promise<WebhookTriggerResult> | WebhookTriggerResult;
}

export interface WebhookServer {
  readonly url: string;
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

function writeJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function computeSignature(
  secret: string,
  timestamp: string,
  automationId: string,
  eventId: string,
  rawBody: Buffer,
): Buffer {
  return createHmac('sha256', secret)
    .update(timestamp)
    .update('.')
    .update(automationId)
    .update('.')
    .update(eventId)
    .update('.')
    .update(rawBody)
    .digest();
}

function parseHexSignature(headerValue: string): Buffer | undefined {
  const cleaned = headerValue.trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-f]{64}$/i.test(cleaned)) return undefined;
  return Buffer.from(cleaned, 'hex');
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error('webhook_body_too_large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('aborted', () => fail(Object.assign(new Error('webhook_body_aborted'), { statusCode: 400 })));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => fail(Object.assign(error instanceof Error ? error : new Error(String(error)), { statusCode: 400 })));
  });
}

function extractEventId(req: IncomingMessage, parsed: unknown): string | undefined {
  const header = req.headers['x-ligule-event-id'];
  if (typeof header === 'string' && header.trim().length > 0 && header.trim().length <= 200) {
    return header.trim();
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const candidate = (parsed as Record<string, unknown>).eventId;
    if (typeof candidate === 'string' && candidate.trim().length > 0 && candidate.trim().length <= 200) {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * Start a fail-closed HMAC-SHA256 webhook server bound to `127.0.0.1` by default.
 */
export async function createWebhookServer(options: WebhookServerOptions): Promise<WebhookServer> {
  const {
    db,
    secretEnv,
    host = DEFAULT_WEBHOOK_HOST,
    port = 0,
    maxSkewMs = DEFAULT_WEBHOOK_MAX_SKEW_MS,
    maxBodyBytes = DEFAULT_WEBHOOK_MAX_BODY_BYTES,
    now = Date.now,
    validateGrant,
    onTrigger,
  } = options;

  const server: Server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'webhook_method_not_allowed' });
        return;
      }
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      const match = /^\/webhooks\/([A-Za-z0-9._-]+)$/.exec(urlPath);
      if (!match) {
        writeJson(res, 404, { ok: false, error: 'webhook_not_found' });
        return;
      }
      const automationId = match[1]!;

      let rawBody: Buffer;
      try {
        rawBody = await readRawBody(req, maxBodyBytes);
      } catch (readError) {
        const statusCode = (readError as { statusCode?: number } | undefined)?.statusCode === 413 ? 413 : 400;
        const code = statusCode === 413 ? 'webhook_body_too_large' : 'webhook_body_read_failed';
        writeJson(res, statusCode, { ok: false, error: code });
        return;
      }

      const secret = process.env[secretEnv];
      if (!secret || secret.length === 0) {
        writeJson(res, 403, { ok: false, error: 'webhook_secret_missing' });
        return;
      }

      const tsHeader = req.headers['x-ligule-timestamp'];
      if (typeof tsHeader !== 'string' || !/^\d+$/.test(tsHeader.trim())) {
        writeJson(res, 401, { ok: false, error: 'webhook_timestamp_missing' });
        return;
      }
      const timestampStr = tsHeader.trim();
      const timestamp = Number.parseInt(timestampStr, 10);
      if (!Number.isSafeInteger(timestamp) || Math.abs(now() - timestamp) > maxSkewMs) {
        writeJson(res, 401, { ok: false, error: 'webhook_timestamp_expired' });
        return;
      }

      const rawText = rawBody.toString('utf8');
      let payload: unknown = null;
      if (rawText.trim().length > 0) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          writeJson(res, 400, { ok: false, error: 'webhook_json_invalid' });
          return;
        }
      }

      const eventId = extractEventId(req, payload);
      if (!eventId) {
        writeJson(res, 400, { ok: false, error: 'webhook_event_id_required' });
        return;
      }

      const sigHeader = req.headers['x-ligule-signature'];
      if (typeof sigHeader !== 'string') {
        writeJson(res, 401, { ok: false, error: 'webhook_signature_missing' });
        return;
      }
      const provided = parseHexSignature(sigHeader);
      const expected = computeSignature(secret, timestampStr, automationId, eventId, rawBody);
      if (provided === undefined || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        writeJson(res, 401, { ok: false, error: 'webhook_signature_invalid' });
        return;
      }

      const automation = getAutomation(db, automationId);
      if (!automation || automation.kind !== 'webhook' || !automation.enabled) {
        writeJson(res, 404, { ok: false, error: 'webhook_automation_not_found' });
        return;
      }

      try {
        await validateGrant(automation);
      } catch {
        writeJson(res, 403, { ok: false, error: 'webhook_grant_invalid' });
        return;
      }

      const createdAt = now();
      const existingDelivery = db.transaction((tx) => {
        const existing = tx.prepare(
          'SELECT event_id, session_id, run_id, status FROM automation_deliveries WHERE automation_id = ? AND event_id = ?;',
        ).get(automationId, eventId) as unknown as {
          event_id: string;
          session_id: string | null;
          run_id: string | null;
          status: string;
        } | undefined;
        if (existing !== undefined) return existing;
        tx.prepare(`
          INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at)
          VALUES (?, ?, NULL, NULL, 'accepted', ?);
        `).run(eventId, automationId, createdAt);
        return undefined;
      });

      if (existingDelivery !== undefined) {
        if (existingDelivery.status === 'succeeded') {
          writeJson(res, 200, {
            ok: true,
            deduplicated: true,
            eventId,
            status: 'succeeded',
            ...(existingDelivery.session_id === null ? {} : { sessionId: existingDelivery.session_id }),
            ...(existingDelivery.run_id === null ? {} : { runId: existingDelivery.run_id }),
          });
        } else if (existingDelivery.status === 'accepted') {
          writeJson(res, 202, { ok: true, deduplicated: true, eventId, status: 'accepted' });
        } else {
          writeJson(res, 409, {
            ok: false,
            deduplicated: true,
            eventId,
            status: existingDelivery.status,
            error: 'webhook_delivery_not_succeeded',
          });
        }
        return;
      }

      let result: WebhookTriggerResult;
      try {
        result = await onTrigger({ automation, eventId, timestamp, rawBody: rawText, payload });
      } catch (error) {
        process.stderr.write(`webhook_trigger_failed (${automationId}/${eventId}): ${error instanceof Error ? error.message : String(error)}\n`);
        db.prepare(`
          UPDATE automation_deliveries
          SET status = 'failed'
          WHERE automation_id = ? AND event_id = ?;
        `).run(automationId, eventId);
        db.prepare(`
          UPDATE automations
          SET last_run_at = ?, last_status = 'failed', updated_at = ?
          WHERE id = ?;
        `).run(createdAt, createdAt, automationId);
        writeJson(res, 500, { ok: false, error: 'webhook_trigger_failed', eventId });
        return;
      }
      db.prepare(`
        UPDATE automation_deliveries
        SET session_id = ?, run_id = ?, status = ?
        WHERE automation_id = ? AND event_id = ?;
      `).run(result.sessionId ?? null, result.runId ?? null, result.status, automationId, eventId);
      db.prepare(`
        UPDATE automations
        SET last_run_at = ?, last_status = ?, updated_at = ?
        WHERE id = ?;
      `).run(createdAt, result.status, createdAt, automationId);

      writeJson(res, 200, {
        ok: true,
        deduplicated: false,
        eventId,
        status: result.status,
        ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
        ...(result.runId === undefined ? {} : { runId: result.runId }),
      });
    } catch (error) {
      process.stderr.write(`webhook_internal_error: ${error instanceof Error ? error.message : String(error)}\n`);
      if (!res.headersSent) {
        writeJson(res, 500, { ok: false, error: 'webhook_internal_error' });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Helper to sign a webhook payload using HMAC-SHA256(timestamp + "." + automationId + "." + eventId + "." + rawBody).
 */
export function signWebhookPayload(
  secret: string,
  timestamp: number,
  rawBody: string | Buffer,
  automationId: string,
  eventId: string,
): string {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  return `sha256=${computeSignature(secret, String(timestamp), automationId, eventId, body).toString('hex')}`;
}
