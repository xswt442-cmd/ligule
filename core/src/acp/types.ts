/**
 * @experimental Agent Client Protocol (ACP) stdio server types.
 */

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_MAX_FRAME_BYTES = 1024 * 1024;

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface AcpTextBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface AcpImageBlock {
  readonly type: 'image';
  readonly mimeType: string;
  readonly data: string;
}

export type AcpContentBlock = AcpTextBlock | AcpImageBlock;

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly agentCapabilities: {
    readonly experimental: boolean;
    readonly loadSession: boolean;
    readonly promptCapabilities: {
      readonly image: boolean;
      readonly audio: boolean;
      readonly embeddedContext: boolean;
    };
    readonly sessions: {
      readonly new: boolean;
      readonly load: boolean;
      readonly list: boolean;
      readonly close: boolean;
    };
    readonly prompt: {
      readonly text: boolean;
      readonly image: boolean;
      readonly streaming: boolean;
    };
    readonly cancel: boolean;
    readonly setModel: boolean;
    readonly approvals: 'bidirectional' | 'deny';
  };
}

export interface StartAcpServerOptions {
  readonly projectRoot: string;
  readonly version: string;
  readonly flags?: string[];
  readonly modeName?: string;
  readonly operator?: boolean;
  readonly grantId?: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly errorOutput?: NodeJS.WritableStream;
  readonly signal?: AbortSignal;
}
