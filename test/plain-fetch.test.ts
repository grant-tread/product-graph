import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fetchPlain } from '../src/capture/plain.ts';
import { CaptureError } from '../src/capture/firecrawl.ts';
import { MAX_PAGE_BYTES } from '../src/audit/run.ts';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
interface Srv { port: number; conns: number; requests: http.IncomingMessage[]; closed: number; sockets: Set<Socket> }
const servers: http.Server[] = [];
const openSockets = new Set<Socket>();
after(() => { for (const s of openSockets) s.destroy(); for (const s of servers) s.close(); });

async function serve(handler: Handler): Promise<Srv> {
  const st: Srv = { port: 0, conns: 0, requests: [], closed: 0, sockets: new Set() };
  const server = http.createServer((req, res) => { st.requests.push(req); handler(req, res); });
  server.on('connection', (s) => {
    st.conns++; st.sockets.add(s); openSockets.add(s);
    s.on('close', () => { st.closed++; openSockets.delete(s); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  st.port = (server.address() as AddressInfo).port;
  return st;
}
const loopbackOnly = { allow: (a: string) => a === '127.0.0.1' };
const html = (body: string): Handler => (_q, res) => { res.setHeader('Content-Type', 'text/html'); res.end(body); };
const fixedNow = () => new Date('2026-12-09T10:00:00.000Z');
const rejects = (p: Promise<unknown>, message: string) =>
  assert.rejects(p, (e) => e instanceof CaptureError && e.message === message);
const until = async (cond: () => boolean) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20)); };

test('returns a validated CaptureInput and sends exactly the four S2 headers plus Host', async () => {
  const s = await serve(html('<p>hi</p>'));
  const out = await fetchPlain(`http://shop.test:${s.port}/a?b=1`, {}, {
    ...loopbackOnly, now: fixedNow, resolve: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.deepEqual(out, { url: `http://shop.test:${s.port}/a?b=1`, capturedAt: '2026-12-09T10:00:00.000Z', contentType: 'text/html', body: '<p>hi</p>' });
  assert.deepEqual(s.requests[0]!.headers, {
    host: `shop.test:${s.port}`, 'user-agent': 'product-graph-audit/1',
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'accept-encoding': 'gzip, deflate, br', connection: 'close',
  });
  assert.equal(s.requests[0]!.url, '/a?b=1');
});

test('default rule refuses loopback spellings without connecting', async () => {
  const s = await serve(html('x'));
  for (const host of ['127.0.0.1', '0x7f.1', '2130706433', '[::ffff:7f00:1]']) {
    await rejects(fetchPlain(`http://${host}:${s.port}/`), 'address not allowed');
  }
  assert.equal(s.conns, 0);
});

test('default allow with an injected resolver refuses bad answers without connecting', async () => {
  const s = await serve(html('x'));
  const answers: [string, { address: string; family: number }[]][] = [
    ['loopback', [{ address: '127.0.0.1', family: 4 }]],
    ['mixed', [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]],
    ['junk', [{ address: 'nope', family: 4 }]],
  ];
  for (const [, list] of answers) {
    await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { resolve: async () => list }), 'address not allowed');
  }
  await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { resolve: async () => [] }), 'dns lookup failed');
  await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { resolve: async () => { throw new Error('SECRET'); } }), 'dns lookup failed');
  assert.equal(s.conns, 0);
});

test('resolves once per hop and pins the first IPv4 answer', async () => {
  const s = await serve((req, res) => {
    if (req.url === '/') { res.statusCode = 302; res.setHeader('Location', '/next'); res.end(); } else html('ok')(req, res);
  });
  const calls: string[] = [];
  const out = await fetchPlain(`http://shop.test:${s.port}/`, {}, {
    ...loopbackOnly,
    resolve: async (h) => { calls.push(h); return [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]; },
  }).catch((e) => e);
  // ::1 fails the loopback-only rule: the whole host is refused, nothing connects.
  assert.equal((out as Error).message, 'address not allowed');
  assert.equal(s.conns, 0);
  const ok = await fetchPlain(`http://shop.test:${s.port}/`, {}, {
    allow: (a) => a === '127.0.0.1' || a === '::1',
    resolve: async (h) => { calls.push(h); return [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]; },
  });
  assert.equal(ok.body, 'ok');
  assert.equal(calls.length, 3); // one failed call, then two hops
});

