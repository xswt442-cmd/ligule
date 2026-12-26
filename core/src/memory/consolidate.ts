/**
 * Phase 2 global memory consolidation, decay/pin retention, and isolated Git baseline.
 * Strict boundary: writes ONLY under `dataRoot()/memories/`, never touching any user repo.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { dataRoot } from '../data-root.js';
import type { ModelProvider } from '../kernel/loop.js';
import { withLockedAtomicFile } from '../storage/locked-file.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { KernelError } from '../errors.js';
import { usageEvent } from '../session/usage.js';
import type { MemoryConfig } from './config.js';
import { redactMemoryText } from './redact.js';

export interface MemoryItemRecord {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly sourceExtractionIds: readonly string[];
  readonly pinned: boolean;
  readonly usageCount: number;
  readonly lastUsedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ConsolidationResult {
  readonly consolidatedCount: number;
  readonly prunedCount: number;
  readonly filesWritten: number;
  readonly filesRemoved: number;
  readonly gitAvailable: boolean;
  readonly gitCommitted: boolean;
  readonly commitSha?: string;
  readonly warning?: string;
}

export function defaultMemoriesRoot(): string {
  return join(dataRoot(), 'memories');
}

function safePathSegment(segment: string): string {
  const cleaned = segment.trim().replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^\.+|\.+$/gu, '');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'default';
  return cleaned.slice(0, 128);
}

function collisionFreePathSegment(raw: string): string {
  const base = safePathSegment(raw);
  if (base === raw && raw.length <= 128 && raw !== 'default') return base;
  if (raw === 'default') return base;
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  const trimmed = base.slice(0, Math.max(1, 128 - hash.length - 1));
  return `${trimmed}-${hash}`;
}

function ensureWithin(baseDir: string, targetPath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + sep)) {
    throw new KernelError('memory_path_outside_root', { detail: 'memory path escaped memories root' });
  }
  return resolvedTarget;
}

const execFileAsync = promisify(execFile);

const GIT_ENV_OVERRIDES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_NAMESPACE',
] as const;

function isolatedGitEnv(memoriesDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_OVERRIDES) {
    delete env[key];
  }
  env.GIT_CEILING_DIRECTORIES = resolve(memoriesDir, '..');
  return env;
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly error?: Error }> {
  const resolvedRoot = resolve(cwd);
  const hasGitDir = existsSync(join(resolvedRoot, '.git'));
  const scopedArgs = hasGitDir && args[0] !== '--version' && args[0] !== 'init'
    ? [`--git-dir=${join(resolvedRoot, '.git')}`, `--work-tree=${resolvedRoot}`, ...args]
    : [...args];
  try {
    const result = await execFileAsync('git', scopedArgs, {
      cwd: resolvedRoot,
      env: isolatedGitEnv(resolvedRoot),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return {
      status: 0,
      stdout: (result.stdout ?? '').trim(),
      stderr: (result.stderr ?? '').trim(),
    };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      status: typeof e.code === 'number' ? e.code : null,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : '',
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

async function commitMemoriesGitBaseline(memoriesDir: string, message: string): Promise<{
  readonly gitAvailable: boolean;
  readonly gitCommitted: boolean;
  readonly commitSha?: string;
  readonly warning?: string;
}> {
  const probe = await runGit(memoriesDir, ['--version']);
  if (probe.error !== undefined || probe.status !== 0) {
    return {
      gitAvailable: false,
      gitCommitted: false,
      warning: 'git executable not found; memory Markdown written without Git baseline',
    };
  }
  if (!existsSync(join(memoriesDir, '.git'))) {
    const init = await runGit(memoriesDir, ['init']);
    if (init.status !== 0) {
      return { gitAvailable: true, gitCommitted: false, warning: `git init failed: ${init.stderr}` };
    }
    await runGit(memoriesDir, ['config', '--local', 'user.name', 'Ligule Memory']);
    await runGit(memoriesDir, ['config', '--local', 'user.email', 'memory@local']);
  }
  const topLevel = await runGit(memoriesDir, ['rev-parse', '--show-toplevel']);
  if (topLevel.status !== 0 || resolve(topLevel.stdout) !== resolve(memoriesDir)) {
    return {
      gitAvailable: true,
      gitCommitted: false,
      warning: `git repository root mismatch (expected ${resolve(memoriesDir)}, got ${topLevel.stdout || topLevel.stderr})`,
    };
  }
  const add = await runGit(memoriesDir, ['add', '-A']);
  if (add.status !== 0) {
    return { gitAvailable: true, gitCommitted: false, warning: `git add failed: ${add.stderr}` };
  }
  const status = await runGit(memoriesDir, ['status', '--porcelain']);
  if (status.status !== 0) {
    return { gitAvailable: true, gitCommitted: false, warning: `git status failed: ${status.stderr}` };
  }
  if (status.stdout === '') {
    const head = await runGit(memoriesDir, ['rev-parse', 'HEAD']);
    return {
      gitAvailable: true,
      gitCommitted: false,
      ...(head.status === 0 && head.stdout !== '' ? { commitSha: head.stdout } : {}),
    };
  }
  // Ensure repo-local committer identity exists even if `.git` was pre-initialized externally.
  const name = await runGit(memoriesDir, ['config', '--local', '--get', 'user.name']);
  if (name.status !== 0 || name.stdout === '') await runGit(memoriesDir, ['config', '--local', 'user.name', 'Ligule Memory']);
  const email = await runGit(memoriesDir, ['config', '--local', '--get', 'user.email']);
  if (email.status !== 0 || email.stdout === '') await runGit(memoriesDir, ['config', '--local', 'user.email', 'memory@local']);

  const commit = await runGit(memoriesDir, ['commit', '-m', message]);
  if (commit.status !== 0) {
    return { gitAvailable: true, gitCommitted: false, warning: `git commit failed: ${commit.stderr}` };
  }
  const head = await runGit(memoriesDir, ['rev-parse', 'HEAD']);
  return {
    gitAvailable: true,
    gitCommitted: true,
    ...(head.status === 0 && head.stdout !== '' ? { commitSha: head.stdout } : {}),
  };
}

function renderMemoryMarkdown(item: MemoryItemRecord): string {
  return [
    '---',
    `scope: ${item.scope}`,
    `slug: ${item.slug}`,
    `title: ${JSON.stringify(item.title)}`,
    `pinned: ${item.pinned}`,
    `usage_count: ${item.usageCount}`,
    `updated_at: ${new Date(item.updatedAt).toISOString()}`,
    '---',
    '',
    `# ${item.title}`,
    '',
    item.summary,
    '',
    item.body,
    '',
  ].join('\n');
}

interface RawMemoryItemRow {
  id: string;
  scope: string;
  slug: string;
  title: string;
  summary: string;
  body: string;
  source_extraction_ids_json: string;
  pinned: number;
  usage_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
}

function toItemRecord(row: RawMemoryItemRow): MemoryItemRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.source_extraction_ids_json);
  } catch (cause) {
    throw new KernelError('memory_record_corrupt', {
      cause,
      detail: `memory item ${row.scope}/${row.slug} has invalid source_extraction_ids_json`,
    });
  }
  if (!Array.isArray(parsed) || !parsed.every((id): id is string => typeof id === 'string')) {
    throw new KernelError('memory_record_corrupt', {
      detail: `memory item ${row.scope}/${row.slug} source_extraction_ids_json must be a string array`,
    });
  }
  const sourceIds = parsed;
  return {
    id: row.id,
    scope: row.scope,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    body: row.body,
    sourceExtractionIds: sourceIds,
    pinned: row.pinned !== 0,
    usageCount: row.usage_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listMemoryItems(
  db: SqliteDatabase,
  options: { readonly scope?: string; readonly query?: string; readonly limit?: number } = {},
): MemoryItemRecord[] {
  const safeLimit = Math.max(1, Math.min(Math.floor(options.limit ?? 100), 500));
  const q = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';
  const rows = q === ''
    ? (options.scope !== undefined
        ? db.prepare(`
            SELECT * FROM memory_items
            WHERE scope = ? OR scope = 'global'
            ORDER BY pinned DESC, usage_count DESC, COALESCE(last_used_at, updated_at) DESC
            LIMIT ?;
          `).all(options.scope, safeLimit)
        : db.prepare(`
            SELECT * FROM memory_items
            ORDER BY pinned DESC, usage_count DESC, COALESCE(last_used_at, updated_at) DESC
            LIMIT ?;
          `).all(safeLimit))
    : (options.scope !== undefined
        ? db.prepare(`
            SELECT * FROM memory_items
            WHERE scope = ? OR scope = 'global'
            ORDER BY pinned DESC, usage_count DESC, COALESCE(last_used_at, updated_at) DESC;
          `).all(options.scope)
        : db.prepare(`
            SELECT * FROM memory_items
            ORDER BY pinned DESC, usage_count DESC, COALESCE(last_used_at, updated_at) DESC;
          `).all());
  const items = (rows as unknown as RawMemoryItemRow[]).map(toItemRecord);
  if (q === '') return items;
  return items
    .filter((item) =>
      item.slug.toLowerCase().includes(q)
      || item.title.toLowerCase().includes(q)
      || item.summary.toLowerCase().includes(q)
      || item.body.toLowerCase().includes(q))
    .slice(0, safeLimit);
}

/** Atomically read a memory item and increment its `usage_count` / `last_used_at`. */
export function readMemoryItemAndTouch(
  db: SqliteDatabase,
  scope: string,
  slug: string,
  now = Date.now(),
): MemoryItemRecord | null {
  return db.transaction((tx) => {
    const existing = tx.prepare('SELECT * FROM memory_items WHERE scope = ? AND slug = ?;').get(scope, slug) as RawMemoryItemRow | undefined;
    if (existing === undefined) return null;
    tx.prepare(`
      UPDATE memory_items
      SET usage_count = usage_count + 1, last_used_at = ?
      WHERE id = ?;
    `).run(now, existing.id);
    const updated = tx.prepare('SELECT * FROM memory_items WHERE id = ?;').get(existing.id) as unknown as RawMemoryItemRow;
    return toItemRecord(updated);
  });
}

