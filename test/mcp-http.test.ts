import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { connect } from 'node:net';
import type { Socket, AddressInfo } from 'node:net';
import { captureToGraphs } from '../src/pipeline.ts';
import { openStore } from '../src/store/sqlite.ts';
import { handleMessage } from '../src/mcp/server.ts';
import { httpConfig, MAX_BODY_BYTES } from '../src/mcp/http-policy.ts';
import type { HttpConfig } from '../src/mcp/http-policy.ts';
import { createMcpHttpServer } from '../src/mcp/http.ts';
import type { HttpServerOptions } from '../src/mcp/http.ts';

const LAMP = 'product:gtin:04006381333931';
const ROOT = new URL('..', import.meta.url);
const TOKEN = 'test-token-0123456789abcdef-0123456789'; // >= 32 characters
const MB = 1024 * 1024;

function makeDb(): string {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'pg-mcp-http-')), 'p.db');
  const store = openStore(dbPath);
  const body = readFileSync(new URL('fixtures/lamp-2026-11-01.html', ROOT), 'utf8');
  for (const g of captureToGraphs({
    url: 'https://shop.example.com/p/aurora-table-lamp',
    capturedAt: '2026-11-01T10:00:00.000Z',
    contentType: 'text/html',
    body,
  })) store.merge(g);
  store.close();
  return dbPath;
}

const dbPath = makeDb();
const fileHash = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
const hashBefore = fileHash();
const store = openStore(dbPath, { readOnly: true });
const CFG = httpConfig({ port: '0' }, {});
const servers: Server[] = [];

after(() => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  store.close();
});

async function start(opts?: HttpServerOptions, cfg: HttpConfig = CFG): Promise<{ server: Server; port: number }> {
  const server = createMcpHttpServer(store, cfg, opts);
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return { server, port: (server.address() as AddressInfo).port };
}

interface Res { status: number; headers: IncomingHttpHeaders; text: string }

function send(port: number, body: string, headers: Record<string, string | undefined> = {}, method = 'POST', path = '/mcp'): Promise<Res> {
  const all = Object.fromEntries(Object.entries({ 'content-type': 'application/json', ...headers }).filter(([, v]) => v !== undefined));
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: all as Record<string, string> }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const rpc = (port: number, msg: unknown, headers?: Record<string, string | undefined>) => send(port, JSON.stringify(msg), headers);

/** Raw socket: writes `data`, resolves with everything read once the server closes it. */
function raw(port: number, data: string | Buffer): Promise<string> {
  return new Promise((resolve) => {
    const sock = connect(port, '127.0.0.1');
    let text = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => { text += c; });
    sock.on('error', () => {});
    sock.on('close', () => resolve(text));
    sock.write(data);
  });
}

const head = (port: number, extra: string) => `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n${extra}\r\n`;
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const closed = (s: Socket) => new Promise<void>((r) => (s.destroyed ? r() : s.once('close', () => r())));

function assertTransportRejection(r: Res, status: number) {
  assert.equal(r.status, status);
  const body = JSON.parse(r.text);
  assert.equal(body.jsonrpc, '2.0');
  assert.equal('id' in body, false, 'transport errors have no id key');
  assert.equal(body.error.code, -32000);
  assert.equal(typeof body.error.message, 'string');
  assert.equal(r.headers['content-type'], 'application/json');
}

function assertStdHeaders(r: Res) {
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['mcp-session-id'], undefined);
  assert.deepEqual(Object.keys(r.headers).filter((k) => k.startsWith('access-control-')), []);
}

