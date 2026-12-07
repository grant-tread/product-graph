import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { connect } from 'node:net';
import type { Socket, AddressInfo } from 'node:net';
import type { GraphReader } from '../src/types.ts';
import { handleMessage } from '../src/mcp/server.ts';
import { httpConfig, MAX_BODY_BYTES } from '../src/mcp/http-policy.ts';
import type { HttpConfig } from '../src/mcp/http-policy.ts';
import { createMcpHttpServer } from '../src/mcp/http.ts';
import type { HttpServerOptions } from '../src/mcp/http.ts';

const TOKEN = 'test-token-0123456789abcdef-0123456789'; // >= 32 characters
const NO_AUTH = httpConfig({ port: '0' }, {});
const WITH_AUTH = httpConfig({ port: '0' }, { PRODUCT_GRAPH_HTTP_TOKEN: TOKEN });
const READER = {} as GraphReader; // ping and the error paths never read the graph
const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
const CT = 'Content-Type: application/json';
const GOOD_AUTH = `Authorization: Bearer ${TOKEN}`;
const BAD_AUTH = `Authorization: Bearer ${'x'.repeat(40)}`;
const servers: Server[] = [];

after(() => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
});

async function start(opts?: HttpServerOptions, cfg: HttpConfig = NO_AUTH): Promise<{ server: Server; port: number }> {
  const server = createMcpHttpServer(READER, cfg, opts);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return { server, port: (server.address() as AddressInfo).port };
}

/** A handle that counts its calls and answers like handleMessage. */
function counting() {
  const c = { calls: 0, handle: (rd: GraphReader, m: unknown) => { c.calls++; return handleMessage(rd, m); } };
  return c;
}

/** One HTTP/1.1 request; `lines` are extra header lines (Host and Content-Length are added). */
function msg(port: number, lines: readonly string[], body = PING, path = '/mcp'): string {
  return `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${lines.map((l) => `${l}\r\n`).join('')}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

interface RawRes { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string }

/** A keep-alive client socket that reads responses one by one. */
function open(port: number) {
  const sock = connect(port, '127.0.0.1');
  sock.setEncoding('latin1');
  sock.on('error', () => {});
  let buf = '';
  let received = 0;
  let isClosed = false;
  let wake = () => {};
  sock.on('data', (c: string) => { buf += c; received += c.length; wake(); });
  const closed = new Promise<number>((r) => sock.once('close', () => { isClosed = true; wake(); r(Date.now()); }));
  async function next(): Promise<RawRes> {
    for (;;) {
      const end = buf.indexOf('\r\n\r\n');
      if (end >= 0) {
        const lines = buf.slice(0, end).split('\r\n');
        const headers = Object.fromEntries(lines.slice(1).map((l) => {
          const i = l.indexOf(':');
          return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()];
        }));
        const len = Number(headers['content-length'] ?? 0);
        if (buf.length >= end + 4 + len) {
          const body = buf.slice(end + 4, end + 4 + len);
          buf = buf.slice(end + 4 + len);
          return { status: Number(lines[0]!.split(' ')[1]), headers, body };
        }
      }
      if (isClosed) throw new Error(`socket closed before a full response (${received} bytes)`);
      await new Promise<void>((r) => { wake = r; });
    }
  }
  const send = (data: string): Promise<RawRes> => { sock.write(data); return next(); };
  return { sock, send, next, closed, received: () => received };
}

/** Sends one request on a fresh socket and returns the response; the socket is destroyed after. */
async function once(port: number, data: string): Promise<RawRes> {
  const c = open(port);
  try { return await c.send(data); } finally { c.sock.destroy(); }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const fail = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${what}: not within ${ms} ms`)), ms); });
  return Promise.race([p, fail]).finally(() => clearTimeout(timer));
}

/** A transport error body: exactly jsonrpc and error, no id key. */
function assertError(r: RawRes, status: number, code: number, message?: string) {
  assert.equal(r.status, status);
  const body = JSON.parse(r.body);
  assert.deepEqual(Object.keys(body).sort(), ['error', 'jsonrpc'], `no id key in ${r.body}`);
  assert.equal(body.error.code, code);
  if (message !== undefined) assert.equal(body.error.message, message);
}