test('redirects: relative Location followed, no Cookie or Referer carried, 302 body not read', async () => {
  const s = await serve((req, res) => {
    if (req.url === '/') { res.statusCode = 302; res.setHeader('Set-Cookie', 'a=1'); res.setHeader('Location', '/b'); res.end('Z'.repeat(100000)); }
    else html('landed')(req, res);
  });
  const out = await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly);
  assert.equal(out.body, 'landed');
  assert.equal(out.url, `http://127.0.0.1:${s.port}/`);
  assert.equal(s.requests.length, 2);
  for (const r of s.requests) {
    assert.equal(r.headers.cookie, undefined);
    assert.equal(r.headers.referer, undefined);
    assert.equal(r.headers.authorization, undefined);
  }
});

test('5 redirects pass, 6 give too many redirects after exactly 6 requests', async () => {
  for (const [hops, expected] of [[5, 6], [6, 6]] as const) {
    const s = await serve((req, res) => {
      const n = Number(req.url!.slice(1) || 0);
      if (n < hops) { res.statusCode = 301; res.setHeader('Location', `/${n + 1}`); res.end(); } else html('end')(req, res);
    });
    const p = fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly);
    if (hops === 5) assert.equal((await p).body, 'end'); else await rejects(p, 'too many redirects');
    assert.equal(s.requests.length, expected);
  }
});

test('redirect loop between two paths ends with too many redirects', async () => {
  const s = await serve((req, res) => { res.statusCode = 307; res.setHeader('Location', req.url === '/a' ? '/b' : '/a'); res.end(); });
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/a`, {}, loopbackOnly), 'too many redirects');
  assert.equal(s.requests.length, 6);
});

test('a redirect to a refused target stops on the second hop', async () => {
  const cases: [string, string][] = [
    ['http://169.254.169.254/', 'address not allowed'], ['//10.0.0.1/', 'address not allowed'],
    ['file:///etc/passwd', 'url must be an absolute http(s) URL'], ['http://u:p@example.test/', 'url has credentials'],
    ['http://[::ffff:7f00:1]/', 'address not allowed'], ['http://evil.test/', 'address not allowed'],
  ];
  for (const [location, message] of cases) {
    const s = await serve((_q, res) => { res.statusCode = 302; res.setHeader('Location', location); res.end(); });
    const resolve = async (h: string) => [{ address: h === 'evil.test' ? '10.0.0.1' : '127.0.0.1', family: 4 }];
    await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { ...loopbackOnly, resolve }), message);
    assert.equal(s.requests.length, 1);
  }
});

test('missing, unusable or overlong Location is a bad redirect without leaking it', async () => {
  const s = await serve((req, res) => {
    res.statusCode = 302;
    if (req.url === '/http') res.setHeader('Location', 'http://[SECRET');
    if (req.url === '/long') res.setHeader('Location', '/' + 'SECRET'.repeat(4000));
    res.end();
  });
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/none`, {}, loopbackOnly), 'bad redirect');
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/http`, {}, loopbackOnly), 'bad redirect');
  const long = await fetchPlain(`http://127.0.0.1:${s.port}/long`, {}, loopbackOnly).catch((e: Error) => e);
  assert.ok(long instanceof CaptureError);
  assert.equal(long.message, 'bad redirect');
});

test('status codes other than 200 give the exact message', async () => {
  for (const code of [204, 206, 304, 403, 429, 500, 503]) {
    const s = await serve((_q, res) => { res.statusCode = code; res.setHeader('Content-Type', 'text/html'); res.end(); });
    await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly), `target page returned status ${code}`);
  }
});

test('content type: case and parameters pass; json, text/htmlx and a missing header fail', async () => {
  for (const ct of ['TEXT/HTML; charset=utf-8', 'application/xhtml+xml', ' text/html ']) {
    const s = await serve((_q, res) => { res.setHeader('Content-Type', ct); res.end('ok'); });
    assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'ok');
  }
  for (const ct of ['application/json', 'text/htmlx', undefined]) {
    const s = await serve((_q, res) => { if (ct) res.setHeader('Content-Type', ct); else res.removeHeader('Content-Type'); res.end('ok'); });
    await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly), 'not an HTML page');
  }
});

test('an https URL aimed at the plain HTTP server fails with EPROTO after one connection', async () => {
  const s = await serve(html('x'));
  await rejects(fetchPlain(`https://127.0.0.1:${s.port}/`, {}, loopbackOnly), 'fetch failed: EPROTO');
  assert.equal(s.conns, 1);
  assert.equal(s.requests.length, 0);
});

