/**
 * @experimental IM automation layer types.
 */

export type ImReceiptStatus = 'confirmed' | 'failed' | 'partial' | 'uncertain';

export interface ImAllowlist {
  readonly allowedChatIds: readonly string[];
  readonly allowedSenderIds: readonly string[];
}

export interface ImInboundMessage {
  readonly messageKey: string;
  readonly chatKey: string;
  readonly seq: number;
  readonly sourceId: string;
  readonly senderId: string;
  readonly addressed: boolean;
  readonly text: string;
  readonly grantId: string;
  readonly mediaUrls?: readonly string[];
}

export interface ImInboundResult {
  readonly accepted: boolean;
  readonly deduplicated: boolean;
  readonly reason?: 'not_allowlisted' | 'missing_grant';
  readonly source: 'im';
  readonly messageKey: string;
  readonly grantId: string;
}

export interface ImOutboundMessage {
  readonly operationId: string;
  readonly chatKey: string;
  readonly text: string;
  readonly replyToMessageKey?: string;
}

export interface ImReceipt {
  readonly operationId: string;
  readonly chatKey: string;
  readonly contentHash: string;
  readonly status: ImReceiptStatus;
  readonly platformRef: string | null;
  readonly reused: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ImApprovalReplyRequest {
  readonly source: 'im';
  readonly rememberScope?: string;
  readonly rememberTarget?: string;
}

export interface ImAdapter {
  readonly id: string;
  sendMessage(message: ImOutboundMessage): Promise<{ readonly platformRef?: string }>;
}

export interface ImServiceStatus {
  readonly adapters: readonly string[];
  readonly allowlistChats: number;
  readonly allowlistSenders: number;
  readonly pendingMessages: number;
  readonly receiptsByStatus: Readonly<Record<ImReceiptStatus, number>>;
}

export interface ImService {
  readonly allowlist: ImAllowlist;
  registerAdapter(adapter: ImAdapter): void;
  ingestInbound(message: ImInboundMessage): Promise<ImInboundResult>;
  sendOutbound(adapterId: string, message: ImOutboundMessage): Promise<ImReceipt>;
  fetchMedia(rawUrl: string, timeoutMs?: number): Promise<{ readonly url: string; readonly contentType: string; readonly bytes: Uint8Array }>;
  assertApprovalBoundary(request: ImApprovalReplyRequest): void;
  status(): ImServiceStatus;
  open(): void;
  close(): Promise<void>;
}
