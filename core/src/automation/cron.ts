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
  runDue(): Promise<number>;
  close(): void;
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
    if (activeRunIds.has(automation.id)) return;
    activeRunIds.add(automation.id);
    const now = durable.clock.now();
    let status: 'succeeded' | 'failed' = 'failed';
    let sessionId: string | undefined;
    let runId: string | undefined;
    let lastError: string | undefined;
    try {
      await validateGrant(automation);
      const outcome = await onTrigger({ automation, scheduledFor, triggeredAt: now });
      status = outcome.status;
      sessionId = outcome.sessionId;
      runId = outcome.runId;
      lastError = outcome.errorCode;
    } catch (error) {
      status = 'failed';
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      if (lastError !== undefined) {
        process.stderr.write(`cron_automation_failed (${automation.id}): ${lastError}\n`);
      }
      db.prepare(`
        INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO UPDATE SET
          session_id = excluded.session_id,
          run_id = excluded.run_id,
          status = excluded.status;
      `).run(`cron:${automation.id}:${scheduledFor}`, automation.id, sessionId ?? null, runId ?? null, status, now);
      const latest = getAutomation(db, automation.id);
      if (latest !== undefined && latest.enabled && latest.kind === 'cron' && latest.scheduleExpr) {
        const nextRunAt = nextCronTime(latest.scheduleExpr, Math.max(now, scheduledFor));
        db.prepare(`
          UPDATE automations
          SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ?
          WHERE id = ? AND enabled = 1;
        `).run(now, status, nextRunAt, now, automation.id);
        ensureDurableTask(latest, nextRunAt);
      } else if (latest !== undefined) {
        db.prepare(`
          UPDATE automations
          SET last_run_at = ?, last_status = ?, updated_at = ?
          WHERE id = ?;
        `).run(now, status, now, automation.id);
      }
      activeRunIds.delete(automation.id);
    }
  }

  async function runDue(): Promise<number> {
    if (inFlight) return 0;
    inFlight = true;
    try {
      const now = durable.clock.now();
      const dueRows = db.prepare(`
        SELECT * FROM automations
        WHERE kind = 'cron' AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC;
      `).all(now) as unknown as RawAutomationRow[];
      let triggered = 0;
      for (const row of dueRows) {
        const automation = rowToRecord(row);
        const scheduledFor = automation.nextRunAt ?? now;
        await executeDueAutomation(automation, scheduledFor);
        triggered += 1;
      }
      return triggered;
    } finally {
      inFlight = false;
    }
  }

  return {
    start() {
      const crons = listAutomations(db, 'cron').filter((a) => a.enabled);
      for (const cron of crons) {
        scheduleOne(cron.id);
      }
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
    runDue,
    close() {
      unregisterWake?.();
      unregisterWake = undefined;
    },
  };
}