test('duplicate headers on a real socket: Host 403, Authorization and Content-Type 400, Accept joined', async () => {
  const plain = await start();
  const host = `Host: 127.0.0.1:${plain.port}`;
  assertError(await once(plain.port, msg(plain.port, [host, CT])), 403, -32000, 'host not allowed');
  assertError(await once(plain.port, msg(plain.port, [CT, CT])), 400, -32000, 'duplicate header');
  const accept = await once(plain.port, msg(plain.port, [CT, 'Accept: application/json', 'Accept: text/event-stream']));
  assert.equal(accept.status, 200);

  const authed = await start(undefined, WITH_AUTH);
  assertError(await once(authed.port, msg(authed.port, [CT, GOOD_AUTH, GOOD_AUTH])), 400, -32000, 'duplicate header');
  assert.equal((await once(authed.port, msg(authed.port, [CT, GOOD_AUTH]))).status, 200);
});

test('401 and 403 replies carry Connection: close and the socket closes', async () => {
  const plain = await start();
  const c403 = open(plain.port);
  const r403 = await c403.send(msg(plain.port, [CT, 'Origin: http://evil.example']));
  assertError(r403, 403, -32000, 'origin not allowed');
  assert.equal(r403.headers.connection, 'close');
  await withTimeout(c403.closed, 2500, '403 socket close');

  const authed = await start(undefined, WITH_AUTH);
  const c401 = open(authed.port);
  const r401 = await c401.send(msg(authed.port, [CT, BAD_AUTH]));
  assertError(r401, 401, -32000, 'unauthorized');
  assert.equal(r401.headers.connection, 'close');
  await withTimeout(c401.closed, 2500, '401 socket close');
});