export function setMemoryItemPinned(
  db: SqliteDatabase,
  scope: string,
  slug: string,
  pinned: boolean,
): MemoryItemRecord | null {
  const existing = db.prepare('SELECT * FROM memory_items WHERE scope = ? AND slug = ?;').get(scope, slug) as unknown as RawMemoryItemRow | undefined;
  if (existing === undefined) return null;
  db.prepare('UPDATE memory_items SET pinned = ?, updated_at = ? WHERE id = ?;').run(pinned ? 1 : 0, Date.now(), existing.id);
  const updated = db.prepare('SELECT * FROM memory_items WHERE id = ?;').get(existing.id) as unknown as RawMemoryItemRow;
  return toItemRecord(updated);
}

async function syncMarkdownFiles(memoriesDir: string, items: readonly MemoryItemRecord[]): Promise<{ readonly written: number; readonly removed: number }> {
  await mkdir(memoriesDir, { recursive: true });
  const expectedFiles = new Set<string>();
  let written = 0;
  for (const item of items) {
    const scopeDir = ensureWithin(memoriesDir, join(memoriesDir, collisionFreePathSegment(item.scope)));
    await mkdir(scopeDir, { recursive: true });
    const filePath = ensureWithin(memoriesDir, join(scopeDir, `${collisionFreePathSegment(item.slug)}.md`));
    expectedFiles.add(filePath);
    await writeFile(filePath, renderMemoryMarkdown(item), 'utf8');
    written += 1;
  }
  let removed = 0;
  const entries = await readdir(memoriesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '.git') continue;
    const scopeDir = ensureWithin(memoriesDir, join(memoriesDir, entry.name));
    const files = await readdir(scopeDir, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue;
      const fullPath = ensureWithin(memoriesDir, join(scopeDir, file.name));
      if (!expectedFiles.has(fullPath)) {
        await rm(fullPath, { force: true });
        removed += 1;
      }
    }
  }
  return { written, removed };
}

