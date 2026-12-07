import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const MCP_PATH = '/mcp';
export const MAX_BODY_BYTES = 1_000_000;
const MAX_ORIGINS = 20;
const LOOPBACK_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class ConfigError extends Error {}

export interface HttpConfig { readonly host: string; readonly port: number; readonly token: string | null; readonly allowedOrigins: readonly string[] }
export interface RequestMeta { readonly method: string | undefined; readonly url: string | undefined;
  readonly headers: { readonly [name: string]: string | readonly string[] | undefined } }
export interface Rejection { readonly status: number; readonly message: string; readonly headers?: { readonly [name: string]: string } }

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.split('.')[0] === '127');
}

export function httpConfig(flags: { readonly host?: string; readonly port?: string }, env: Record<string, string | undefined>): HttpConfig {
  const host = flags.host ?? env.PRODUCT_GRAPH_HTTP_HOST ?? '127.0.0.1';
  if (host !== 'localhost' && isIP(host) === 0) throw new ConfigError('PRODUCT_GRAPH_HTTP_HOST must be localhost or an IP address');

  const portText = flags.port ?? env.PRODUCT_GRAPH_HTTP_PORT ?? '3920';
  if (!/^\d{1,5}$/.test(portText) || Number(portText) > 65535) throw new ConfigError('PRODUCT_GRAPH_HTTP_PORT must be an integer from 0 to 65535');

  const rawToken = env.PRODUCT_GRAPH_HTTP_TOKEN;
  const token = rawToken === undefined || rawToken === '' ? null : rawToken;
  if (token !== null && !/^[\x21-\x7e]{32,512}$/.test(token)) {
    throw new ConfigError('PRODUCT_GRAPH_HTTP_TOKEN must be 32 to 512 printable ASCII characters without spaces (try: openssl rand -base64 32)');
  }

  const origins = (env.PRODUCT_GRAPH_HTTP_ORIGINS ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (origins.length > MAX_ORIGINS) throw new ConfigError(`PRODUCT_GRAPH_HTTP_ORIGINS allows at most ${MAX_ORIGINS} origins`);
  const allowedOrigins = origins.map((o) => {
    const lower = o.toLowerCase();
    let ok = false;
    try { ok = new URL(o).origin === lower; } catch { /* invalid */ }
    if (!ok) throw new ConfigError('PRODUCT_GRAPH_HTTP_ORIGINS contains an entry that is not a bare origin such as https://example.com');
    return lower;
  });

  if (!isLoopbackHost(host) && token === null) throw new ConfigError(`refusing to bind ${host} without PRODUCT_GRAPH_HTTP_TOKEN`);
  return { host, port: Number(portText), token, allowedOrigins };
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

export function tokenMatches(authorization: string | undefined, token: string): boolean {
  const m = authorization === undefined ? null : /^Bearer ([\x21-\x7e]+)$/i.exec(authorization);
  if (m === null) return false;
  return timingSafeEqual(sha256(m[1]!), sha256(token));
}

function originAllowed(origin: string, cfg: HttpConfig): boolean {
  const lower = origin.toLowerCase();
  if (cfg.allowedOrigins.includes(lower)) return true;
  if (!isLoopbackHost(cfg.host)) return false;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && u.origin === lower && LOOPBACK_ORIGIN_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

const LOOPBACK_HOST_HEADER = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i;

/** Host header (single value or not) against a loopback bind; port 0 means ephemeral, so any port. */
function hostAllowed(host: string | undefined | null, port: number): boolean {
  const m = typeof host === 'string' ? LOOPBACK_HOST_HEADER.exec(host) : null;
  if (m === null) return false;
  return port === 0 || Number(m[1] ?? '80') === port;
}

const reject = (status: number, message: string, headers?: { [name: string]: string }): Rejection =>
  headers === undefined ? { status, message } : { status, message, headers };
const BAD_HEADER = reject(400, 'duplicate header');

export function checkRequest(meta: RequestMeta, cfg: HttpConfig, supportedVersions: readonly string[]): Rejection | null {
  const h = meta.headers;
  const single = (name: string): string | undefined | null => {
    const v = h[name];
    return typeof v === 'string' || v === undefined ? v : null; // null = arrived as an array
  };

  // Blocks DNS rebinding without an Origin, and tunnels quietly publishing a loopback server.
  if (isLoopbackHost(cfg.host) && !hostAllowed(single('host'), cfg.port)) return reject(403, 'host not allowed');

  const origin = single('origin');
  if (origin === null) return BAD_HEADER;
  if (origin !== undefined && !originAllowed(origin, cfg)) return reject(403, 'origin not allowed');

  if (cfg.token !== null) {
    const auth = single('authorization');
    if (auth === null) return BAD_HEADER;
    if (!tokenMatches(auth, cfg.token)) return reject(401, 'unauthorized', { 'WWW-Authenticate': 'Bearer realm="product-graph"' });
  }

  if (meta.url === undefined || meta.url.split('?')[0] !== MCP_PATH) return reject(404, 'not found');
  if (meta.method !== 'POST') return reject(405, 'method not allowed', { Allow: 'POST' });

  const ctype = single('content-type');
  if (ctype === null) return BAD_HEADER;
  if (ctype === undefined || ctype.split(';')[0]!.trim().toLowerCase() !== 'application/json') {
    return reject(415, 'content-type must be application/json');
  }

  const accept = single('accept');
  if (accept === null) return BAD_HEADER;
  if (accept !== undefined && !accept.split(',').some((r) => ['application/json', 'application/*', '*/*'].includes(r.split(';')[0]!.trim().toLowerCase()))) {
    return reject(406, 'accept must allow application/json');
  }

  const version = single('mcp-protocol-version');
  if (version === null) return BAD_HEADER;
  if (version !== undefined && !supportedVersions.includes(version)) return reject(400, 'unsupported protocol version');

  const length = single('content-length');
  if (length === null) return BAD_HEADER;
  if (length !== undefined) {
    if (!/^\d+$/.test(length)) return reject(400, 'invalid content-length');
    if (Number(length) > MAX_BODY_BYTES) return reject(413, 'payload too large');
  }
  return null;
}