test('initialize, ping, tools/list and tools/call match handleMessage', async () => {
  const { port } = await start();
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 'p', method: 'ping' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_product', arguments: { productId: LAMP } } },
  ];
  for (const m of msgs) {
    const r = await rpc(port, m, { 'mcp-session-id': 'ignored', 'mcp-protocol-version': '2025-06-18' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/json');
    assert.equal(r.headers['content-length'], String(Buffer.byteLength(r.text)));
    assertStdHeaders(r);
    assert.deepEqual(JSON.parse(r.text), JSON.parse(JSON.stringify(handleMessage(store, m))));
  }
});

test('notifications and client responses give 202 with an empty body', async () => {
  let calls = 0;
  const { port } = await start({ handle: (rd, m) => { calls++; return handleMessage(rd, m); } });
  const n = await rpc(port, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(n.status, 202);
  assert.equal(n.text, '');
  assert.equal(n.headers['content-type'], undefined);
  assert.equal(n.headers['content-length'], '0');
  assertStdHeaders(n);
  assert.equal(calls, 1);
  for (const m of [{ jsonrpc: '2.0', id: 9, result: {} }, { jsonrpc: '2.0', id: 9, error: { code: 1, message: 'x' } }]) {
    const r = await rpc(port, m);
    assert.equal(r.status, 202);
    assert.equal(r.text, '');
  }
  assert.equal(calls, 1, 'client responses never reach the handler');
});

test('batch, bad JSON, empty body and unknown method', async () => {
  const { port } = await start();
  const batch = await send(port, JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]));
  assert.equal(batch.status, 400);
  assert.equal(JSON.parse(batch.text).error.code, -32600);
  for (const body of ['{nope', '']) {
    const r = await send(port, body);
    assert.equal(r.status, 400);
    assert.deepEqual(JSON.parse(r.text), { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
  }
  const unknown = await rpc(port, { jsonrpc: '2.0', id: 5, method: 'nope/nope' });
  assert.equal(unknown.status, 200);
  assert.equal(JSON.parse(unknown.text).error.code, -32601);
});

test('policy rejections through a real socket', async () => {
  const { port } = await start();
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

  const r403 = await send(port, ping, { origin: 'http://evil.example' });
  assertTransportRejection(r403, 403);
  assertStdHeaders(r403);
  assert.equal((await send(port, ping, { origin: 'http://localhost:5173' })).status, 200);
  assertTransportRejection(await send(port, ping, {}, 'POST', '/other'), 404);
  const r405 = await send(port, '', {}, 'GET');
  assertTransportRejection(r405, 405);
  assert.equal(r405.headers.allow, 'POST');
  const options = await send(port, '', { origin: 'http://localhost:3000' }, 'OPTIONS');
  assert.equal(options.status, 405);
  assertStdHeaders(options);
  assertTransportRejection(await send(port, ping, { 'content-type': 'text/plain' }), 415);
  assertTransportRejection(await send(port, ping, { accept: 'text/event-stream' }), 406);
  assertTransportRejection(await send(port, ping, { 'mcp-protocol-version': '1999-01-01' }), 400);

  const badHost = await raw(port, `POST /mcp HTTP/1.1\r\nHost: evil.example:${port}\r\nContent-Type: application/json\r\nContent-Length: ${ping.length}\r\nConnection: close\r\n\r\n${ping}`);
  assert.match(badHost, /^HTTP\/1\.1 403 /);
  assert.match(badHost, /"message":"host not allowed"/);

  const r413 = await raw(port, head(port, 'Content-Length: 2000000\r\n'));
  assert.match(r413, /^HTTP\/1\.1 413 /);
  assert.match(r413, /connection: close/i);
  assert.match(r413, /"code":-32000/);

  const withToken = await start(undefined, httpConfig({ port: '0' }, { PRODUCT_GRAPH_HTTP_TOKEN: TOKEN }));
  const r401 = await send(withToken.port, ping);
  assertTransportRejection(r401, 401);
  assert.equal(r401.headers['www-authenticate'], 'Bearer realm="product-graph"');
  assert.ok(!r401.text.includes(TOKEN));
  assert.equal((await send(withToken.port, ping, { authorization: `Bearer ${TOKEN}` })).status, 200);
});

test('a chunked body of MAX_BODY_BYTES + 1 gives 413 and the socket closes', async () => {
  const { port } = await start();
  const n = 1_000_001;
  const body = Buffer.concat([
    Buffer.from(head(port, 'Transfer-Encoding: chunked\r\n') + `${n.toString(16)}\r\n`),
    Buffer.alloc(n, 0x20),
    Buffer.from('\r\n0\r\n\r\n'),
  ]);
  const text = await raw(port, body); // resolves on close
  assert.match(text, /^HTTP\/1\.1 413 /);
  assert.match(text, /connection: close/i);
});

test('a body of exactly MAX_BODY_BYTES is accepted, chunked or with Content-Length', async () => {
  const { port } = await start();
  const shell = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: '' } });
  const body = shell.replace('"pad":""', `"pad":"${'x'.repeat(MAX_BODY_BYTES - shell.length)}"`);
  assert.equal(Buffer.byteLength(body), MAX_BODY_BYTES);
  const chunked = await send(port, body); // node's client sends chunked without a Content-Length
  assert.equal(chunked.status, 200);
  assert.deepEqual(JSON.parse(chunked.text), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal((await send(port, body, { 'content-length': String(MAX_BODY_BYTES) })).status, 200);
});

