import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { GraphReader } from '../types.ts';
import { handleMessage, SUPPORTED_PROTOCOL_VERSIONS } from './server.ts';
import { checkRequest, MAX_BODY_BYTES } from './http-policy.ts';
import type { HttpConfig } from './http-policy.ts';
import { addressKey, createRateLimiter } from './rate-limit.ts';
import type { RateLimitOptions } from './rate-limit.ts';

export interface HttpServerOptions {
  readonly handle?: (reader: GraphReader, msg: unknown) => object | null; // default handleMessage
  readonly idleTimeoutMs?: number;    // default 30000
  readonly requestTimeoutMs?: number; // default 15000
  readonly maxConnectionsPerAddress?: number; // default 16
  readonly rateLimit?: RateLimitOptions;
}

const HEADERS_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const CONNECTIONS_CHECK_MS = 1_000; // how often node enforces requestTimeout (its default is 30 s)
const MAX_CONNECTIONS_PER_ADDRESS = 16;
const MAX_HEADERS = 64;
const CLOSING_STATUSES = [401, 403, 413];
const LINGER_MS = 2_000; // how long a closing socket keeps draining input before it is destroyed
const BARE_400 = 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

type Reply = { readonly status: number; readonly body: object | null };

// Transport-level errors are answers to no request, so they carry no id key.
const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message } });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const noop = () => {};

/**
 * Lingering close for a response sent before the request body was read. Closing a socket with
 * unread input makes the kernel send RST, and the client then drops the response it already had.
 * So: let node half-close (FIN after the response), keep discarding input, destroy after LINGER_MS.
 * Why not write the reply to the socket ourselves and end() it: that bypasses node's response queue,
 * so a rejected pipelined request could be answered before the earlier request's reply is written.
 */
const lingering = new WeakSet<Socket>(); // marked synchronously, so a request parsed in the same read is caught too

function lingerOnClose(socket: Socket): void {
  lingering.add(socket);
  // With Connection: close node calls destroySoon() after the response, which destroys at once;
  // without it, node falls back to socket.end(). Instance property, so only this socket changes.
  (socket as { destroySoon?: unknown }).destroySoon = undefined;
  const timer = setTimeout(() => socket.destroy(), LINGER_MS).unref();
  socket.once('close', () => clearTimeout(timer));
}

/** Maps one complete request body to the status and JSON body to send. */
function answer(handle: NonNullable<HttpServerOptions['handle']>, reader: GraphReader, raw: Buffer): Reply {
  let msg: unknown;
  try {
    msg = JSON.parse(raw.toString('utf8'));
  } catch {
    return { status: 400, body: rpcError(-32700, 'Parse error') };
  }
  // A response from the client: we never send requests, so there is nothing to match it to.
  if (isObj(msg) && typeof msg.method !== 'string' && ('result' in msg || 'error' in msg)) return { status: 202, body: null };
  let out: object | null;
  try {
    out = handle(reader, msg);
  } catch {
    return { status: 500, body: rpcError(-32603, 'Internal error') };
  }
  if (out === null) return { status: 202, body: null };
  const code = (out as { error?: { code?: unknown } }).error?.code;
  return { status: code === -32600 || code === -32700 ? 400 : 200, body: out };
}