/** Return all memory items across every scope without truncation for Markdown sync. */
export function listAllMemoryItems(db: SqliteDatabase): MemoryItemRecord[] {
  const rows = db.prepare(`
    SELECT * FROM memory_items
    ORDER BY pinned DESC, usage_count DESC, COALESCE(last_used_at, updated_at) DESC;
  `).all() as unknown as RawMemoryItemRow[];
  return rows.map(toItemRecord);
}

/** Sync all SQLite `memory_items` to Markdown and commit an isolated Git baseline under `memoriesDir`. */
export async function syncMemoryMarkdownAndGit(
  db: SqliteDatabase,
  memoriesDir: string,
  commitMessage: string,
): Promise<{
  readonly written: number;
  readonly removed: number;
  readonly gitAvailable: boolean;
  readonly gitCommitted: boolean;
  readonly commitSha?: string;
  readonly warning?: string;
}> {
  const items = listAllMemoryItems(db);
  const synced = await syncMarkdownFiles(memoriesDir, items);
  const git = await commitMemoriesGitBaseline(memoriesDir, commitMessage);
  return {
    written: synced.written,
    removed: synced.removed,
    gitAvailable: git.gitAvailable,
    gitCommitted: git.gitCommitted,
    ...(git.commitSha === undefined ? {} : { commitSha: git.commitSha }),
    ...(git.warning === undefined ? {} : { warning: git.warning }),
  };
}

