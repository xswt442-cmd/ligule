export type SessionStream = { text: string; reasoning: string };

export interface ProvisionalStreamSnapshot {
  readonly responseId: string;
  readonly text: string;
  readonly reasoning: string;
  readonly textCharacters?: number;
  readonly reasoningCharacters?: number;
  readonly truncated: boolean;
}

export interface StreamSettleWatermarks {
  readonly text: number;
  readonly reasoning: number;
}

function mergeProvisionalChannel(
  provisional: string,
  current: string,
  options?: { readonly truncated?: boolean; readonly totalCharacters?: number },
): string {
  if (provisional === '') return current;
  if (current === '') return provisional;
  if (options?.truncated === true && typeof options.totalCharacters === 'number' && current.length >= options.totalCharacters) {
    return current;
  }
  if (current.startsWith(provisional) || current.includes(provisional)) return current;
  if (provisional.endsWith(current)) return provisional;
  if (options?.truncated === true && provisional.includes(current)) return provisional;
  const maxOverlap = Math.min(provisional.length, current.length);
  for (let k = maxOverlap; k >= 1; k -= 1) {
    if (provisional.slice(-k) === current.slice(0, k)) {
      return provisional + current.slice(k);
    }
  }
  return provisional + current;
}

const EMPTY_STREAM: SessionStream = { text: '', reasoning: '' };

/** 暂存助手的流式输出，直到对应会话将其写入记录。 */
export class SessionStreamBuffer {
  private readonly sessions = new Map<string, SessionStream>();
  private readonly cursors = new Map<string, number>();
  private readonly watermarks = new Map<string, { text: number; reasoning: number }>();

  private bumpWatermark(sessionId: string, channel: 'text' | 'reasoning' | 'both'): void {
    const current = this.watermarks.get(sessionId) ?? { text: 0, reasoning: 0 };
    if (channel === 'text' || channel === 'both') current.text += 1;
    if (channel === 'reasoning' || channel === 'both') current.reasoning += 1;
    this.watermarks.set(sessionId, current);
  }

  settleWatermarks(sessionId: string): StreamSettleWatermarks {
    const current = this.watermarks.get(sessionId);
    return current === undefined ? { text: 0, reasoning: 0 } : { text: current.text, reasoning: current.reasoning };
  }

  generation(sessionId: string): number {
    const current = this.watermarks.get(sessionId);
    return current === undefined ? 0 : current.text + current.reasoning;
  }

  append(sessionId: string, kind: string, text: string): SessionStream | null {
    if (kind !== 'text' && kind !== 'reasoning') return null;
    const stream = this.sessions.get(sessionId) ?? { ...EMPTY_STREAM };
    stream[kind] += text;
    this.sessions.set(sessionId, stream);
    return { ...stream };
  }

  /** Merge a server-persisted provisional output snapshot with live deltas received while opening. */
  applyProvisional(
    sessionId: string,
    provisional: ProvisionalStreamSnapshot | null | undefined,
    expectedWatermarks?: StreamSettleWatermarks,
  ): SessionStream {
    if (provisional === null || provisional === undefined) return this.read(sessionId);
    const current = this.sessions.get(sessionId) ?? { ...EMPTY_STREAM };
    const nowWatermarks = this.settleWatermarks(sessionId);
    const stream: SessionStream = {
      text: expectedWatermarks === undefined || nowWatermarks.text === expectedWatermarks.text
        ? mergeProvisionalChannel(provisional.text, current.text, {
            truncated: provisional.truncated,
            totalCharacters: provisional.textCharacters,
          })
        : current.text,
      reasoning: expectedWatermarks === undefined || nowWatermarks.reasoning === expectedWatermarks.reasoning
        ? mergeProvisionalChannel(provisional.reasoning, current.reasoning, {
            truncated: provisional.truncated,
            totalCharacters: provisional.reasoningCharacters,
          })
        : current.reasoning,
    };
    if (stream.text === '' && stream.reasoning === '') this.sessions.delete(sessionId);
    else this.sessions.set(sessionId, stream);
    return { ...stream };
  }

  rememberCursor(sessionId: string, cursor: number): number {
    if (!Number.isSafeInteger(cursor) || cursor < 0) return this.cursor(sessionId);
    const next = Math.max(this.cursors.get(sessionId) ?? 0, cursor);
    this.cursors.set(sessionId, next);
    return next;
  }

  cursor(sessionId: string): number {
    return this.cursors.get(sessionId) ?? 0;
  }

  settle(sessionId: string, recordKind: string): SessionStream {
    const stream = this.sessions.get(sessionId) ?? { ...EMPTY_STREAM };
    if (recordKind === 'assistant') {
      this.bumpWatermark(sessionId, 'text');
      stream.text = '';
    } else if (recordKind === 'reasoning') {
      this.bumpWatermark(sessionId, 'reasoning');
      stream.reasoning = '';
    } else if (recordKind === 'turn') {
      // A finished turn ends every stream. Runs that are cancelled or fail keep no
      // durable message, so partial text must not carry into the next turn.
      this.bumpWatermark(sessionId, 'both');
      stream.text = '';
      stream.reasoning = '';
    }

    if (stream.text === '' && stream.reasoning === '') this.sessions.delete(sessionId);
    else this.sessions.set(sessionId, stream);
    return { ...stream };
  }

  read(sessionId: string): SessionStream {
    return { ...(this.sessions.get(sessionId) ?? EMPTY_STREAM) };
  }

  clear(sessionId: string): void {
    this.bumpWatermark(sessionId, 'both');
    this.sessions.delete(sessionId);
    this.cursors.delete(sessionId);
  }
}