/** Serves MCP Streamable HTTP (stateless, POST-only, JSON responses) on MCP_PATH. Returned server is not listening. */
export function createMcpHttpServer(reader: GraphReader, cfg: HttpConfig, opts?: HttpServerOptions): Server {
  const handle = opts?.handle ?? handleMessage;
  const idleTimeoutMs = opts?.idleTimeoutMs ?? 30_000;
  const requestTimeoutMs = opts?.requestTimeoutMs ?? 15_000;
  const maxPerAddress = opts?.maxConnectionsPerAddress ?? MAX_CONNECTIONS_PER_ADDRESS;
  const limiter = createRateLimiter(opts?.rateLimit);
  const socketKeys = new WeakMap<Socket, string>(); // addressKey taken once at connect: remoteAddress can vanish after a reset
  const openPerKey = new Map<string, number>();

  function onRequest(req: IncomingMessage, res: ServerResponse): void {
    req.on('error', noop); // aborted or reset sockets must never throw
    res.on('error', noop);
    if (lingering.has(req.socket)) { // pipelined behind a closing reply: discard, never handle
      req.resume();
      return;
    }
    let responded = false;
    const reply = (status: number, body: object | null, extra?: { readonly [name: string]: string }, close = false): void => {
      if (responded) return;
      responded = true;
      const payload = body === null ? '' : JSON.stringify(body);
      const headers = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(body !== null && { 'Content-Type': 'application/json' }),
        'Content-Length': String(Buffer.byteLength(payload)),
        ...extra,
        ...(close && { Connection: 'close' }),
      };
      if (close) lingerOnClose(req.socket);
      res.writeHead(status, headers).end(payload);
    };

    const key = socketKeys.get(req.socket) ?? addressKey(req.socket.remoteAddress);
    const blocked = limiter.blockedFor(key, Date.now());
    if (blocked > 0) {
      reply(429, rpcError(-32000, 'too many failed authentication attempts'), { 'Retry-After': String(blocked) }, true);
      return;
    }

    // Node drops header lines past maxHeadersCount, so a duplicate there would go unseen: refuse a possibly truncated request.
    if (req.rawHeaders.length >= 2 * MAX_HEADERS) {
      reply(431, rpcError(-32000, 'too many headers'), undefined, true);
      return;
    }

    // headersDistinct keeps repeated lines that req.headers silently drops, so the policy can refuse them.
    const rejection = checkRequest({ method: req.method, url: req.url, headers: req.headersDistinct }, cfg, SUPPORTED_PROTOCOL_VERSIONS);
    if (rejection !== null) {
      // Only a wrong token is a guess; a missing header is what cross-site <img> requests look like.
      if (rejection.status === 401 && req.headersDistinct.authorization !== undefined) limiter.authFailed(key, Date.now());
      reply(rejection.status, rpcError(-32000, rejection.message), rejection.headers, CLOSING_STATUSES.includes(rejection.status));
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      if (responded) return; // after a 413: discard until the socket is destroyed
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        reply(413, rpcError(-32000, 'payload too large'), undefined, true);
        return;
      }
      chunks.push(chunk);
    });
    // 'end' never fires for an aborted request, so nothing is handled or written then.
    req.on('end', () => {
      if (responded) return;
      const wait = limiter.take(key, Date.now());
      if (wait > 0) {
        reply(429, rpcError(-32000, 'too many requests'), { 'Retry-After': String(wait) });
        return;
      }
      const r = answer(handle, reader, Buffer.concat(chunks));
      reply(r.status, r.body);
    });
  }

  const server = createServer({
    headersTimeout: Math.min(HEADERS_TIMEOUT_MS, requestTimeoutMs), // node requires headersTimeout <= requestTimeout
    requestTimeout: requestTimeoutMs,
    connectionsCheckingInterval: Math.min(CONNECTIONS_CHECK_MS, requestTimeoutMs),
  }, onRequest);
  server.keepAliveTimeout = Math.min(KEEP_ALIVE_TIMEOUT_MS, idleTimeoutMs); // between requests this replaces the idle timeout
  server.maxHeadersCount = MAX_HEADERS;
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 1000;
  server.on('connection', (socket: Socket) => {
    const key = addressKey(socket.remoteAddress);
    const open = openPerKey.get(key) ?? 0;
    if (open >= maxPerAddress) {
      socket.destroy(); // no response, not counted
      return;
    }
    openPerKey.set(key, open + 1);
    socketKeys.set(socket, key);
    socket.once('close', () => {
      const left = (openPerKey.get(key) ?? 1) - 1;
      if (left > 0) openPerKey.set(key, left);
      else openPerKey.delete(key);
    });
  });
  server.setTimeout(idleTimeoutMs, (socket) => socket.destroy());
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end(BARE_400);
    else socket.destroy();
  });
  return server;
}