export async function forgetMemoryItem(options: {
  readonly db: SqliteDatabase;
  readonly memoriesDir?: string;
  readonly scope: string;
  readonly slug: string;
}): Promise<{ readonly removed: boolean; readonly gitAvailable: boolean; readonly gitCommitted: boolean; readonly warning?: string }> {
  const memoriesDir = options.memoriesDir ?? defaultMemoriesRoot();
  const existing = options.db.prepare('SELECT id FROM memory_items WHERE scope = ? AND slug = ?;').get(options.scope, options.slug);
  if (existing === undefined) {
    return { removed: false, gitAvailable: true, gitCommitted: false };
  }
  const lockPath = join(memoriesDir, '.consolidate.lock');
  return await withLockedAtomicFile<{
    readonly removed: boolean;
    readonly gitAvailable: boolean;
    readonly gitCommitted: boolean;
    readonly warning?: string;
  }>(lockPath, {
    run: async () => {
      const removed = options.db.transaction((tx) => {
        const currentItem = tx.prepare('SELECT source_extraction_ids_json FROM memory_items WHERE scope = ? AND slug = ?;').get(options.scope, options.slug) as { source_extraction_ids_json?: string } | undefined;
        const deleted = tx.prepare('DELETE FROM memory_items WHERE scope = ? AND slug = ?;').run(options.scope, options.slug);
        if (Number(deleted.changes ?? 0) <= 0) return false;
        const existingTombstone = tx.prepare('SELECT forgotten_extraction_ids_json FROM memory_tombstones WHERE scope = ? AND slug = ?;').get(options.scope, options.slug) as { forgotten_extraction_ids_json?: string } | undefined;
        const parseIds = (raw: string | undefined): string[] => {
          if (typeof raw !== 'string' || raw === '') return [];
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
          } catch {
            return [];
          }
        };
        const mergedIds = [...new Set([...parseIds(existingTombstone?.forgotten_extraction_ids_json), ...parseIds(currentItem?.source_extraction_ids_json)])];
        tx.prepare(`
          INSERT INTO memory_tombstones (scope, slug, forgotten_at, forgotten_extraction_ids_json)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(scope, slug) DO UPDATE SET
            forgotten_at = excluded.forgotten_at,
            forgotten_extraction_ids_json = excluded.forgotten_extraction_ids_json;
        `).run(options.scope, options.slug, Date.now(), JSON.stringify(mergedIds));
        return true;
      });
      if (!removed) {
        return { write: false as const, result: { removed: false, gitAvailable: true, gitCommitted: false } };
      }
      const synced = await syncMemoryMarkdownAndGit(options.db, memoriesDir, `memory: forget ${options.scope}/${options.slug}`);
      return {
        write: false as const,
        result: {
          removed: true,
          gitAvailable: synced.gitAvailable,
          gitCommitted: synced.gitCommitted,
          ...(synced.warning === undefined ? {} : { warning: synced.warning }),
        },
      };
    },
  });
}

interface CandidateDraft {
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly sourceExtractionIds: string[];
}

