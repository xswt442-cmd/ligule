export type SessionStream = { text: string; reasoning: string };

export interface ProvisionalStreamSnapshot {
  readonly responseId: string;
  readonly text: string;
  readonly reasoning: string;
  readonly truncated: boolean;
}

const EMPTY_STREAM: SessionStream = { text: '', reasoning: '' };

/** 暂存助手的流式输出，直到对应会话将其写入记录。 */
export class SessionStreamBuffer {
  private readonly sessions = new Map<string, SessionStream>();
  private readonly cursors = new Map<string, number>();
  private readonly generations = new Map<string, number>();

  private bumpGeneration(sessionId: string): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
  }

  generation(sessionId: string): number {
    return this.generations.get(sessionId) ?? 0;
  }

  append(sessionId: string, kind: string, text: string): SessionStream | null {
    if (kind !== 'text' && kind !== 'reasoning') return null;
    this.bumpGeneration(sessionId);
    const stream = this.sessions.get(sessionId) ?? { ...EMPTY_STREAM };
    stream[kind] += text;
    this.sessions.set(sessionId, stream);
    return { ...stream };
  }

  /** Replace live buffer with a server-persisted provisional output snapshot on reconnect. */
  applyProvisional(sessionId: string, provisional: ProvisionalStreamSnapshot | null | undefined): SessionStream {
    if (provisional === null || provisional === undefined) return this.read(sessionId);
    const stream: SessionStream = { text: provisional.text, reasoning: provisional.reasoning };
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
    this.bumpGeneration(sessionId);
    const stream = this.sessions.get(sessionId) ?? { ...EMPTY_STREAM };
    if (recordKind === 'assistant') stream.text = '';
    else if (recordKind === 'reasoning') stream.reasoning = '';
    // A finished turn ends every stream. Runs that are cancelled or fail keep no
    // durable message, so partial text must not carry into the next turn.
    else if (recordKind === 'turn') {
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
    this.sessions.delete(sessionId);
    this.cursors.delete(sessionId);
  }
}
