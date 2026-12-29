/**
 * @experimental Durable Cron scheduler backed by SQLite `automations` and
 * `DurableEngine.sleepUntil`.
 */
import { randomUUID } from 'node:crypto';
import type { DurableEngine } from '../durable/engine.js';
import type { DurableTaskRecord } from '../durable/types.js';
import { KernelError } from '../errors.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export const CRON_TASK_KIND = 'automation.cron';

export type AutomationKind = 'cron' | 'webhook';

export interface AutomationRecord {
  readonly id: string;
  readonly kind: AutomationKind;
  readonly name: string;
  readonly workspaceIdentity: string;
  readonly scheduleExpr: string | null;
  readonly grantId: string;
  readonly promptTemplate: string;
  readonly enabled: boolean;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
  readonly lastStatus: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AddAutomationInput {
  readonly id?: string;
  readonly kind: AutomationKind;
  readonly name: string;
  readonly workspaceIdentity: string;
  readonly scheduleExpr?: string | null;
  readonly grantId: string;
  readonly promptTemplate: string;
  readonly enabled?: boolean;
  readonly now?: number;
}

export interface ParsedCronExpression {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

function parseNumber(raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new KernelError('automation_cron_invalid', { detail: `invalid cron token: ${raw}` });
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new KernelError('automation_cron_invalid', { detail: `cron value ${raw} out of range [${min}, ${max}]` });
  }
  return value;
}

function parseCronField(field: string, min: number, max: number): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  if (trimmed.length === 0) {
    throw new KernelError('automation_cron_invalid', { detail: 'empty cron field' });
  }
  const wildcard = trimmed === '*';
  const values = new Set<number>();
  for (const part of trimmed.split(',')) {
    if (part.length === 0) {
      throw new KernelError('automation_cron_invalid', { detail: `empty segment in ${field}` });
    }
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) {
      throw new KernelError('automation_cron_invalid', { detail: `invalid step syntax: ${part}` });
    }
    const rangePart = stepSplit[0]!;
    const step = stepSplit.length === 2 ? parseNumber(stepSplit[1]!, 1, max - min + 1) : 1;

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) {
        throw new KernelError('automation_cron_invalid', { detail: `invalid range: ${rangePart}` });
      }
      start = parseNumber(bounds[0]!, min, max);
      end = parseNumber(bounds[1]!, min, max);
      if (start > end) {
        throw new KernelError('automation_cron_invalid', { detail: `range start > end: ${rangePart}` });
      }
    } else {
      start = parseNumber(rangePart, min, max);
      end = stepSplit.length === 2 ? max : start;
    }
    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }
  if (values.size === 0) {
    throw new KernelError('automation_cron_invalid', { detail: `no values matched field: ${field}` });
  }
  return { values, wildcard };
}

/**
 * Parse and strictly validate a standard 5-field UTC cron expression:
 * `minute hour day-of-month month day-of-week`.
 */
export function parseCronExpression(expr: string): ParsedCronExpression {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new KernelError('automation_cron_invalid', { detail: `expected 5 fields, got ${fields.length}` });
  }
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const daysOfMonth = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const daysOfWeek = parseCronField(fields[4]!, 0, 6);
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    dayOfMonthWildcard: daysOfMonth.wildcard,
    dayOfWeekWildcard: daysOfWeek.wildcard,
  };
}

/**
 * Compute the next UTC timestamp (ms) matching `expr` strictly after `afterMs`.
 */