test('a refused connection gives the error code', async () => {
  const s = await serve(html('x'));
  await new Promise((r) => servers.at(-1)!.close(r));
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly), 'fetch failed: ECONNREFUSED');
});

test('the server resetting mid-body is a fetch error and sockets are not reused', async () => {
  const s = await serve((_q, res) => { res.setHeader('Content-Type', 'text/html'); res.setHeader('Content-Length', '100'); res.write('abc'); setTimeout(() => res.socket!.destroy(), 20); });
  const err = await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly).catch((e: Error) => e);
  assert.ok(err instanceof CaptureError);
  assert.match(err.message, /^fetch failed/);
  const ok = await serve(html('one'));
  await fetchPlain(`http://127.0.0.1:${ok.port}/`, {}, loopbackOnly);
  await fetchPlain(`http://127.0.0.1:${ok.port}/`, {}, loopbackOnly);
  assert.equal(ok.conns, 2);
});

test('size cap: exactly the cap passes plain and gzipped; one byte more fails', async () => {
  const send = (body: Buffer, gz: boolean): Handler => (_q, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (gz) res.setHeader('Content-Encoding', 'gzip');
    res.end(gz ? gzipSync(body) : body);
  };
  for (const gz of [false, true]) {
    const exact = await serve(send(Buffer.alloc(MAX_PAGE_BYTES, 0x61), gz));
    const out = await fetchPlain(`http://127.0.0.1:${exact.port}/`, {}, loopbackOnly);
    assert.equal(out.body.length, MAX_PAGE_BYTES);
    const over = await serve(send(Buffer.alloc(MAX_PAGE_BYTES + 1, 0x61), gz));
    await rejects(fetchPlain(`http://127.0.0.1:${over.port}/`, {}, loopbackOnly), `page is larger than ${MAX_PAGE_BYTES} bytes`);
  }
});

test('size cap: a body that never ends is cut off and the socket destroyed', async () => {
  const s = await serve((_q, res) => {
    res.setHeader('Content-Type', 'text/html');
    const chunk = Buffer.alloc(1 << 20, 0x61);
    const t = setInterval(() => { if (res.destroyed) clearInterval(t); else res.write(chunk); }, 1);
    res.on('close', () => clearInterval(t));
  });
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly), `page is larger than ${MAX_PAGE_BYTES} bytes`);
  await until(() => s.closed === 1);
  assert.equal(s.closed, 1);
});

test('hostile deadline: headers that never arrive time out and the socket closes', async () => {
  const s = await serve(() => {});
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, { timeoutMs: 200 }, loopbackOnly), 'timed out');
  await until(() => s.closed === 1);
  assert.equal(s.closed, 1);
});

test('hostile deadline: a dripping body times out and the socket closes', async () => {
  const s = await serve((_q, res) => {
    res.setHeader('Content-Type', 'text/html');
    const t = setInterval(() => res.write('a'), 30);
    res.on('close', () => clearInterval(t));
  });
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, { timeoutMs: 250 }, loopbackOnly), 'timed out');
  await until(() => s.closed === 1);
  assert.equal(s.closed, 1);
});

test('hostile deadline: a resolver that never settles times out without connecting', async () => {
  const s = await serve(html('x'));
  await rejects(fetchPlain(`http://shop.test:${s.port}/`, { timeoutMs: 150 }, { ...loopbackOnly, resolve: () => new Promise(() => {}) }), 'timed out');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.conns, 0);
});

test('argument errors: relative, non-http and credential URLs', async () => {
  await rejects(fetchPlain('/relative'), 'url must be an absolute http(s) URL');
  await rejects(fetchPlain('ftp://example.test/'), 'url must be an absolute http(s) URL');
  await rejects(fetchPlain('http://u:p@example.test/'), 'url has credentials');
  await rejects(fetchPlain('http://user@example.test/'), 'url has credentials');
  await rejects(fetchPlain('http://:p@example.test/'), 'url has credentials');
});

test('every redirect status is followed', async () => {
  for (const code of [301, 302, 303, 307, 308]) {
    const s = await serve((req, res) => {
      if (req.url === '/') { res.statusCode = code; res.setHeader('Location', '/b'); res.end(); } else html('b')(req, res);
    });
    assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'b');
  }
});

