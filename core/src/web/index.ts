/**
 * Public exports for `core/src/web/`.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
export {
  DEFAULT_WEB_HOST,
  DEFAULT_WEB_PORT,
  isLoopbackHost,
  shouldAutoOpenBrowser,
  startWebServer,
  WEB_SESSION_COOKIE,
  type RunningWebServer,
  type WebServerOptions,
} from './server.js';
export {
  computeWebSocketAccept,
  encodeWebSocketFrame,
  upgradeToWebSocket,
  WEB_WS_MAX_FRAME_BYTES,
  type WebClientKind,
  type WebSocketBridgeHandlers,
  type WebSocketConnection,
} from './ws-bridge.js';
