/**
 * Local Web-First HTTP + WebSocket gateway (`ligule web`).
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { KernelError } from '../errors.js';
import {
  upgradeToWebSocket,
  type WebSocketBridgeHandlers,
  type WebSocketConnection,
} from './ws-bridge.js';

export const DEFAULT_WEB_HOST = '127.0.0.1';
export const DEFAULT_WEB_PORT = 3080;
export const WEB_SESSION_COOKIE = 'ligule_web_session';
const MAX_WEB_SESSIONS = 64;
const WEB_SESSION_TTL_MS = 24 * 60 * 60 * 1_000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
});

export interface WebServerTlsOptions {
  readonly cert: string | Buffer;
  readonly key: string | Buffer;
}

export interface WebServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly allowNonLoopback?: boolean;
  /** Optional TLS credentials enabling HTTPS/WSS and `Secure` session cookies. */
  readonly tls?: WebServerTlsOptions;
  /** Explicit public hostname used for `url`/`authUrl` and Host/Origin allowlists when binding a wildcard address like `0.0.0.0`. */
  readonly publicHost?: string;
  /** Additional explicit allowed Host headers (e.g. `["192.168.1.10:3080"]`). */
  readonly allowedHosts?: readonly string[];
  readonly staticDir?: string;
  readonly launchToken?: string;
  readonly onMessage?: WebSocketBridgeHandlers['onMessage'];
  readonly onOpen?: WebSocketBridgeHandlers['onOpen'];
  readonly onClose?: WebSocketBridgeHandlers['onClose'];
  readonly onError?: WebSocketBridgeHandlers['onError'];
}

export interface RunningWebServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly authUrl: string;
  readonly launchToken: string;
  close(): Promise<void>;
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

export function shouldAutoOpenBrowser(env: NodeJS.ProcessEnv = process.env, noOpen = false): boolean {
  if (noOpen) return false;
  if (typeof env.SSH_CONNECTION === 'string' && env.SSH_CONNECTION.trim() !== '') return false;
  if (typeof env.SSH_TTY === 'string' && env.SSH_TTY.trim() !== '') return false;
  return true;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key !== '') map.set(key, val);
  }
  return map;
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'",
  );
}