test('a request pipelined behind a 413 on the same socket never reaches the handler', async () => {
  let calls = 0;
  const { port } = await start({ handle: (rd, m) => { calls++; return handleMessage(rd, m); } });
  const n = MAX_BODY_BYTES + 1;
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const text = await raw(port, Buffer.concat([
    Buffer.from(head(port, 'Transfer-Encoding: chunked\r\n') + `${n.toString(16)}\r\n`),
    Buffer.alloc(n, 0x20),
    Buffer.from('\r\n0\r\n\r\n' + head(port, `Content-Length: ${ping.length}\r\n`) + ping),
  ]));
  assert.match(text, /^HTTP\/1\.1 413 /);
  assert.equal(text.match(/HTTP\/1\.1 /g)?.length, 1, 'exactly one response on the socket');
  assert.equal(calls, 0);
});

/** Uploads `total` body bytes while reading, like a client that ignores the early 413; resolves once the socket closes. */
async function streamBody(port: number, total: number, chunked: boolean): Promise<string> {
  const sock = connect({ port, host: '127.0.0.1', allowHalfOpen: true }); // keeps writing after the server's FIN
  let text = '';
  sock.setEncoding('utf8');
  sock.on('data', (c) => { text += c; });
  sock.on('error', () => {});
  const done = closed(sock);
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  const frame = chunked ? Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]) : chunk;
  sock.write(head(port, chunked ? 'Transfer-Encoding: chunked\r\n' : `Content-Length: ${total}\r\n`));
  for (let sent = 0; sent < total && sock.writable; sent += chunk.length) {
    if (!sock.write(frame)) await new Promise<void>((r) => { sock.once('drain', r); sock.once('close', r); });
  }
  if (sock.writable) sock.end(chunked ? '0\r\n\r\n' : '');
  await done;
  return text;
}

test('a client still uploading an oversized body receives the 413 before the socket closes', async () => {
  const { port } = await start({ idleTimeoutMs: 1500, requestTimeoutMs: 1500 });
  for (const chunked of [true, false]) {
    const text = await streamBody(port, 8 * MB, chunked);
    assert.match(text, /^HTTP\/1\.1 413 /, chunked ? 'chunked' : 'content-length');
    assert.match(text, /"code":-32000/);
  }
});

test('a lingering 413 socket is destroyed even if the client never stops sending', async () => {
  const { server, port } = await start();
  const serverSockClosed = new Promise<number>((r) => server.once('connection', (s) => s.once('close', () => r(Date.now()))));
  const sock = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  sock.on('error', () => {});
  sock.resume();
  sock.write(head(port, 'Transfer-Encoding: chunked\r\n'));
  const t0 = Date.now();
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  const frame = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]);
  const pump = setInterval(() => { if (sock.writable) sock.write(frame); }, 5); // ~13 MB/s, never ends
  const t1 = await serverSockClosed;
  clearInterval(pump);
  sock.destroy();
  // default idle and request timeouts are 30 s and 15 s, so only the linger timer can close it this soon
  assert.ok(t1 - t0 < 5000, `server socket closed after ${t1 - t0} ms`);
});

test('a 50 MB chunked stream does not raise RSS by more than 20 MB', async () => {
  const { port } = await start();
  const rss0 = process.memoryUsage().rss;
  const sock = connect(port, '127.0.0.1');
  sock.on('error', () => {});
  sock.resume(); // read and drop the 413
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  const frame = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]);
  sock.write(head(port, 'Transfer-Encoding: chunked\r\n'));
  let sent = 0;
  while (sent < 50 * MB && !sock.destroyed) {
    if (!sock.write(frame)) await new Promise<void>((r) => { sock.once('drain', r); sock.once('close', r); });
    sent += chunk.length;
  }
  await closed(sock);
  const growth = (process.memoryUsage().rss - rss0) / MB;
  console.log(`# 50 MB stream: sent ${(sent / MB).toFixed(1)} MB, RSS growth ${growth.toFixed(1)} MB`);
  assert.ok(sent < 50 * MB, 'server cut the stream');
  assert.ok(growth < 20, `RSS grew ${growth.toFixed(1)} MB`);
});