export function nextCronTime(expr: string, afterMs: number): number {
  const parsed = parseCronExpression(expr);
  const candidate = new Date(afterMs);
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);

  const maxLimitMs = afterMs + 4 * 366 * 24 * 60 * 60 * 1000;
  while (candidate.getTime() <= maxLimitMs) {
    if (!parsed.months.has(candidate.getUTCMonth() + 1)) {
      candidate.setUTCMonth(candidate.getUTCMonth() + 1, 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = parsed.daysOfMonth.has(candidate.getUTCDate());
    const dowMatch = parsed.daysOfWeek.has(candidate.getUTCDay());
    const dayOk = (!parsed.dayOfMonthWildcard && !parsed.dayOfWeekWildcard)
      ? (domMatch || dowMatch)
      : (domMatch && dowMatch);
    if (!dayOk) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(candidate.getUTCHours())) {
      candidate.setUTCHours(candidate.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(candidate.getUTCMinutes())) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return candidate.getTime();
  }
  throw new KernelError('automation_cron_unreachable', { detail: expr });
}

interface RawAutomationRow {
  id: string;
  kind: AutomationKind;
  name: string;
  workspace_identity: string;
  schedule_expr: string | null;
  grant_id: string;
  prompt_template: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  created_at: number;
  updated_at: number;
}

function rowToRecord(row: RawAutomationRow): AutomationRecord {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    workspaceIdentity: row.workspace_identity,
    scheduleExpr: row.schedule_expr,
    grantId: row.grant_id,
    promptTemplate: row.prompt_template,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function addAutomation(db: SqliteDatabase, input: AddAutomationInput): AutomationRecord {
  const name = input.name.trim();
  const grantId = input.grantId.trim();
  const workspaceIdentity = input.workspaceIdentity.trim();
  const promptTemplate = input.promptTemplate.trim();
  if (!name) throw new KernelError('automation_name_required');
  if (!grantId) throw new KernelError('automation_grant_required');
  if (!workspaceIdentity) throw new KernelError('automation_workspace_required');
  if (!promptTemplate) throw new KernelError('automation_prompt_required');

  const now = input.now ?? Date.now();
  const id = input.id ?? `auto-${randomUUID()}`;
  const enabled = input.enabled !== false;
  let scheduleExpr: string | null = input.scheduleExpr ?? null;
  let nextRunAt: number | null = null;
  if (input.kind === 'cron') {
    if (!scheduleExpr) throw new KernelError('automation_cron_required');
    parseCronExpression(scheduleExpr);
    scheduleExpr = scheduleExpr.trim();
    nextRunAt = enabled ? nextCronTime(scheduleExpr, now) : null;
  }

  db.prepare(`
    INSERT INTO automations (
      id, kind, name, workspace_identity, schedule_expr, grant_id,
      prompt_template, enabled, next_run_at, last_run_at, last_status,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?);
  `).run(
    id,
    input.kind,
    name,
    workspaceIdentity,
    scheduleExpr,
    grantId,
    promptTemplate,
    enabled ? 1 : 0,
    nextRunAt,
    now,
    now,
  );
  return getAutomation(db, id)!;
}

export function getAutomation(db: SqliteDatabase, id: string): AutomationRecord | undefined {
  const row = db.prepare('SELECT * FROM automations WHERE id = ?;').get(id) as RawAutomationRow | undefined;
  return row ? rowToRecord(row) : undefined;
}

export function listAutomations(db: SqliteDatabase, kind?: AutomationKind): AutomationRecord[] {
  const rows = kind === undefined
    ? db.prepare('SELECT * FROM automations ORDER BY created_at DESC;').all() as unknown as RawAutomationRow[]
    : db.prepare('SELECT * FROM automations WHERE kind = ? ORDER BY created_at DESC;').all(kind) as unknown as RawAutomationRow[];
  return rows.map(rowToRecord);
}

export function setAutomationEnabled(
  db: SqliteDatabase,
  id: string,
  enabled: boolean,
  now = Date.now(),
): AutomationRecord {
  const existing = getAutomation(db, id);
  if (!existing) throw new KernelError('automation_not_found', { detail: id });
  const nextRunAt = enabled && existing.kind === 'cron' && existing.scheduleExpr
    ? nextCronTime(existing.scheduleExpr, now)
    : null;
  db.prepare('UPDATE automations SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?;').run(
    enabled ? 1 : 0,
    nextRunAt,
    now,
    id,
  );
  return getAutomation(db, id)!;
}

export function removeAutomation(db: SqliteDatabase, id: string): boolean {
  const res = db.prepare('DELETE FROM automations WHERE id = ?;').run(id);
  return res.changes > 0;
}

export interface CronTriggerContext {
  readonly automation: AutomationRecord;
  readonly scheduledFor: number;
  readonly triggeredAt: number;
}

export interface CronTriggerResult {
  readonly status: 'succeeded' | 'failed';
  readonly sessionId?: string;
  readonly runId?: string;
  readonly errorCode?: string;
}

export interface CronSchedulerOptions {
  readonly db: SqliteDatabase;
  readonly durable: DurableEngine;
  readonly validateGrant: (automation: AutomationRecord) => Promise<void> | void;
  readonly onTrigger: (context: CronTriggerContext) => Promise<CronTriggerResult> | CronTriggerResult;
}

export interface CronScheduler {
  start(): void;
  schedule(automationId: string): void;
  reconcile(options?: { readonly runDue?: boolean }): number;
  runDue(): Promise<number>;
  close(): Promise<void>;
}

function cronTaskRequestId(automationId: string): string {
  return `cron:${automationId}`;
}

/**
 * Create a durable cron scheduler that persists schedules in SQLite and parks
 * each enabled cron job on `DurableEngine.sleepUntil`. Overdue windows are
 * coalesced into a single trigger and advanced to the next future period.
 */
export function createCronScheduler(options: CronSchedulerOptions): CronScheduler {
  const { db, durable, validateGrant, onTrigger } = options;
  let unregisterWake: (() => void) | undefined;
  let inFlight = false;
  let pendingWake = false;
  let closed = false;
  let activeRunPromise: Promise<number> | undefined;
  const activeRunIds = new Set<string>();

  function ensureDurableTask(automation: AutomationRecord, wakeAt: number): DurableTaskRecord {
    const requestId = cronTaskRequestId(automation.id);
    const submitted = durable.submit({
      requestId,
      kind: CRON_TASK_KIND,
      sessionId: `automation:${automation.id}`,
      payload: { automationId: automation.id },
      phase: 'waiting',
    });
    const task = submitted.task;
    if (task.status === 'sleeping' && task.wakeAt === wakeAt) return task;
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'aborted') {
      // Create a fresh task key per cycle if an older task terminated.
      const fresh = durable.submit({
        requestId: `${requestId}:${wakeAt}`,
        kind: CRON_TASK_KIND,
        sessionId: `automation:${automation.id}`,
        payload: { automationId: automation.id },
        phase: 'waiting',
      });
      return durable.sleepUntil(fresh.task.id, wakeAt, 'waiting', { automationId: automation.id, scheduledFor: wakeAt });
    }
    return durable.sleepUntil(task.id, wakeAt, 'waiting', { automationId: automation.id, scheduledFor: wakeAt });
  }

  function scheduleOne(automationId: string): void {
    const automation = getAutomation(db, automationId);
    if (!automation || automation.kind !== 'cron' || !automation.enabled || !automation.scheduleExpr) return;
    const now = durable.clock.now();
    const wakeAt = automation.nextRunAt !== null
      ? automation.nextRunAt
      : nextCronTime(automation.scheduleExpr, now);
    if (automation.nextRunAt === null) {
      db.prepare('UPDATE automations SET next_run_at = ?, updated_at = ? WHERE id = ?;').run(wakeAt, now, automation.id);
    }
    ensureDurableTask(automation, wakeAt);
  }

  async function executeDueAutomation(automation: AutomationRecord, scheduledFor: number): Promise<void> {
    if (closed || activeRunIds.has(automation.id)) return;
    activeRunIds.add(automation.id);
    const eventId = `cron:${automation.id}:${scheduledFor}`;
    try {
      const startedAt = durable.clock.now();
      let status: 'succeeded' | 'failed' | 'unknown' = 'failed';
      let sessionId: string | undefined;
      let runId: string | undefined;
      let lastError: string | undefined;
      let claimResult: { readonly claimed: true } | { readonly claimed: false; readonly resolvedStatus: string } = {
        claimed: false,
        resolvedStatus: 'unknown',
      };

      try {
        await validateGrant(automation);
      } catch (error) {
        status = 'failed';
        lastError = error instanceof Error ? error.message : String(error);
        process.stderr.write(`cron_automation_failed (${automation.id}): ${lastError}\n`);
        try {
          const latest = getAutomation(db, automation.id);
          if (latest !== undefined && latest.enabled && latest.kind === 'cron' && latest.nextRunAt === scheduledFor) {
            const finishedAt = durable.clock.now();
            const resolvedStatus = db.transaction((tx) => {
              const existing = tx.prepare(
                'SELECT status FROM automation_deliveries WHERE automation_id = ? AND event_id = ?;',
              ).get(automation.id, eventId) as unknown as { status: string } | undefined;
              if (existing !== undefined) {
                if (existing.status === 'dispatched') {
                  tx.prepare(
                    "UPDATE automation_deliveries SET status = 'unknown' WHERE automation_id = ? AND event_id = ?;",
                  ).run(automation.id, eventId);
                  return 'unknown';
                }
                return existing.status;
              }
              tx.prepare(`
                INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at)
                VALUES (?, ?, NULL, NULL, 'failed', ?);
              `).run(eventId, automation.id, finishedAt);
              return 'failed';
            });
            if (latest.scheduleExpr) {
              const nextRunAt = nextCronTime(latest.scheduleExpr, Math.max(finishedAt, scheduledFor));
              const updated = db.prepare(`
                UPDATE automations
                SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ?
                WHERE id = ? AND enabled = 1 AND next_run_at = ?;
              `).run(finishedAt, resolvedStatus, nextRunAt, finishedAt, automation.id, scheduledFor);
              if (Number(updated.changes) > 0) {
                ensureDurableTask(latest, nextRunAt);
              }
            }
          }
        } catch (persistError) {
          process.stderr.write(`cron_persist_failed (${automation.id}): ${persistError instanceof Error ? persistError.message : String(persistError)}\n`);
        }
        return;
      }

      if (closed) return;
      const latestBefore = getAutomation(db, automation.id);
      if (
        latestBefore === undefined
        || !latestBefore.enabled
        || latestBefore.kind !== 'cron'
        || latestBefore.nextRunAt !== scheduledFor
      ) {
        return;
      }

      // Atomically claim (automationId, eventId) before invoking onTrigger so a
      // crash between dispatch and receipt update never re-dispatches the window.
      try {
        claimResult = db.transaction((tx) => {
          const existing = tx.prepare(
            'SELECT status FROM automation_deliveries WHERE automation_id = ? AND event_id = ?;',
          ).get(automation.id, eventId) as unknown as { status: string } | undefined;
          if (existing !== undefined) {
            if (existing.status === 'dispatched') {
              tx.prepare(
                "UPDATE automation_deliveries SET status = 'unknown' WHERE automation_id = ? AND event_id = ?;",
              ).run(automation.id, eventId);
              return { claimed: false, resolvedStatus: 'unknown' } as const;
            }
            return { claimed: false, resolvedStatus: existing.status } as const;
          }
          tx.prepare(
            "INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at) VALUES (?, ?, NULL, NULL, 'dispatched', ?);",
          ).run(eventId, automation.id, startedAt);
          return { claimed: true } as const;
        });
      } catch (claimError) {
        process.stderr.write(`cron_claim_failed (${automation.id}): ${claimError instanceof Error ? claimError.message : String(claimError)}\n`);
        return;
      }

      if (!claimResult.claimed) {
        process.stderr.write(`cron_window_already_claimed (${automation.id}): ${scheduledFor}\n`);
        try {
          const nowAfterClaim = durable.clock.now();
          if (latestBefore.scheduleExpr) {
            const nextRunAt = nextCronTime(latestBefore.scheduleExpr, Math.max(nowAfterClaim, scheduledFor));
            const updated = db.prepare(`
              UPDATE automations
              SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ?
              WHERE id = ? AND enabled = 1 AND next_run_at = ?;
            `).run(nowAfterClaim, claimResult.resolvedStatus, nextRunAt, nowAfterClaim, automation.id, scheduledFor);
            if (Number(updated.changes) > 0) {
              ensureDurableTask(latestBefore, nextRunAt);
            }
          }
        } catch (persistError) {
          process.stderr.write(`cron_persist_failed (${automation.id}): ${persistError instanceof Error ? persistError.message : String(persistError)}\n`);
        }
        return;
      }

      try {
        const outcome = await onTrigger({ automation: latestBefore, scheduledFor, triggeredAt: startedAt });
        status = outcome.status;
        sessionId = outcome.sessionId;
        runId = outcome.runId;
        lastError = outcome.errorCode;
      } catch (error) {
        status = 'failed';
        lastError = error instanceof Error ? error.message : String(error);
      }

      if (lastError !== undefined) {
        process.stderr.write(`cron_automation_failed (${automation.id}): ${lastError}\n`);
      }

      try {
        const finishedAt = durable.clock.now();
        db.prepare(`
          UPDATE automation_deliveries
          SET session_id = ?, run_id = ?, status = ?
          WHERE automation_id = ? AND event_id = ?;
        `).run(sessionId ?? null, runId ?? null, status, automation.id, eventId);
        const latest = getAutomation(db, automation.id);
        if (latest !== undefined && latest.enabled && latest.kind === 'cron' && latest.scheduleExpr && latest.nextRunAt === scheduledFor) {
          const nextRunAt = nextCronTime(latest.scheduleExpr, Math.max(finishedAt, scheduledFor));
          const updated = db.prepare(`
            UPDATE automations
            SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ?
            WHERE id = ? AND enabled = 1 AND next_run_at = ?;
          `).run(finishedAt, status, nextRunAt, finishedAt, automation.id, scheduledFor);
          if (Number(updated.changes) > 0) {
            ensureDurableTask(latest, nextRunAt);
          }
        } else if (latest !== undefined && latest.nextRunAt === scheduledFor) {
          db.prepare(`
            UPDATE automations
            SET last_run_at = ?, last_status = ?, updated_at = ?
            WHERE id = ? AND next_run_at = ?;
          `).run(finishedAt, status, finishedAt, automation.id, scheduledFor);
        }
      } catch (persistError) {
        process.stderr.write(`cron_persist_failed (${automation.id}): ${persistError instanceof Error ? persistError.message : String(persistError)}\n`);
      }
    } finally {
      activeRunIds.delete(automation.id);
    }
  }

  function runDue(): Promise<number> {
    if (closed) return Promise.resolve(0);
    if (inFlight) {
      pendingWake = true;
      return Promise.resolve(0);
    }
    inFlight = true;
    const run = (async () => {
      let triggered = 0;
      try {
        do {
          pendingWake = false;
          const now = durable.clock.now();
          const dueRows = db.prepare(`
            SELECT * FROM automations
            WHERE kind = 'cron' AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
            ORDER BY next_run_at ASC;
          `).all(now) as unknown as RawAutomationRow[];
          for (const row of dueRows) {
            if (closed) break;
            const automation = rowToRecord(row);
            const scheduledFor = automation.nextRunAt ?? now;
            await executeDueAutomation(automation, scheduledFor);
            triggered += 1;
          }
        } while (pendingWake && !closed);
        return triggered;
      } finally {
        inFlight = false;
        activeRunPromise = undefined;
      }
    })();
    activeRunPromise = run;
    return run;
  }

  function reconcile(reconcileOptions?: { readonly runDue?: boolean }): number {
    if (closed) return 0;
    const crons = listAutomations(db, 'cron').filter((a) => a.enabled);
    const now = durable.clock.now();
    let hasDue = false;
    for (const cron of crons) {
      scheduleOne(cron.id);
      const current = getAutomation(db, cron.id);
      if (current !== undefined && current.enabled && current.nextRunAt !== null && current.nextRunAt <= now) {
        hasDue = true;
      }
    }
    if (hasDue && reconcileOptions?.runDue !== false) {
      void runDue().catch((error: unknown) => {
        process.stderr.write(`cron_reconcile_failed: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    }
    return crons.length;
  }

  return {
    start() {
      closed = false;
      reconcile({ runDue: false });
      if (unregisterWake === undefined) {
        unregisterWake = durable.registerWakeHandler((tasks) => {
          const hasCron = tasks.some((t) => t.kind === CRON_TASK_KIND);
          if (hasCron) {
            void runDue().catch((error: unknown) => {
              process.stderr.write(`cron_wake_failed: ${error instanceof Error ? error.message : String(error)}\n`);
            });
          }
        });
      }
    },
    schedule: scheduleOne,
    reconcile,
    runDue,
    async close() {
      closed = true;
      pendingWake = false;
      unregisterWake?.();
      unregisterWake = undefined;
      if (activeRunPromise !== undefined) {
        await activeRunPromise.catch(() => undefined);
      }
    },
  };
}