test('hostile deadline: a resolver that settles after the deadline does not connect', async () => {
  const s = await serve(html('x'));
  const late = () => new Promise<{ address: string; family: number }[]>((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), 300));
  await rejects(fetchPlain(`http://shop.test:${s.port}/`, { timeoutMs: 150 }, { ...loopbackOnly, resolve: late }), 'timed out');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.conns, 0);
});

// ---- fix round 1 ----
const rawServer = async (reply: string) => {
  const st = { port: 0 };
  const server = net.createServer((sock) => { sockets.add(sock); sock.on('error', () => {}); sock.on('data', () => sock.end(reply)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server as unknown as http.Server);
  st.port = (server.address() as AddressInfo).port;
  return st;
};
const sockets = new Set<Socket>();
after(() => { for (const s of sockets) s.destroy(); });

test('a malformed reply from an allowed server gives the S2 result, never address not allowed', async () => {
  const head = 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 3\r\n\r\n';
  const long = await rawServer(`${head}abcdefgh`);
  const out = await fetchPlain(`http://127.0.0.1:${long.port}/`, {}, loopbackOnly);
  assert.equal(out.body, 'abc');
  const bad = await rawServer('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\nabc');
  const err = await fetchPlain(`http://127.0.0.1:${bad.port}/`, {}, loopbackOnly).catch((e: Error) => e);
  // Node reports either code depending on which side of the race closes first.
  assert.match((err as Error).message, /^fetch failed: (ECONNRESET|HPE_INVALID_CHUNK_SIZE)$/);
  const junk403 = await rawServer('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\nJUNKJUNK');
  await rejects(fetchPlain(`http://127.0.0.1:${junk403.port}/`, {}, loopbackOnly), 'target page returned status 403');
});

test('the socket address is checked on the response: allow true once, then false', async () => {
  const s = await serve(html('x'));
  let calls = 0;
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, { allow: () => calls++ === 0 }), 'address not allowed');
  assert.equal(calls, 2);
});

test('the global agents are never used (agent: false)', async () => {
  const s = await serve(html('x'));
  const orig = http.globalAgent;
  let used = 0;
  const spy = new http.Agent();
  const add = spy.addRequest.bind(spy);
  (spy as unknown as { addRequest: unknown }).addRequest = (...a: unknown[]) => { used++; return (add as (...x: unknown[]) => void)(...a); };
  http.globalAgent = spy;
  try { await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly); } finally { http.globalAgent = orig; }
  assert.equal(used, 0);
  const origS = https.globalAgent;
  const spyS = new https.Agent();
  const addS = spyS.addRequest.bind(spyS);
  (spyS as unknown as { addRequest: unknown }).addRequest = (...a: unknown[]) => { used++; return (addS as (...x: unknown[]) => void)(...a); };
  https.globalAgent = spyS;
  try { await fetchPlain(`https://127.0.0.1:${s.port}/`, {}, loopbackOnly).catch(() => {}); } finally { https.globalAgent = origS; }
  assert.equal(used, 0);
});

test('lookup answers the non-all form when family autoselection is off', async () => {
  const s = await serve(html('x'));
  const prev = net.getDefaultAutoSelectFamily();
  net.setDefaultAutoSelectFamily(false);
  try {
    const out = await fetchPlain(`http://shop.test:${s.port}/`, {}, { ...loopbackOnly, resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
    assert.equal(out.body, 'x');
  } finally { net.setDefaultAutoSelectFamily(prev); }
});

test('the deadline timer is cleared after a success, and the default is 30000 ms', async () => {
  const s = await serve(html('x'));
  const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timeouts();
  const delays: unknown[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => { delays.push(ms); return real(fn, ms, ...a); }) as typeof setTimeout;
  try { await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly); } finally { globalThis.setTimeout = real; }
  assert.equal(timeouts(), before);
  assert.ok(delays.includes(30000));
});

test('a 403, a JSON page and a zstd page whose bodies never end leave no open socket', async () => {
  const drip = (status: number, headers: Record<string, string>): Handler => (_q, res) => {
    res.writeHead(status, { 'Content-Type': 'text/html', ...headers });
    const t = setInterval(() => res.write('Z'), 5);
    res.on('close', () => clearInterval(t));
  };
  const cases: [Handler, string][] = [
    [drip(403, {}), 'target page returned status 403'],
    [drip(200, { 'Content-Type': 'application/json' }), 'not an HTML page'],
    [drip(200, { 'Content-Encoding': 'zstd' }), 'unsupported content-encoding'],
  ];
  for (const [handler, message] of cases) {
    const s = await serve(handler);
    await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly), message);
    await until(() => s.closed === 1);
    assert.equal(s.closed, 1, message);
  }
});

