import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import zlib from 'node:zlib';
import { MAX_PAGE_BYTES } from '../audit/run.ts';
import type { CaptureInput } from '../types.ts';
import { validateCaptureInput } from '../validate.ts';
import { isPublicAddress } from './address.ts';
import { CaptureError } from './firecrawl.ts';

export interface PlainOptions { readonly timeoutMs?: number }
export interface PlainDeps {
  readonly resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  readonly allow?: (address: string) => boolean;
  readonly now?: () => Date;
}

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 5;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_LOCATION_CHARS = 16 * 1024;
const META_PRESCAN_BYTES = 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HEADERS = {
  'User-Agent': 'product-graph-audit/1',
  Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
  'Accept-Encoding': 'gzip, deflate, br',
  Connection: 'close',
};
const DECODERS: Record<string, (b: Buffer, o: zlib.ZlibOptions) => Buffer> = {
  gzip: zlib.gunzipSync, 'x-gzip': zlib.gunzipSync, deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
};

const tooLarge = () => new CaptureError(`page is larger than ${MAX_PAGE_BYTES} bytes`);

/** Messages carry only an error code, never a header, address or page content. */
function failed(e: unknown): CaptureError {
  if (e instanceof CaptureError) return e;
  const code = (e as { code?: unknown } | null)?.code;
  return new CaptureError(typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? `fetch failed: ${code}` : 'fetch failed');
}

/** Steps 1-2: parse, check the address, return the one address to connect to. */
async function pinAddress(u: URL, resolve: NonNullable<PlainDeps['resolve']>, allow: (a: string) => boolean) {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const refused = () => new CaptureError('address not allowed');
  if (isIP(host)) {
    if (!allow(host)) throw refused();
    return { address: host, family: isIP(host) };
  }
  let list: { address: string; family: number }[];
  try { list = await resolve(host); } catch { throw new CaptureError('dns lookup failed'); }
  if (!Array.isArray(list) || list.length === 0) throw new CaptureError('dns lookup failed');
  for (const e of list) if (typeof e?.address !== 'string' || !isIP(e.address) || !allow(e.address)) throw refused();
  const pick = list.find((e) => isIP(e.address) === 4) ?? list[0]!;
  return { address: pick.address, family: isIP(pick.address) };
}

function isUtf16Label(label: string): boolean {
  try { return new TextDecoder(label).encoding.startsWith('utf-16'); } catch { return false; }
}

function charsetOf(head: Buffer, contentType: string): string {
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8';
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be';
  const fromHeader = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  const prefix = head.subarray(0, META_PRESCAN_BYTES).toString('latin1');
  for (const tag of prefix.matchAll(/<meta\b[^>]*/gi)) {
    const label = /charset\s*=\s*["']?\s*([^\s"'>;/]+)/i.exec(tag[0])?.[1];
    if (label && !isUtf16Label(label)) return label;
  }
  return 'utf-8';
}

function decodeText(bytes: Buffer, contentType: string): string {
  const label = charsetOf(bytes, contentType);
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(label); } catch { decoder = new TextDecoder('utf-8'); }
  return decoder.decode(bytes);
}

/** Plain HTTP(S) GET. The socket connects to the address that passed `allow`, on every hop. */
export async function fetchPlain(url: string, opts: PlainOptions = {}, deps: PlainDeps = {}): Promise<CaptureInput> {
  const resolve = deps.resolve ?? ((h: string) => dnsLookup(h, { all: true }));
  const allow = deps.allow ?? isPublicAddress;
  const now = deps.now ?? (() => new Date());
  let req: http.ClientRequest | undefined;
  let over = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { over = true; req?.destroy(); reject(new CaptureError('timed out')); }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  });

  async function hop(u: URL): Promise<http.IncomingMessage> {
    const pinned = await pinAddress(u, resolve, allow);
    if (over) throw new CaptureError('timed out');
    return new Promise((ok, no) => {
      const mod = u.protocol === 'https:' ? https : http;
      const r = mod.request(u, {
        method: 'GET', agent: false, headers: HEADERS, maxHeaderSize: MAX_HEADER_BYTES,
        lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
          o?.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family)) as never,
      }, (res) => {
        // Read synchronously: after an await the socket may already be gone on a malformed response.
        try {
          if (allow(res.socket.remoteAddress as string)) return ok(res);
          res.destroy();
          no(new CaptureError('address not allowed'));
        } catch (e) { res.destroy(); no(failed(e)); }
      });
      req = r;
      r.on('error', (e) => no(failed(e)));
      r.end();
    });
  }

  async function run(): Promise<string> {
    let cur: URL;
    let next = url;
    for (let n = 0; ; n++) {
      try { cur = new URL(next); } catch { throw new CaptureError('url must be an absolute http(s) URL'); }
      if (cur.protocol !== 'http:' && cur.protocol !== 'https:') throw new CaptureError('url must be an absolute http(s) URL');
      if (cur.username || cur.password) throw new CaptureError('url has credentials');
      const res = await hop(cur);
      const status = res.statusCode ?? 0;
      if (REDIRECT_STATUSES.has(status)) {
        res.destroy();
        let target: URL;
        const location = res.headers.location;
        if (!location || location.length > MAX_LOCATION_CHARS) throw new CaptureError('bad redirect');
        try { target = new URL(location, cur); } catch { throw new CaptureError('bad redirect'); }
        if (cur.protocol === 'https:' && target.protocol === 'http:') throw new CaptureError('redirect from https to http');
        if (n >= MAX_REDIRECTS) throw new CaptureError('too many redirects');
        next = target.href;
        continue;
      }
      return readPage(res, status);
    }
  }

  async function readPage(res: http.IncomingMessage, status: number): Promise<string> {
    if (status !== 200) throw new CaptureError(`target page returned status ${status}`);
    const contentType = res.headers['content-type'] ?? '';
    const media = contentType.split(';')[0]!.trim().toLowerCase();
    if (media !== 'text/html' && media !== 'application/xhtml+xml') throw new CaptureError('not an HTML page');
    const encoding = (res.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
    const decode = encoding === 'identity' || !Object.hasOwn(DECODERS, encoding) ? undefined : DECODERS[encoding];
    if (encoding !== 'identity' && !decode) throw new CaptureError('unsupported content-encoding');
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of res) {
        size += (chunk as Buffer).length;
        if (size > MAX_PAGE_BYTES) throw tooLarge();
        chunks.push(chunk as Buffer);
      }
    } catch (e) { throw failed(e); }
    let bytes = Buffer.concat(chunks);
    if (decode) {
      try { bytes = decode(bytes, { maxOutputLength: MAX_PAGE_BYTES }); } catch (e) {
        throw (e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : new CaptureError('could not decode the page');
      }
    }
    return decodeText(bytes, contentType);
  }

  try {
    const body = await Promise.race([run(), deadline]);
    return validateCaptureInput({ url, capturedAt: now().toISOString(), contentType: 'text/html', body });
  } catch (e) {
    throw failed(e);
  } finally {
    over = true;
    clearTimeout(timer);
    req?.destroy();
  }
}
