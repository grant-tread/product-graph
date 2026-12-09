import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import type { AddressInfo, Socket } from 'node:net';
import { fetchPlain } from '../src/capture/plain.ts';
import { CaptureError } from '../src/capture/firecrawl.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/tls/${name}`, import.meta.url));
// Trust comes only from the process-wide CA list of this test process, never from the fetcher.
tls.setDefaultCACertificates([...tls.getCACertificates('default'), fixture('trusted.crt').toString()]);

const closers: (() => void)[] = [];
const sockets = new Set<Socket>();
after(() => { for (const s of sockets) s.destroy(); for (const c of closers) c(); });

interface Hit { sni: string | undefined; host: string | undefined }
async function listen(server: http.Server | https.Server) {
  server.on('connection', (s) => sockets.add(s));
  server.on('secureConnection', (s) => sockets.add(s));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => server.close());
  return (server.address() as AddressInfo).port;
}
const pinned = {
  allow: (a: string) => a === '127.0.0.1',
  resolve: async () => [{ address: '127.0.0.1', family: 4 }],
};

test('https succeeds through the pinned lookup with SNI and Host set to the name', async () => {
  const hit: Hit = { sni: undefined, host: undefined };
  const server = https.createServer({ key: fixture('trusted.key'), cert: fixture('trusted.crt') }, (req, res) => {
    hit.host = req.headers.host;
    res.setHeader('Content-Type', 'text/html'); res.end('secure');
  });
  server.on('secureConnection', (s) => { hit.sni = (s as tls.TLSSocket).servername as string; });
  const port = await listen(server);
  const out = await fetchPlain(`https://shop.test:${port}/`, {}, pinned);
  assert.equal(out.body, 'secure');
  assert.deepEqual(hit, { sni: 'shop.test', host: `shop.test:${port}` });
});

test('https with an untrusted certificate fails on the certificate check', async () => {
  const server = https.createServer({ key: fixture('untrusted.key'), cert: fixture('untrusted.crt') }, (_q, res) => res.end('x'));
  const port = await listen(server);
  await assert.rejects(fetchPlain(`https://shop.test:${port}/`, {}, pinned),
    (e) => e instanceof CaptureError && e.message === 'fetch failed: DEPTH_ZERO_SELF_SIGNED_CERT');
});

test('a redirect from https to http is refused and the plain server sees nothing', async () => {
  let plainHits = 0;
  const plain = http.createServer((_q, res) => res.end('x'));
  plain.on('connection', () => { plainHits++; });
  const plainPort = await listen(plain);
  const server = https.createServer({ key: fixture('trusted.key'), cert: fixture('trusted.crt') }, (_q, res) => {
    res.statusCode = 302; res.setHeader('Location', `http://shop.test:${plainPort}/`); res.end();
  });
  const port = await listen(server);
  await assert.rejects(fetchPlain(`https://shop.test:${port}/down`, {}, pinned),
    (e) => e instanceof CaptureError && e.message === 'redirect from https to http');
  assert.equal(plainHits, 0);
});

test('a redirect from https to https is followed', async () => {
  const server = https.createServer({ key: fixture('trusted.key'), cert: fixture('trusted.crt') }, (req, res) => {
    if (req.url === '/') { res.statusCode = 302; res.setHeader('Location', '/b'); res.end(); return; }
    res.setHeader('Content-Type', 'text/html'); res.end('second');
  });
  const port = await listen(server);
  assert.equal((await fetchPlain(`https://shop.test:${port}/`, {}, pinned)).body, 'second');
});

test('the 64 KiB header limit holds over https', async () => {
  const head = (bytes: number) => {
    const pre = 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 1\r\nX-Pad: ';
    return pre + 'SECRET'.repeat(Math.ceil(bytes / 6)).slice(0, bytes - pre.length - 4) + '\r\n\r\n' + 'x';
  };
  const serveRaw = async (reply: string) => {
    const server = tls.createServer({ key: fixture('trusted.key'), cert: fixture('trusted.crt') }, (sock) => {
      sockets.add(sock); sock.on('error', () => {}); sock.on('data', () => sock.end(reply));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => server.close());
    return (server.address() as AddressInfo).port;
  };
  const ok = await serveRaw(head(20000));
  assert.equal((await fetchPlain(`https://shop.test:${ok}/`, {}, pinned)).body, 'x');
  const over = await serveRaw(head(64 * 1024 + 1024));
  await assert.rejects(fetchPlain(`https://shop.test:${over}/`, {}, pinned),
    (e) => e instanceof CaptureError && e.message === 'fetch failed: HPE_HEADER_OVERFLOW');
});
