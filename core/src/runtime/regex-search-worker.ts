import { Worker } from 'node:worker_threads';
import { KernelError } from '../errors.js';
import type { RegexSearchResult } from '../session/compaction.js';

const REGEX_SEARCH_TIMEOUT_MS = 500;

const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { pattern, items, maxHits } = workerData;
const compiled = new RegExp(pattern, 'iu');
const matches = [];
let scanned = 0;
for (let i = 0; i < items.length; i += 1) {
  if (matches.length >= maxHits) break;
  const text = items[i];
  const m = compiled.exec(text);
  scanned = i + 1;
  if (m !== null) matches.push({ offset: i, index: m.index, length: m[0].length });
}
parentPort.postMessage({ matches, scanned });
`;

/**
 * Run regex matching across bounded text items inside an isolated worker thread
 * with a hard timeout and abort-signal termination so slow patterns cannot block
 * the Host event loop.
 */
export async function runRegexSearchInWorker(
  pattern: string,
  items: readonly string[],
  maxHits: number,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<RegexSearchResult> {
  if (items.length === 0) return { matches: [], scanned: 0 };
  if (options.signal?.aborted) throw new KernelError('loop_cancelled');
  const timeoutMs = options.timeoutMs ?? REGEX_SEARCH_TIMEOUT_MS;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(REGEX_WORKER_SOURCE, {
      eval: true,
      workerData: { pattern, items, maxHits },
    });
    const finish = (err?: Error, value?: RegexSearchResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (err !== undefined) reject(err);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      void worker.terminate();
      finish(new KernelError('compact_range_invalid', { detail: 'regex search exceeded time budget' }));
    }, timeoutMs);
    timer.unref?.();
    const onAbort = (): void => {
      void worker.terminate();
      finish(new KernelError('loop_cancelled'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg: RegexSearchResult) => {
      void worker.terminate();
      finish(undefined, msg);
    });
    worker.once('error', (error) => {
      void worker.terminate();
      finish(new KernelError('compact_range_invalid', { cause: error, detail: 'regex search worker failed' }));
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        finish(new KernelError('compact_range_invalid', { detail: `regex search worker exited with code ${code}` }));
      }
    });
  });
}