test('a slow body is cut by requestTimeoutMs', async () => {
  let calls = 0;
  const { port } = await start({ requestTimeoutMs: 300, handle: () => { calls++; return null; } });
  const t0 = Date.now();
  await raw(port, head(port, 'Content-Length: 10\r\n') + '{');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 250 && elapsed < 5000, `closed after ${elapsed} ms`);
  assert.equal(calls, 0);
});

test('an idle keep-alive socket is destroyed after idleTimeoutMs', async () => {
  const { port } = await start({ idleTimeoutMs: 300 });
  const sock = connect(port, '127.0.0.1');
  sock.on('error', () => {});
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const answered = new Promise<number>((r) => sock.once('data', () => r(Date.now())));
  sock.write(head(port, `Content-Length: ${body.length}\r\n`) + body);
  const t0 = await answered;
  await closed(sock);
  const idle = Date.now() - t0;
  // node adds keepAliveTimeoutBuffer (1 s by default) to the keep-alive timeout
  assert.ok(idle >= 250 && idle < 4000, `idle socket closed after ${idle} ms`);

  const fresh = connect(port, '127.0.0.1'); // connected, never sends anything
  fresh.on('error', () => {});
  const t1 = Date.now();
  await closed(fresh);
  assert.ok(Date.now() - t1 < 4000);
});

test('2000 pipelined requests from a client that never reads stay bounded', async () => {
  const { server, port } = await start({ idleTimeoutMs: 300, rateLimit: { maxRequests: 10_000 } }); // measure handled requests, not 429s
  const serverSockClosed = new Promise<void>((r) => server.once('connection', (s) => s.once('close', () => r())));
  const rss0 = process.memoryUsage().rss;
  const sock = connect(port, '127.0.0.1');
  sock.on('error', () => {});
  sock.pause(); // never read
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const one = head(port, `Content-Length: ${body.length}\r\n`) + body;
  sock.write(one.repeat(2000));
  await serverSockClosed;
  const growth = (process.memoryUsage().rss - rss0) / MB;
  console.log(`# pipelined stalled reader: RSS growth ${growth.toFixed(1)} MB`);
  assert.ok(growth < 50, `RSS grew ${growth.toFixed(1)} MB`);
  sock.destroy();
});

test('a client that closes right after sending does not break the server', async () => {
  const { port } = await start({ maxConnectionsPerAddress: 64 }); // 20 sockets from one address
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (let i = 0; i < 20; i++) {
    const sock = connect(port, '127.0.0.1');
    sock.on('error', () => {});
    sock.write(head(port, `Content-Length: ${body.length}\r\n`) + body, () => sock.destroy());
  }
  await delay(100);
  assert.equal((await rpc(port, { jsonrpc: '2.0', id: 2, method: 'ping' })).status, 200);
});

test('an aborted body never reaches handle', async () => {
  let calls = 0;
  const { port } = await start({ handle: (rd, m) => { calls++; return handleMessage(rd, m); } });
  const sock = connect(port, '127.0.0.1');
  sock.on('error', () => {});
  sock.write(head(port, 'Content-Length: 100\r\n') + '{"jsonrpc":"2.0"', () => sock.destroy());
  await closed(sock);
  await delay(100);
  assert.equal(calls, 0);
  assert.equal((await rpc(port, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  assert.equal(calls, 1);
});

test('a throwing handle gives 500', async () => {
  const { port } = await start({ handle: () => { throw new Error('boom'); } });
  const r = await rpc(port, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(r.status, 500);
  assert.deepEqual(JSON.parse(r.text), { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' } });
  assertStdHeaders(r);
});

test('a malformed request line gets a bare 400', async () => {
  const { port } = await start();
  assert.match(await raw(port, 'NOT HTTP\r\n\r\n'), /^HTTP\/1\.1 400 /);
});

test('a read-only store file is byte-identical after the session', () => {
  assert.equal(fileHash(), hashBefore);
});
