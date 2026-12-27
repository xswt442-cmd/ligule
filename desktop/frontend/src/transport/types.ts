import type { Frame, Transport } from '../protocol';

export type ClientTransportKind = 'ipc' | 'ws';

export interface ClientTransportCapabilities {
  readonly nativeFileDialog: boolean;
  readonly nativeNotifications: boolean;
  readonly webNotifications: boolean;
  readonly quitConfirmation: boolean;
}

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'reconnecting';

export interface ClientTransport extends Transport {
  readonly kind: ClientTransportKind;
  readonly capabilities: ClientTransportCapabilities;
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  onNotification(handler: (message: Frame) => void): () => void;
  onConnectionChange(handler: (state: ConnectionState) => void): () => void;
  close(): void;
}