function formatHostHeader(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

export async function startWebServer(options: WebServerOptions = {}): Promise<RunningWebServer> {
  const host = options.host ?? DEFAULT_WEB_HOST;
  const requestedPort = options.port ?? DEFAULT_WEB_PORT;

  if (!isLoopbackHost(host) && options.allowNonLoopback !== true) {
    throw new KernelError('web_bind_non_loopback_forbidden', {
      detail: `refusing to bind ligule web to non-loopback address '${host}' without explicit confirmation`,
    });
  }
  const useTls = options.tls !== undefined;
  const scheme = useTls ? 'https' : 'http';
  if (!isLoopbackHost(host) && !useTls) {
    process.stderr.write(
      `[ligule web] warning: non-loopback bind '${host}' is using cleartext HTTP without TLS; use an encrypted tunnel or reverse proxy to protect auth tokens and session cookies.\n`,
    );
  }

  const launchToken = options.launchToken ?? randomBytes(32).toString('base64url');
  let launchTokenUsed = false;
  const validSessions = new Map<string, number>();
  const activeSockets = new Set<WebSocketConnection>();
  const staticRoot = options.staticDir === undefined ? undefined : resolve(options.staticDir);
  const realStaticRoot = staticRoot === undefined ? undefined : await realpath(staticRoot);

  let boundPort = requestedPort;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  const pruneSessions = (now: number): void => {
    for (const [id, expiresAt] of validSessions.entries()) {
      if (expiresAt <= now) validSessions.delete(id);
    }
    while (validSessions.size > MAX_WEB_SESSIONS) {
      const oldest = validSessions.keys().next().value;
      if (oldest === undefined) break;
      validSessions.delete(oldest);
    }
  };

  const isAllowedHost = (req: IncomingMessage): boolean => {
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== 'string' || hostHeader.trim() === '') return false;
    return allowedHosts.has(hostHeader.trim().toLowerCase());
  };

  const isAllowedOrigin = (req: IncomingMessage): boolean => {
    const originHeader = req.headers.origin;
    if (typeof originHeader !== 'string' || originHeader.trim() === '') return false;
    return allowedOrigins.has(originHeader.trim().toLowerCase());
  };

  const isAuthenticated = (req: IncomingMessage): boolean => {
    pruneSessions(Date.now());
    const cookies = parseCookies(req.headers.cookie);
    const cookieValue = cookies.get(WEB_SESSION_COOKIE);
    if (cookieValue !== undefined) {
      for (const sessionId of validSessions.keys()) {
        if (safeEqual(cookieValue, sessionId)) return true;
      }
    }
    return false;
  };

  const sendError = (res: ServerResponse, status: number, code: string): void => {
    applySecurityHeaders(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code } }));
  };

  const requestHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      applySecurityHeaders(res);
      if (!isAllowedHost(req)) {
        sendError(res, 403, 'web_host_forbidden');
        return;
      }

      const rawUrl = req.url ?? '/';
      const rawPathOnly = rawUrl.split('?', 1)[0] ?? '/';
      const rawDecodedPath = (() => {
        try {
          return decodeURIComponent(rawPathOnly);
        } catch {
          return null;
        }
      })();
      if (
        rawDecodedPath === null
        || rawDecodedPath.includes('\0')
        || /(^|[\\/])\.\.([\\/]|$)/.test(rawPathOnly)
        || /(^|[\\/])\.\.([\\/]|$)/.test(rawDecodedPath)
        || /%2e%2e/i.test(rawUrl)
      ) {
        sendError(res, 403, 'web_path_forbidden');
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, `${scheme}://${formatHostHeader(host, boundPort)}`);
      } catch {
        sendError(res, 400, 'web_url_invalid');
        return;
      }

      const decodedPath = rawDecodedPath;

      if (parsedUrl.pathname === '/auth') {
        if (launchTokenUsed) {
          sendError(res, 401, 'web_token_used');
          return;
        }
        const token = parsedUrl.searchParams.get('token') ?? '';
        if (!safeEqual(token, launchToken)) {
          sendError(res, 401, 'web_token_invalid');
          return;
        }
        launchTokenUsed = true;
        const sessionId = randomBytes(32).toString('base64url');
        validSessions.set(sessionId, Date.now() + WEB_SESSION_TTL_MS);
        pruneSessions(Date.now());
        const secureAttr = useTls ? '; Secure' : '';
        res.writeHead(303, {
          Location: '/',
          'Set-Cookie': `${WEB_SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; SameSite=Strict${secureAttr}`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      if (parsedUrl.pathname === '/api/health') {
        if (!isAuthenticated(req)) {
          sendError(res, 401, 'web_auth_required');
          return;
        }
        if (req.headers.origin !== undefined && !isAllowedOrigin(req)) {
          sendError(res, 403, 'web_origin_forbidden');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, clientKind: 'web' }));
        return;
      }

      if (parsedUrl.pathname.startsWith('/api/')) {
        if (!isAuthenticated(req)) {
          sendError(res, 401, 'web_auth_required');
          return;
        }
        if (req.headers.origin !== undefined && !isAllowedOrigin(req)) {
          sendError(res, 403, 'web_origin_forbidden');
          return;
        }
        sendError(res, 404, 'web_api_not_found');
        return;
      }

      if (!isAuthenticated(req)) {
        sendError(res, 401, 'web_auth_required');
        return;
      }

      if (realStaticRoot === undefined) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><meta charset="utf-8"><title>Ligule Web</title></head><body><h1>Ligule Web Gateway</h1></body></html>');
        return;
      }

      const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
      const segments = relPath.split('/');
      if (segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0'))) {
        sendError(res, 403, 'web_path_forbidden');
        return;
      }
      const isWithinStaticRoot = (absPath: string): boolean =>
        absPath === realStaticRoot || absPath.startsWith(`${realStaticRoot}${sep}`);

      const candidatePath = resolve(realStaticRoot, relPath);
      if (!isWithinStaticRoot(candidatePath)) {
        sendError(res, 403, 'web_path_forbidden');
        return;
      }
      let targetPath: string;
      let fileInfo;
      try {
        targetPath = await realpath(candidatePath);
        if (!isWithinStaticRoot(targetPath)) {
          sendError(res, 403, 'web_path_forbidden');
          return;
        }
        fileInfo = await stat(targetPath);
      } catch {
        // SPA fallback to index.html for extension-less routes only.
        if (extname(relPath) !== '') {
          sendError(res, 404, 'web_static_not_found');
          return;
        }
        try {
          const fallbackPath = await realpath(resolve(realStaticRoot, 'index.html'));
          if (!isWithinStaticRoot(fallbackPath)) {
            sendError(res, 403, 'web_path_forbidden');
            return;
          }
          targetPath = fallbackPath;
          fileInfo = await stat(targetPath);
        } catch {
          sendError(res, 404, 'web_static_not_found');
          return;
        }
      }
      if (!fileInfo.isFile()) {
        sendError(res, 404, 'web_static_not_found');
        return;
      }

      const body = await readFile(targetPath);
      const mime = MIME_TYPES[extname(targetPath).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      res.end(body);
    } catch (error) {
      if (!res.headersSent) {
        sendError(res, 500, error instanceof KernelError ? error.code : 'web_server_error');
      } else {
        res.end();
      }
    }
  };

  const server = useTls
    ? createHttpsServer({ cert: options.tls!.cert, key: options.tls!.key }, (req, res) => { void requestHandler(req, res); })
    : createServer((req, res) => { void requestHandler(req, res); });

  server.on('upgrade', (req, socket) => {
    if (!isAllowedHost(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAllowedOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthenticated(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${formatHostHeader(host, boundPort)}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const conn = upgradeToWebSocket(req, socket, {
      onOpen: (ws) => {
        activeSockets.add(ws);
        options.onOpen?.(ws);
      },
      onMessage: options.onMessage ?? (() => {}),
      onClose: (ws) => {
        activeSockets.delete(ws);
        options.onClose?.(ws);
      },
      onError: options.onError,
    });
    if (conn === undefined) return;
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new KernelError('web_server_address_invalid', { detail: 'failed to determine bound HTTP port' });
  }
  boundPort = address.port;
  const normalizedHosts = new Set<string>();
  const normalizedOrigins = new Set<string>();
  const addAllowedOrigin = (rawHostOrHostPort: string): void => {
    const withPort = rawHostOrHostPort.includes(':') && !rawHostOrHostPort.startsWith('[')
      ? rawHostOrHostPort
      : formatHostHeader(rawHostOrHostPort.replace(/^\[|\]$/g, ''), boundPort);
    const normalizedUrl = new URL(`${scheme}://${withPort}`);
    normalizedHosts.add(normalizedUrl.host.toLowerCase());
    normalizedOrigins.add(normalizedUrl.origin.toLowerCase());
  };
  const publicHost = options.publicHost ?? host;
  addAllowedOrigin(formatHostHeader(host, boundPort));
  if (publicHost !== host) {
    addAllowedOrigin(formatHostHeader(publicHost, boundPort));
  }
  if (options.allowedHosts !== undefined) {
    for (const entry of options.allowedHosts) {
      addAllowedOrigin(entry);
    }
  }
  if (isLoopbackHost(host)) {
    addAllowedOrigin(formatHostHeader('localhost', boundPort));
    addAllowedOrigin(formatHostHeader('127.0.0.1', boundPort));
  }
  allowedHosts = normalizedHosts;
  allowedOrigins = normalizedOrigins;

  const displayOrigin = new URL(`${scheme}://${formatHostHeader(publicHost, boundPort)}`).origin;
  const url = displayOrigin;
  const authUrl = `${url}/auth?token=${encodeURIComponent(launchToken)}`;

  return Object.freeze({
    host,
    port: boundPort,
    url,
    authUrl,
    launchToken,
    async close(): Promise<void> {
      for (const ws of [...activeSockets]) {
        ws.close(1001, 'server shutting down');
      }
      activeSockets.clear();
      server.closeIdleConnections?.();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) rejectClose(error);
          else resolveClose();
        });
      });
    },
  });
}
