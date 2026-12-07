import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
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

const tmp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

interface Running { port: number; exited: Promise<number | null>; child: ChildProcess }

function start(t: { after: (fn: () => void) => void }, db: string, token: string): Promise<Running> {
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

function dbWith(shots: readonly Shot[], base: Record<string, unknown>): string {
  const dir = tmp('pg-hard-');
  const db = join(dir, 'p.db');
  cli('merge', ...capture(dir, shots, base), '--db', db);
  return db;
}

const SHOT = { name: 'Lamp', at: '2026-11-01T10:00:00.000Z' };

test('the 301st request in a window gets 429 with Retry-After', async (t) => {
  const s = await start(t, dbWith([SHOT], { gtin13: '4006381333931' }), TOKEN);
  for (let i = 0; i < 300; i++) assert.equal((await rpc(s.port, ping, TOKEN)).status, 200, `request ${i + 1}`);
  const r = await rpc(s.port, ping, TOKEN);
  assert.equal(r.status, 429);
  assert.match(r.headers.get('retry-after') ?? '', /^\d+$/);
  const wait = Number(r.headers.get('retry-after'));
  assert.ok(wait >= 1 && wait <= 60, `Retry-After ${wait}`);
  assert.equal(((await r.json()) as { error: { message: string } }).error.message, 'too many requests');
});

test('ten wrong tokens, then even the right token is blocked', async (t) => {
  const s = await start(t, dbWith([SHOT], { gtin13: '4006381333931' }), TOKEN);
  for (let i = 0; i < 10; i++) {
    const r = await rpc(s.port, ping, 'wrong-token-wrong-token-wrong-token-1');
    assert.equal(r.status, 401);
    await r.text();
  }
  const r = await rpc(s.port, ping, TOKEN);
  assert.equal(r.status, 429);
  assert.equal(((await r.json()) as { error: { message: string } }).error.message, 'too many failed authentication attempts');
});

test('search_products over HTTP returns {products, truncated: false}', async (t) => {
  const s = await start(t, dbWith([SHOT], { gtin13: '4006381333931' }), TOKEN);
  const r = await rpc(s.port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'lamp' } } }, TOKEN);
  assert.equal(r.status, 200);
  const text = ((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  const out = JSON.parse(text) as { products: unknown[]; truncated: boolean };
  assert.equal(out.truncated, false);
  assert.equal(out.products.length, 1);
});

test('two listings with brand Acme and MPN "N/A" stay two products', () => {
  const db = dbWith(
    [{ name: 'Widget one', at: '2026-11-01T10:00:00.000Z' }, { name: 'Widget two', at: '2026-11-02T10:00:00.000Z' }],
    { brand: 'Acme', mpn: 'N/A' },
  );
  const found = JSON.parse(cli('search', 'widget', '--db', db)) as unknown[];
  assert.equal(found.length, 2);
});

test('the same three graphs merged in two orders give the same product', () => {
  const dir = tmp('pg-hard-order-');
  const base = { gtin13: '4006381333931' };
  const shots: Shot[] = [
    { name: 'name-a', extra: { description: 'x' }, at: '2026-11-01T10:00:00.000Z' },
    { name: 'name-b', at: '2026-11-03T10:00:00.000Z' },
    { name: 'name-c', extra: { description: 'y' }, at: '2026-11-02T10:00:00.000Z' },
  ];
  const [a, b, c] = capture(dir, shots, base) as [string, string, string];
  const dbOne = join(dir, 'one.db');
  const dbTwo = join(dir, 'two.db');
  cli('merge', a, b, c, '--db', dbOne);
  cli('merge', a, c, b, '--db', dbTwo);
  const one = JSON.parse(cli('get', 'product:gtin:04006381333931', '--db', dbOne)) as { name: string; description?: string };
  const two = JSON.parse(cli('get', 'product:gtin:04006381333931', '--db', dbTwo));
  assert.deepEqual(one, two);
  assert.equal(one.name, 'name-b'); // greatest capture time wins per key
  assert.equal(one.description, 'y');
});