test('a 302 whose body never ends has its first socket closed when the fetch returns', async () => {
  const s = await serve((req, res) => {
    if (req.url !== '/') return html('b')(req, res);
    res.writeHead(302, { Location: '/b' });
    const t = setInterval(() => res.write('Z'), 5);
    res.on('close', () => clearInterval(t));
  });
  assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'b');
  await until(() => s.closed === 2);
  assert.equal(s.closed, 2);
});

test('error codes show only when they match the pattern exactly', async () => {
  const cases: [unknown, string][] = [
    ['ECODE_1', 'fetch failed: ECODE_1'], ['A'.repeat(40), `fetch failed: ${'A'.repeat(40)}`],
    ['A'.repeat(41), 'fetch failed'], ['abc', 'fetch failed'], ['A B', 'fetch failed'], ['xA', 'fetch failed'],
    ['Ax', 'fetch failed'], ['', 'fetch failed'], [5, 'fetch failed'], [undefined, 'fetch failed'],
  ];
  for (const [code, message] of cases) {
    const allow = () => { throw Object.assign(new Error('SECRET'), { code }); };
    await rejects(fetchPlain('http://127.0.0.1:1/', {}, { allow }), message);
  }
});

test('the first IPv4 answer is pinned whatever the order', async () => {
  const s = await serve(html('x'));
  const both = (a: string) => a === '127.0.0.1' || a === '::1';
  for (const list of [
    [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }],
    [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }],
  ]) {
    assert.equal((await fetchPlain(`http://shop.test:${s.port}/`, {}, { allow: both, resolve: async () => list })).body, 'x');
  }
});

test('resolver answers that are not IP literals or not a list are refused without connecting', async () => {
  const s = await serve(html('x'));
  await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { allow: () => true, resolve: async () => [{ address: 'nope', family: 4 }] }), 'address not allowed');
  await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { allow: () => true, resolve: async () => ({}) as never }), 'dns lookup failed');
  assert.equal(s.conns, 0);
});

test('a null entry from the resolver is refused without connecting', async () => {
  const s = await serve(html('x'));
  for (const list of [[null], [undefined]]) {
    await rejects(fetchPlain(`http://shop.test:${s.port}/`, {}, { allow: () => true, resolve: async () => list as never }), 'address not allowed');
  }
  assert.equal(s.conns, 0);
});

test('the default resolver returns every address for a name (localhost, answered locally)', async () => {
  const s = await serve(html('local'));
  const out = await fetchPlain(`http://localhost:${s.port}/`, {}, { allow: (a) => a === '127.0.0.1' || a === '::1' });
  assert.equal(out.body, 'local');
});

test('an allow that throws on the response check gives the coded fetch error', async () => {
  const s = await serve(html('x'));
  let calls = 0;
  const allow = () => { if (calls++ === 0) return true; throw Object.assign(new Error('SECRET'), { code: 'ECODE_X' }); };
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, { timeoutMs: 5000 }, { allow }), 'fetch failed: ECODE_X');
  assert.equal(calls, 2);
});

test('a thrown null or undefined from allow is a plain fetch error', async () => {
  for (const thrown of [null, undefined]) {
    const allow = () => { throw thrown; };
    await rejects(fetchPlain('http://127.0.0.1:1/', {}, { allow }), 'fetch failed');
  }
});

test('the media type is trimmed before the parameter', async () => {
  const s = await serve((_q, res) => { res.setHeader('Content-Type', 'text/html ; charset=utf-8'); res.end('ok'); });
  assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'ok');
});

test('the pinned address is the one connected to, for IPv6 and with autoselection off', async (ctx) => {
  const server = http.createServer(html('six'));
  const listening = await new Promise<boolean>((r) => { server.once('error', () => r(false)); server.listen(0, '::1', () => r(true)); });
  if (!listening) return ctx.skip('no IPv6 loopback');
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  const deps = { allow: (a: string) => a === '::1', resolve: async () => [{ address: '::1', family: 6 }] };
  assert.equal((await fetchPlain(`http://shop.test:${port}/`, {}, deps)).body, 'six');
  const prev = net.getDefaultAutoSelectFamily();
  net.setDefaultAutoSelectFamily(false);
  try { assert.equal((await fetchPlain(`http://shop.test:${port}/`, {}, deps)).body, 'six'); }
  finally { net.setDefaultAutoSelectFamily(prev); }
  assert.equal((await fetchPlain(`http://[::1]:${port}/`, {}, deps)).body, 'six');
});

