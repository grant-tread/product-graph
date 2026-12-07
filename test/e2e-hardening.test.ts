import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const TOKEN = 'tok-0123456789abcdef0123456789abcdef-xyz';
const LISTENING = /^product-graph mcp-http listening on http:\/\/(\S+):(\d+)\/mcp \(auth: (bearer|none)\)$/m;

const cli = (...args: string[]): string => execFileSync('node', [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

interface Shot { readonly name: string; readonly extra?: Record<string, unknown>; readonly at: string }

/** Captures one JSON product per shot (distinct urls) in a temp dir and returns the graph file paths. */
function capture(dir: string, shots: readonly Shot[], base: Record<string, unknown>): string[] {
  return shots.map((s, i) => {
    const file = join(dir, `in-${i}.json`);
    writeFileSync(file, JSON.stringify({ '@type': 'Product', name: s.name, ...base, ...s.extra }));
    const out = join(dir, `out-${i}`);
    cli('capture', file, '--url', `https://shop${i}.example.com/p/${i}`, '--at', s.at, '--out', out);
    return join(out, readdirSync(out).find((f) => f.endsWith('.graph.json'))!);
  });
}

type After = { after: (fn: () => void) => void };

/** A temp dir removed when the test ends. */
function tmp(t: After, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

interface Running { port: number; exited: Promise<number | null>; child: ChildProcess }

function start(t: After, db: string, token: string): Promise<Running> {
  const child = spawn('node', [CLI, 'mcp-http', '--db', db, '--port', '0'], {
    env: { ...process.env, PRODUCT_GRAPH_HTTP_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let err = '';
  const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return new Promise((resolve, reject) => {
    child.stderr!.on('data', (d: Buffer) => {
      err += d;
      const m = LISTENING.exec(err);
      if (m) resolve({ child, port: Number(m[2]), exited });
    });
    exited.then(() => reject(new Error(`exited early: ${err}`)));
  });
}

const rpc = (port: number, body: object, token?: string) =>
  fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

function dbWith(t: After, shots: readonly Shot[], base: Record<string, unknown>): string {
  const dir = tmp(t, 'pg-hard-');
  const db = join(dir, 'p.db');
  cli('merge', ...capture(dir, shots, base), '--db', db);
  return db;
}

/** node:http so the Connection header of the reply is visible. */
function post(port: number, token?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false,
      headers: { connection: 'keep-alive', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(ping));
  });
}

const SHOT = { name: 'Lamp', at: '2026-11-01T10:00:00.000Z' };
const GTIN = { gtin13: '4006381333931' };
const WRONG = 'wrong-token-wrong-token-wrong-token-1';
const messageOf = async (r: Response): Promise<string> => ((await r.json()) as { error: { message: string } }).error.message;

test('the 301st request in a window gets 429 with Retry-After', async (t) => {
  const s = await start(t, dbWith(t, [SHOT], GTIN), TOKEN);
  for (let i = 0; i < 300; i++) assert.equal((await rpc(s.port, ping, TOKEN)).status, 200, `request ${i + 1}`);
  const r = await rpc(s.port, ping, TOKEN);
  assert.equal(r.status, 429);
  assert.match(r.headers.get('retry-after') ?? '', /^\d+$/);
  const wait = Number(r.headers.get('retry-after'));
  assert.ok(wait >= 50 && wait <= 60, `Retry-After ${wait}`); // the burst takes far less than 10 s
  assert.equal(await messageOf(r), 'too many requests');
});

test('ten wrong tokens, then even the right token is blocked', async (t) => {
  const s = await start(t, dbWith(t, [SHOT], GTIN), TOKEN);
  // Requests without an Authorization header are not guesses: they never feed the block.
  for (let i = 0; i < 10; i++) assert.equal((await post(s.port)).status, 401);
  assert.equal((await post(s.port, TOKEN)).status, 200);
  for (let i = 0; i < 10; i++) {
    const r = await rpc(s.port, ping, WRONG);
    assert.equal(r.status, 401);
    await r.text();
  }
  const r = await post(s.port, TOKEN);
  assert.equal(r.status, 429);
  assert.equal((JSON.parse(r.body) as { error: { message: string } }).error.message, 'too many failed authentication attempts');
  const wait = Number(r.headers['retry-after']);
  assert.ok(wait >= 55 && wait <= 60, `Retry-After ${r.headers['retry-after']}`);
  assert.equal(r.headers.connection, 'close');
});

test('search_products over HTTP returns {products, truncated: false}', async (t) => {
  const s = await start(t, dbWith(t, [SHOT], GTIN), TOKEN);
  const r = await rpc(s.port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'lamp' } } }, TOKEN);
  assert.equal(r.status, 200);
  const text = ((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  const out = JSON.parse(text) as { products: unknown[]; truncated: boolean };
  assert.equal(out.truncated, false);
  assert.equal(out.products.length, 1);
});

test('two listings with brand Acme and MPN "N/A" stay two products and make no mpn id', (t) => {
  const db = dbWith(
    t,
    [{ name: 'Widget one', at: '2026-11-01T10:00:00.000Z' }, { name: 'Widget two', at: '2026-11-02T10:00:00.000Z' }],
    { brand: 'Acme', mpn: 'N/A' },
  );
  assert.equal((JSON.parse(cli('search', 'widget', '--db', db)) as unknown[]).length, 2);
  assert.equal(JSON.parse(cli('get', 'product:mpn:acme:n-a', '--db', db)), null);
  // With a GTIN, a junk-mpn alias link would make that mpn id resolve to the GTIN product.
  const single = dbWith(t, [{ name: 'Widget one', at: '2026-11-01T10:00:00.000Z' }], { brand: 'Acme', mpn: 'N/A', ...GTIN });
  assert.equal(JSON.parse(cli('get', 'product:mpn:acme:n-a', '--db', single)), null);
});

/** Merges the graphs of `shots` in the two given orders into two databases and returns both `get` results. */
function mergedBothWays(t: After, shots: readonly Shot[], orders: readonly [readonly number[], readonly number[]]): [unknown, unknown] {
  const dir = tmp(t, 'pg-hard-order-');
  const graphs = capture(dir, shots, GTIN);
  return orders.map((order, i) => {
    const db = join(dir, `${i}.db`);
    cli('merge', ...order.map((k) => graphs[k]!), '--db', db);
    return JSON.parse(cli('get', 'product:gtin:04006381333931', '--db', db));
  }) as [unknown, unknown];
}

test('the same three graphs merged in two orders give the same product', (t) => {
  const [one, two] = mergedBothWays(t, [
    { name: 'name-a', extra: { description: 'x' }, at: '2026-11-01T10:00:00.000Z' },
    { name: 'name-b', at: '2026-11-03T10:00:00.000Z' },
    { name: 'name-c', extra: { description: 'y' }, at: '2026-11-02T10:00:00.000Z' },
  ], [[0, 1, 2], [0, 2, 1]]);
  assert.deepEqual(one, two);
  assert.equal((one as { name: string }).name, 'name-b'); // greatest capture time wins per key
  assert.equal((one as { description: string }).description, 'y');
});

test('equal capture times: the greater value wins in either merge order', (t) => {
  const at = '2026-11-01T10:00:00.000Z';
  const [one, two] = mergedBothWays(t, [{ name: 'aaa', at }, { name: 'bbb', at }], [[0, 1], [1, 0]]);
  assert.deepEqual(one, two);
  assert.equal((one as { name: string }).name, 'bbb');
});