export async function consolidateMemories(options: {
  readonly db: SqliteDatabase;
  readonly config: MemoryConfig;
  readonly memoriesDir?: string;
  readonly provider?: ModelProvider;
  readonly now?: number;
  readonly onUsage?: (event: NonNullable<ReturnType<typeof usageEvent>>) => void | Promise<void>;
}): Promise<ConsolidationResult> {
  const memoriesDir = options.memoriesDir ?? defaultMemoriesRoot();
  const lockPath = join(memoriesDir, '.consolidate.lock');
  const now = options.now ?? Date.now();
  const cutoff = now - options.config.maxUnusedDays * 86_400_000;

  return await withLockedAtomicFile(lockPath, {
    run: async () => {
      const extractions = options.db.prepare(`
        SELECT id, scope, slug, raw_memory, rollout_summary, usage_count, last_used_at, created_at, updated_at
        FROM memory_extractions
        WHERE status = 'succeeded'
          AND COALESCE(last_used_at, updated_at) >= ?
        ORDER BY usage_count DESC, COALESCE(last_used_at, updated_at) DESC;
      `).all(cutoff) as unknown as {
        id: string;
        scope: string;
        slug: string | null;
        raw_memory: string | null;
        rollout_summary: string | null;
        usage_count: number;
        last_used_at: number | null;
        created_at: number;
        updated_at: number;
      }[];
      const tombstones = new Map<string, number>();
      const forgottenExtractionIds = new Set<string>();
      for (const row of options.db.prepare('SELECT scope, slug, forgotten_at, forgotten_extraction_ids_json FROM memory_tombstones;').all() as unknown as {
        scope: string;
        slug: string;
        forgotten_at: number;
        forgotten_extraction_ids_json?: string;
      }[]) {
        tombstones.set(`${row.scope}::${row.slug}`, Number(row.forgotten_at));
        if (typeof row.forgotten_extraction_ids_json === 'string' && row.forgotten_extraction_ids_json !== '') {
          try {
            const parsed = JSON.parse(row.forgotten_extraction_ids_json);
            if (Array.isArray(parsed)) {
              for (const id of parsed) {
                if (typeof id === 'string') forgottenExtractionIds.add(id);
              }
            }
          } catch {
            // Ignore malformed JSON while preserving forgotten_at cutoff.
          }
        }
      }
      const extractionCreatedAt = new Map<string, number>();
      for (const row of extractions) extractionCreatedAt.set(row.id, Number(row.created_at));

      // Group/deduplicate by (scope, slug), excluding forgotten sources BEFORE grouping or model synthesis.
      const grouped = new Map<string, CandidateDraft>();
      for (const row of extractions) {
        if (forgottenExtractionIds.has(row.id)) continue;
        const slug = safePathSegment(row.slug ?? 'session-note').toLowerCase();
        const key = `${row.scope}::${slug}`;
        const forgottenAt = tombstones.get(key);
        if (forgottenAt !== undefined && Number(row.created_at) <= forgottenAt) continue;
        const raw = redactMemoryText(row.raw_memory ?? '').text.trim();
        const sum = redactMemoryText(row.rollout_summary ?? '').text.trim();
        const existing = grouped.get(key);
        if (existing === undefined) {
          grouped.set(key, {
            scope: row.scope,
            slug,
            title: slug.replace(/[-_]+/gu, ' '),
            summary: (sum || raw).split(/\r?\n/u)[0]?.slice(0, 200) ?? slug,
            body: [raw, sum].filter(Boolean).join('\n\n'),
            sourceExtractionIds: [row.id],
          });
        } else {
          existing.sourceExtractionIds.push(row.id);
          if (raw !== '' && !existing.body.includes(raw)) {
            grouped.set(key, {
              ...existing,
              body: `${existing.body}\n\n---\n\n${raw}`.slice(0, 16_000),
            });
          }
        }
      }

      const drafts = [...grouped.values()];
      if (options.provider !== undefined && drafts.length > 0) {
        const req = {
          system: 'Deduplicate and condense these memory notes into JSON: {"items":[{"scope":"...","slug":"...","title":"...","summary":"...","body":"...","sourceExtractionIds":["..."]}]}. Keep concise factual details only.',
          tools: [],
          messages: [{ role: 'user' as const, text: JSON.stringify(drafts) }],
        };
        const collected = [];
        let output = '';
        let finishReason: string | undefined;
        for await (const event of options.provider.stream(req)) {
          collected.push(event);
          if (event.type === 'text') output += event.text;
          if (event.type === 'tool-call') {
            throw new KernelError('provider_tool_call_invalid', { detail: 'memory consolidation cannot call tools' });
          }
          if (event.type === 'finish') finishReason = event.reason;
        }
        const usage = usageEvent(req, collected, 'memory', { unknownWhenUnreported: true, source: 'summary' });
        if (usage !== null && options.onUsage !== undefined) await options.onUsage(usage);
        if (finishReason === undefined) {
          throw new KernelError('provider_stream_incomplete', { detail: 'memory consolidation stream ended without finish' });
        }
        if (finishReason === 'length' || finishReason === 'max_tokens') {
          throw new KernelError('provider_output_exhausted', { detail: 'memory consolidation output was truncated' });
        }
        if (finishReason !== 'stop') {
          throw new KernelError('provider_finish_reason_invalid', { detail: `unexpected finish reason: ${finishReason}` });
        }
        const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(output.trim());
        let parsed: unknown;
        try {
          parsed = JSON.parse((fenced?.[1] ?? output).trim());
        } catch (cause) {
          throw new KernelError('memory_consolidation_invalid', {
            cause,
            detail: 'memory consolidation output is not valid JSON',
          });
        }
        if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { items?: unknown }).items)) {
          throw new KernelError('memory_consolidation_invalid', {
            detail: 'memory consolidation output must contain an items array',
          });
        }
        const refined: CandidateDraft[] = [];
        for (const entry of (parsed as { items: unknown[] }).items) {
          if (typeof entry !== 'object' || entry === null) {
            throw new KernelError('memory_consolidation_invalid', { detail: 'memory consolidation item must be an object' });
          }
          const rec = entry as Record<string, unknown>;
          if (typeof rec.scope !== 'string' || rec.scope.trim() === ''
            || typeof rec.slug !== 'string' || rec.slug.trim() === ''
            || typeof rec.body !== 'string' || rec.body.trim() === '') {
            throw new KernelError('memory_consolidation_invalid', {
              detail: 'memory consolidation item requires non-empty scope, slug, and body',
            });
          }
          let sourceExtractionIds: string[] = [];
          if (rec.sourceExtractionIds !== undefined) {
            if (!Array.isArray(rec.sourceExtractionIds) || !rec.sourceExtractionIds.every((id) => typeof id === 'string')) {
              throw new KernelError('memory_consolidation_invalid', {
                detail: 'memory consolidation sourceExtractionIds must be an array of strings',
              });
            }
            sourceExtractionIds = rec.sourceExtractionIds;
          }
          refined.push({
            scope: rec.scope.trim(),
            slug: safePathSegment(rec.slug).toLowerCase(),
            title: redactMemoryText(typeof rec.title === 'string' && rec.title.trim() !== '' ? rec.title.trim() : rec.slug).text,
            summary: redactMemoryText(typeof rec.summary === 'string' && rec.summary.trim() !== '' ? rec.summary.trim() : rec.body.slice(0, 160)).text,
            body: redactMemoryText(rec.body).text,
            sourceExtractionIds,
          });
        }
        drafts.length = 0;
        drafts.push(...refined);
      }

      const prunedCount = options.db.transaction((tx) => {
        for (const draft of drafts) {
          const forgottenAt = tombstones.get(`${draft.scope}::${draft.slug}`);
          if (forgottenAt !== undefined) {
            const hasFreshUnforgottenSource = draft.sourceExtractionIds.some(
              (id) => !forgottenExtractionIds.has(id) && (extractionCreatedAt.get(id) ?? 0) > forgottenAt,
            );
            if (!hasFreshUnforgottenSource) continue;
          }
          const safeTitle = redactMemoryText(draft.title).text;
          const safeSummary = redactMemoryText(draft.summary).text.slice(0, 300);
          const safeBody = redactMemoryText(draft.body).text.slice(0, 16_000);
          tx.prepare(`
            INSERT INTO memory_items (
              id, scope, slug, title, summary, body, source_extraction_ids_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(scope, slug) DO UPDATE SET
              title = excluded.title,
              summary = excluded.summary,
              body = excluded.body,
              source_extraction_ids_json = excluded.source_extraction_ids_json,
              updated_at = CASE
                WHEN memory_items.title = excluded.title
                  AND memory_items.summary = excluded.summary
                  AND memory_items.body = excluded.body
                THEN memory_items.updated_at
                ELSE excluded.updated_at
              END;
          `).run(
            randomUUID(),
            draft.scope,
            draft.slug,
            safeTitle,
            safeSummary,
            safeBody,
            JSON.stringify(draft.sourceExtractionIds),
            now,
            now,
          );
        }
        const pruned = tx.prepare(`
          DELETE FROM memory_items
          WHERE pinned = 0 AND COALESCE(last_used_at, updated_at) < ?;
        `).run(cutoff);
        return Number(pruned.changes ?? 0);
      });

      const synced = await syncMemoryMarkdownAndGit(
        options.db,
        memoriesDir,
        `memory: consolidate ${drafts.length} items (pruned ${prunedCount})`,
      );
      return {
        write: false as const,
        result: {
          consolidatedCount: drafts.length,
          prunedCount,
          filesWritten: synced.written,
          filesRemoved: synced.removed,
          gitAvailable: synced.gitAvailable,
          gitCommitted: synced.gitCommitted,
          ...(synced.commitSha === undefined ? {} : { commitSha: synced.commitSha }),
          ...(synced.warning === undefined ? {} : { warning: synced.warning }),
        },
      };
    },
  });
}
