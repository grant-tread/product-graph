import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const TOKEN = 'tok-0123456789abcdef0123456789abcdef-xyz';
const LISTENING = /^product-graph mcp-http listening on http:\/\/(\S+):(\d+)\/mcp \(auth: (bearer|none)\)$/m;

function buildDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-http-'));
  const db = join(dir, 'p.db');
  execFileSync('node', [CLI, 'capture', join(ROOT, 'fixtures/lamp-2026-11-01.html'), '--url',
    'https://shop.example.com/p/aurora-table-lamp', '--at', '2026-11-01T10:00:00.000Z', '--out', dir], { stdio: 'pipe' });
  const graphs = execFileSync('node', ['-e', `console.log(require('node:fs').readdirSync(${JSON.stringify(dir)}).filter(f=>f.endsWith('.graph.json')).map(f=>${JSON.stringify(dir + '/')}+f).join('\\n'))`], { encoding: 'utf8' }).trim().split('\n');
  execFileSync('node', [CLI, 'merge', ...graphs, '--db', db], { stdio: 'pipe' });
  return db;
}

interface Running { child: ChildProcess; port: number; stderr: () => string; stdout: () => string; exited: Promise<number | null> }

function start(t: { after: (fn: () => void) => void }, args: string[], env: Record<string, string> = {}): Promise<Running> {
  const child = spawn('node', [CLI, 'mcp-http', ...args], {
    env: { ...process.env, PRODUCT_GRAPH_HTTP_TOKEN: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let err = '';
  let out = '';
  child.stdout!.on('data', (d: Buffer) => { out += d; });
  const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return new Promise((resolve, reject) => {
    child.stderr!.on('data', (d: Buffer) => {
      err += d;
      const m = LISTENING.exec(err);
      if (m) resolve({ child, port: Number(m[2]), stderr: () => err, stdout: () => out, exited });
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

test('serves initialize and tools/list with a token, rejects a wrong one, stops on SIGTERM', async (t) => {
  const db = buildDb();
  const s = await start(t, ['--db', db, '--port', '0'], { PRODUCT_GRAPH_HTTP_TOKEN: TOKEN });
  assert.match(s.stderr(), /\(auth: bearer\)/);
  assert.match(s.stderr(), /listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);
  assert.doesNotMatch(s.stderr(), /warning: no token/);

  const init = await rpc(s.port, { jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, TOKEN);
  assert.equal(init.status, 200);
  assert.ok(((await init.json()) as { result: unknown }).result);

  const list = await rpc(s.port, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, TOKEN);
  const tools = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools;
  assert.ok(tools.some((x) => x.name === 'compare_offers'));

  assert.equal((await rpc(s.port, { jsonrpc: '2.0', id: 3, method: 'ping' }, 'wrong-token-wrong-token-wrong-token-1')).status, 401);

  s.child.kill('SIGTERM');
  assert.equal(await s.exited, 0);
  assert.equal(s.stdout(), '');
  assert.ok(!s.stderr().includes(TOKEN));
});

test('without a token it warns and reports auth none', async (t) => {
  const s = await start(t, ['--db', buildDb(), '--port', '0']);
  assert.match(s.stderr(), /\(auth: none\)/);
  assert.match(s.stderr(), /warning: no token set; any local process can read the graph/);
  s.child.kill('SIGINT');
  assert.equal(await s.exited, 0);
});

test('refuses a non-loopback host without a token', () => {
  const r = spawnSync('node', [CLI, 'mcp-http', '--db', buildDb(), '--host', '0.0.0.0', '--port', '0'],
    { encoding: 'utf8', env: { ...process.env, PRODUCT_GRAPH_HTTP_TOKEN: '' }, timeout: 20000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^error: mcp-http: refusing to bind 0\.0\.0\.0 without PRODUCT_GRAPH_HTTP_TOKEN/m);
  assert.doesNotMatch(r.stderr, /listening/);
});

test('warns about plain HTTP on a non-loopback host', async (t) => {
  const s = await start(t, ['--db', buildDb(), '--host', '0.0.0.0', '--port', '0'], { PRODUCT_GRAPH_HTTP_TOKEN: TOKEN });
  assert.match(s.stderr(), /warning: plain HTTP on a non-loopback address; put TLS in front/);
  assert.ok(!s.stderr().includes(TOKEN));
});

test('a missing db exits 1 and creates nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-http-missing-'));
  const db = join(dir, 'nope', 'p.db');
  const r = spawnSync('node', [CLI, 'mcp-http', '--db', db, '--port', '0'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`error: mcp-http: database not found: ${db.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(existsSync(join(dir, 'nope')), false);
  assert.equal(r.stdout, '');
});

test('a bad port exits 1 with a config error', () => {
  const r = spawnSync('node', [CLI, 'mcp-http', '--db', buildDb(), '--port', '70000'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^error: mcp-http: PRODUCT_GRAPH_HTTP_PORT/m);
  assert.doesNotMatch(r.stderr, /listening/);
});

test('a port already in use exits 1 with one error line', async (t) => {
  const db = buildDb();
  const first = await start(t, ['--db', db, '--port', '0']);
  const r = spawnSync('node', [CLI, 'mcp-http', '--db', db, '--port', String(first.port)], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^error: mcp-http: .*EADDRINUSE/m);
});

test('SIGINT then SIGTERM back to back still exits 0 without a stack trace', async (t) => {
  const s = await start(t, ['--db', buildDb(), '--port', '0']);
  s.child.kill('SIGINT');
  s.child.kill('SIGTERM');
  assert.equal(await s.exited, 0);
  assert.doesNotMatch(s.stderr(), /\n\s+at |database is not open/);
});