test('a wrong-token POST with an unsent body is closed within 2.5 s at the default request timeout', async () => {
  const { port } = await start(undefined, WITH_AUTH);
  const c = open(port);
  const t0 = Date.now();
  c.sock.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${CT}\r\n${BAD_AUTH}\r\nContent-Length: 100000\r\n\r\n{"j`);
  assert.equal((await c.next()).status, 401);
  const t1 = await withTimeout(c.closed, 2500, 'unread-body 401 socket close');
  assert.ok(t1 - t0 < 2500, `closed after ${t1 - t0} ms`);
});

test('wrong tokens block the address; the block ends after authBlockMs', async () => {
  const { port } = await start({ rateLimit: { authFailMax: 3, authBlockMs: 1000 } }, WITH_AUTH);
  for (let i = 0; i < 3; i++) assertError(await once(port, msg(port, [CT, BAD_AUTH])), 401, -32000);
  const c = open(port);
  const blocked = await c.send(msg(port, [CT, GOOD_AUTH]));
  assertError(blocked, 429, -32000, 'too many failed authentication attempts');
  assert.equal(blocked.headers['retry-after'], '1');
  assert.equal(blocked.headers.connection, 'close');
  await withTimeout(c.closed, 2500, 'blocked socket close');
  await delay(1100);
  assert.equal((await once(port, msg(port, [CT, GOOD_AUTH]))).status, 200);
});

test('requests without an Authorization header never count as failures', async () => {
  const { port } = await start({ rateLimit: { authFailMax: 3, authBlockMs: 60_000 } }, WITH_AUTH);
  for (let i = 0; i < 10; i++) assertError(await once(port, msg(port, [CT])), 401, -32000, 'unauthorized');
  assert.equal((await once(port, msg(port, [CT, GOOD_AUTH]))).status, 200);
});

test('404 and 415 replies do not reduce the handled-request allowance', async () => {
  const h = counting();
  // window far longer than the test, so it cannot roll under load
  const { port } = await start({ handle: h.handle, rateLimit: { maxRequests: 5, windowMs: 60_000 } });
  const c = open(port);
  for (let i = 0; i < 10; i++) assert.equal((await c.send(msg(port, [CT], PING, '/other'))).status, 404);
  for (let i = 0; i < 10; i++) assert.equal((await c.send(msg(port, ['Content-Type: text/plain']))).status, 415);
  for (let i = 0; i < 5; i++) assert.equal((await c.send(msg(port, [CT]))).status, 200, `ping ${i + 1}`);
  assertError(await c.send(msg(port, [CT])), 429, -32000, 'too many requests');
  assert.equal(h.calls, 5);
  c.sock.destroy();
});

test('handled requests are rate limited per window on a keep-alive socket', async () => {
  const h = counting();
  const { port } = await start({ handle: h.handle, rateLimit: { maxRequests: 5, windowMs: 1000 } });
  const c = open(port);
  for (let i = 0; i < 5; i++) assert.equal((await c.send(msg(port, [CT]))).status, 200, `ping ${i + 1}`);
  const limited = await c.send(msg(port, [CT]));
  assertError(limited, 429, -32000, 'too many requests');
  assert.equal(limited.headers['retry-after'], '1');
  assert.equal(limited.headers.connection, 'keep-alive');
  assert.equal(h.calls, 5);
  await delay(1100);
  assert.equal((await c.send(msg(port, [CT]))).status, 200, 'same socket after the window');
  assert.equal(h.calls, 6);
  c.sock.destroy();
});

/** Opens `n` client sockets one after another; returns them with the server side of each, in order. */
async function fill(server: Server, port: number, n: number) {
  const conns: ReturnType<typeof open>[] = [];
  const serverSocks: Socket[] = [];
  for (let i = 0; i < n; i++) {
    const accepted = new Promise<Socket>((r) => server.once('connection', r));
    conns.push(open(port));
    serverSocks.push(await accepted);
  }
  return { conns, serverSocks };
}

const serverClosed = (s: Socket) => new Promise<void>((r) => (s.destroyed ? r() : s.once('close', () => r())));

/** A new socket that sends a ping is dropped with zero bytes received. */
async function assertDropped(port: number) {
  const c = open(port);
  c.sock.write(msg(port, [CT]));
  await withTimeout(c.closed, 1000, 'dropped socket close');
  assert.equal(c.received(), 0);
}

test('sockets per address are capped; a freed slot can be used again', async () => {
  const { server, port } = await start({ maxConnectionsPerAddress: 3 });
  const { conns, serverSocks } = await fill(server, port, 3);
  await assertDropped(port);

  assert.equal((await conns[1]!.send(msg(port, [CT]))).status, 200, 'the first three still work');
  conns[0]!.sock.destroy();
  await withTimeout(serverClosed(serverSocks[0]!), 2500, 'server side of the freed socket');
  assert.equal((await once(port, msg(port, [CT]))).status, 200);
  for (const c of conns) c.sock.destroy();
});

test('closing a socket frees exactly one slot', async () => {
  const { server, port } = await start({ maxConnectionsPerAddress: 3 });
  const { conns, serverSocks } = await fill(server, port, 3);
  conns[0]!.sock.destroy();
  await withTimeout(serverClosed(serverSocks[0]!), 2500, 'server side of the closed socket');
  const held = open(port);
  assert.equal((await held.send(msg(port, [CT]))).status, 200, 'the freed slot is usable');
  await assertDropped(port);
  held.sock.destroy();
  for (const c of conns) c.sock.destroy();
});

test('slots are freed when sockets are reset by the client or cut by the idle timeout', async () => {
  const { server, port } = await start({ maxConnectionsPerAddress: 3, idleTimeoutMs: 300 });
  const reset = await fill(server, port, 3);
  for (const c of reset.conns) c.sock.resetAndDestroy();
  await withTimeout(Promise.all(reset.serverSocks.map(serverClosed)), 2500, 'server side of reset sockets');
  assert.equal((await once(port, msg(port, [CT]))).status, 200, 'after client resets');

  const idle = await fill(server, port, 3);
  await withTimeout(Promise.all(idle.serverSocks.map(serverClosed)), 4000, 'idle timeout');
  assert.equal((await once(port, msg(port, [CT]))).status, 200, 'after idle timeouts');
});

/** A chunked body of MAX_BODY_BYTES + 1, sent in full. */
function chunkedOverflow(port: number): string {
  const n = MAX_BODY_BYTES + 1;
  return `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${CT}\r\nTransfer-Encoding: chunked\r\n\r\n${n.toString(16)}\r\n${' '.repeat(n)}\r\n0\r\n\r\n`;
}

test('only requests whose body was fully received spend the allowance', async () => {
  const { server, port } = await start({ rateLimit: { maxRequests: 1 } });
  const big = open(port); // the whole body including its last chunk is sent, so 'end' can fire after the 413
  assertError(await big.send(chunkedOverflow(port)), 413, -32000, 'payload too large');
  await withTimeout(big.closed, 2500, '413 socket close');

  const c = open(port);
  const seen = new Promise((r) => server.once('request', r));
  c.sock.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${CT}\r\nContent-Length: 100\r\n\r\n{"j`);
  await withTimeout(seen, 2500, 'partial request reaches the server');
  c.sock.destroy();
  await delay(100);

  assert.equal((await once(port, msg(port, [CT]))).status, 200);
});

test('during an auth block the block is checked before the policy', async () => {
  const { port } = await start({ rateLimit: { authFailMax: 2, authBlockMs: 60_000 } }, WITH_AUTH);
  for (let i = 0; i < 2; i++) assert.equal((await once(port, msg(port, [CT, BAD_AUTH]))).status, 401);
  for (const lines of [[CT, BAD_AUTH], [CT, GOOD_AUTH, 'Origin: http://evil.example']]) {
    const c = open(port);
    const r = await c.send(msg(port, lines));
    assertError(r, 429, -32000, 'too many failed authentication attempts');
    assert.equal(r.headers.connection, 'close');
    await withTimeout(c.closed, 2500, 'blocked socket close');
  }
});

test('only a 401 counts as an auth failure, not other rejections that carry Authorization', async () => {
  const { port } = await start({ rateLimit: { authFailMax: 2, authBlockMs: 60_000 } }, WITH_AUTH);
  assertError(await once(port, msg(port, [CT, BAD_AUTH, 'Origin: http://evil.example'])), 403, -32000, 'origin not allowed');
  assertError(await once(port, msg(port, [CT, CT, GOOD_AUTH])), 400, -32000, 'duplicate header');
  assert.equal((await once(port, msg(port, [CT, GOOD_AUTH]))).status, 200);
});

test('a request that may have been cut at maxHeadersCount gets 431 and is never handled', async () => {
  const { port } = await start();
  const junk = (n: number) => Array.from({ length: n }, (_, i) => `X-Junk-${i}: 1`);
  const c = open(port);
  const r = await c.send(msg(port, [CT, ...junk(62), `Host: 127.0.0.1:${port}`]));
  assertError(r, 431, -32000, 'too many headers');
  assert.equal(r.headers.connection, 'close');
  await withTimeout(c.closed, 2500, '431 socket close');
  // Host, Content-Type, 57 junk, Content-Length: 60 header lines
  assert.equal((await once(port, msg(port, [CT, ...junk(57)]))).status, 200);
});

test('no error body built by the server has an id key', async () => {
  const { port } = await start({
    handle: (rd, m) => { if ((m as { method?: unknown }).method === 'boom') throw new Error('boom'); return handleMessage(rd, m); },
    rateLimit: { maxRequests: 3 },
  });
  assertError(await once(port, msg(port, [CT, 'Origin: http://evil.example'])), 403, -32000);
  assertError(await once(port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${CT}\r\nContent-Length: 2000000\r\n\r\n`), 413, -32000);
  assertError(await once(port, chunkedOverflow(port)), 413, -32000, 'payload too large'); // streaming overflow path
  assertError(await once(port, msg(port, [CT], '{nope')), 400, -32700, 'Parse error');
  assertError(await once(port, msg(port, [CT], JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'boom' }))), 500, -32603, 'Internal error');
  assert.equal((await once(port, msg(port, [CT]))).status, 200);
  assertError(await once(port, msg(port, [CT])), 429, -32000, 'too many requests');
});

test('MCP-Protocol-Version 2026-07-28 is a legacy-era 400 with code -32000', async () => {
  const { port } = await start();
  assertError(await once(port, msg(port, [CT, 'MCP-Protocol-Version: 2026-07-28'])), 400, -32000, 'unsupported protocol version');
});