// ---- T66: 64 KiB of response headers ----
const headBlock = (bytes: number) => {
  const pre = 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 1\r\nX-Pad: ';
  return pre + 'SECRET'.repeat(Math.ceil(bytes / 6)).slice(0, bytes - pre.length - 4) + '\r\n\r\n';
};
const KIB64 = 64 * 1024;
const countingRaw = async (replies: (n: number) => string | Buffer) => {
  const st = { port: 0, conns: 0 };
  const server = net.createServer((sock) => {
    const n = st.conns++; sockets.add(sock); sock.on('error', () => {});
    sock.on('data', () => sock.end(replies(n)));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server as unknown as http.Server);
  st.port = (server.address() as AddressInfo).port;
  return st;
};

test('response headers of 20,000 bytes and just under 64 KiB pass', async () => {
  for (const size of [20000, KIB64 - 1024]) {
    const reply = headBlock(size);
    assert.equal(reply.length, size);
    const s = await rawServer(reply + 'x');
    assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'x');
  }
});

test('response headers just over 64 KiB fail with the bare code, also on a later hop', async () => {
  const over = headBlock(KIB64 + 1024) + 'x';
  const s = await rawServer(over);
  const err = await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly).catch((e: Error) => e);
  assert.ok(err instanceof CaptureError);
  assert.equal(err.message, 'fetch failed: HPE_HEADER_OVERFLOW');
  const hops = await countingRaw((n) => n === 0 ? 'HTTP/1.1 302 Found\r\nLocation: /big\r\nContent-Length: 0\r\n\r\n' : over);
  const err2 = await fetchPlain(`http://127.0.0.1:${hops.port}/`, {}, loopbackOnly).catch((e: Error) => e);
  assert.equal((err2 as Error).message, 'fetch failed: HPE_HEADER_OVERFLOW');
  assert.equal(hops.conns, 2);
});

test('a Location of 16,383 characters is followed, 16,384 is a bad redirect', async () => {
  const redirect = (len: number) => `HTTP/1.1 302 Found\r\nLocation: /${'a'.repeat(len)}\r\nContent-Length: 0\r\n\r\n`;
  const ok = await countingRaw((n) => n === 0 ? redirect(16383) : headBlock(100) + 'x');
  assert.equal((await fetchPlain(`http://127.0.0.1:${ok.port}/`, {}, loopbackOnly)).body, 'x');
  assert.equal(ok.conns, 2);
  const cap = await countingRaw(() => redirect(16384));
  await rejects(fetchPlain(`http://127.0.0.1:${cap.port}/`, {}, loopbackOnly), 'bad redirect');
  assert.equal(cap.conns, 1);
});

test('a block of exactly 65,536 header bytes passes', async () => {
  const reply = headBlock(KIB64);
  assert.equal(reply.length, KIB64);
  const s = await rawServer(reply + 'x');
  assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'x');
});

test('the Location cap counts characters, not UTF-8 bytes', async () => {
  const loc = '/' + '\xe9'.repeat(8000) + 'a'.repeat(8383);
  assert.equal(loc.length, 16384);
  const s = await countingRaw((n) => n === 0
    ? Buffer.from(`HTTP/1.1 302 Found\r\nLocation: ${loc}\r\nContent-Length: 0\r\n\r\n`, 'latin1')
    : headBlock(100) + 'x');
  assert.equal((await fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly)).body, 'x');
  assert.equal(s.conns, 2);
});

test('the Location cap holds on a later hop', async () => {
  const s = await countingRaw((n) => n === 0
    ? 'HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\n\r\n'
    : `HTTP/1.1 302 Found\r\nLocation: /${'a'.repeat(16384)}\r\nContent-Length: 0\r\n\r\n`);
  await rejects(fetchPlain(`http://127.0.0.1:${s.port}/`, {}, loopbackOnly), 'bad redirect');
  assert.equal(s.conns, 2);
});

test('the strict HTTP parser stays on', () => {
  assert.doesNotMatch(readFileSync(new URL('../src/capture/plain.ts', import.meta.url), 'utf8'), /insecureHTTPParser/);
});
