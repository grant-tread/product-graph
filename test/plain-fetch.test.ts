import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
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

test('missing, unusable or overlong Location is a bad redirect or a header error without leaking it', async () => {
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
  assert.doesNotMatch(long.message, /SECRET/);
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

test('an https URL aimed at the plain HTTP server fails as a fetch error', async () => {
  const s = await serve(html('x'));
  const err = await fetchPlain(`https://127.0.0.1:${s.port}/`, {}, loopbackOnly).catch((e: Error) => e);
  assert.ok(err instanceof CaptureError);
  assert.match(err.message, /^fetch failed/);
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
