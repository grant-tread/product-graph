import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_VERSION } from '../src/store/schema.ts';
import { schemaVersionOf } from '../src/store/version.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const LISTENING = /^product-graph mcp-http listening on http:\/\/(\S+):(\d+)\/mcp \(auth: (bearer|none)\)$/m;
const warningFor = (cmd: string, db: string): string =>
  `warning: ${cmd}: database has no identity links (schema version 0); products from different shops are not merged. Upgrade once with: node src/cli.ts search "" --db ${db}`;
const errorFor = (cmd: string): string => `error: ${cmd}: database schema is newer than this program`;
const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
const ENV = { ...process.env, PRODUCT_GRAPH_HTTP_TOKEN: '' };

function buildDb(version?: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-serve-'));
  const db = join(dir, 'p.db');
  execFileSync('node', [CLI, 'capture', join(ROOT, 'fixtures/lamp-2026-11-01.html'), '--url',
    'https://shop.example.com/p/aurora-table-lamp', '--at', '2026-11-01T10:00:00.000Z', '--out', dir], { stdio: 'pipe' });
  const graphs = readdirSync(dir).filter((f) => f.endsWith('.graph.json')).map((f) => join(dir, f));
  execFileSync('node', [CLI, 'merge', ...graphs, '--db', db], { stdio: 'pipe' });
  if (version !== undefined) {
    const raw = new DatabaseSync(db);
    raw.exec(`PRAGMA user_version = ${version}`);
    raw.close();
  }
  return db;
}

const bytes = (p: string): string => readFileSync(p).toString('base64');
const count = (s: string, sub: string): number => s.split(sub).length - 1;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function runMcp(db: string) {
  return spawnSync('node', [CLI, 'mcp', '--db', db], { input: '', encoding: 'utf8', timeout: 10000 });
}

interface Running { child: ChildProcess; port: number; stderr: () => string; exited: Promise<number | null> }
function startHttp(t: { after: (fn: () => void) => void }, db: string): Promise<Running> {
  const child = spawn('node', [CLI, 'mcp-http', '--db', db, '--port', '0'], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill('SIGKILL'); });
  let err = '';
  const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return new Promise((resolve, reject) => {
    child.stderr!.on('data', (d: Buffer) => {
      err += d;
      const m = LISTENING.exec(err);
      if (m) resolve({ child, port: Number(m[2]), stderr: () => err, exited });
    });
    exited.then(() => reject(new Error(`exited early: ${err}`)));
  });
}

test('mcp on a version-0 db warns once on stderr, serves, leaves the file untouched', () => {
  const db = buildDb(0);
  const before = bytes(db);
  const r = runMcp(db);
  assert.equal(r.status, 0);
  assert.equal(count(r.stderr, warningFor('mcp', db)), 1);
  assert.equal(r.stdout, '');
  assert.equal(bytes(db), before);
});

test('mcp-http on a version-0 db warns, prints the listening line, answers a ping', async (t) => {
  const db = buildDb(0);
  const before = bytes(db);
  const s = await startHttp(t, db);
  assert.equal(count(s.stderr(), warningFor('mcp-http', db)), 1);
  const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: PING,
  });
  assert.equal(res.status, 200);
  s.child.kill('SIGINT');
  assert.equal(await s.exited, 0);
  assert.equal(bytes(db), before);
});

test('a db at SCHEMA_VERSION gets no schema warning from either command', async (t) => {
  const db = buildDb(SCHEMA_VERSION);
  const before = bytes(db);
  const r = runMcp(db);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /identity links|newer than/);
  const s = await startHttp(t, db);
  assert.doesNotMatch(s.stderr(), /identity links|newer than/);
  s.child.kill('SIGINT');
  await s.exited;
  assert.equal(bytes(db), before);
});

test('a newer schema is refused by both commands with exit 1 and nothing served', () => {
  const db = buildDb(SCHEMA_VERSION + 1);
  const before = bytes(db);
  const a = runMcp(db);
  assert.equal(a.status, 1);
  assert.ok(a.stderr.includes(errorFor('mcp')), a.stderr);
  assert.equal(a.stdout, '');
  const b = spawnSync('node', [CLI, 'mcp-http', '--db', db, '--port', '0'], { encoding: 'utf8', timeout: 10000, env: ENV });
  assert.equal(b.status, 1);
  assert.ok(b.stderr.includes(errorFor('mcp-http')), b.stderr);
  assert.doesNotMatch(b.stderr, /listening/);
  assert.equal(bytes(db), before);
});

const open = (port: number): Promise<Socket> => new Promise((resolve) => {
  const s = connect(port, '127.0.0.1', () => resolve(s));
});
const closed = (s: Socket): Promise<void> => new Promise((r) => {
  s.on('error', () => {});
  if (s.destroyed) r();
  else s.on('close', () => r());
});
const within3s = (p: Promise<number | null>) => Promise.race([p, sleep(3000).then(() => 'timeout' as const)]);

test('SIGINT with a request half sent exits 0 within 3 s and closes the socket', async (t) => {
  const s = await startHttp(t, buildDb());
  const sock = await open(s.port);
  const gone = closed(sock);
  sock.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n0123456789');
  await sleep(100);
  s.child.kill('SIGINT');
  assert.equal(await within3s(s.exited), 0);
  await gone;
  assert.doesNotMatch(s.stderr(), /\n\s+at /);
});

test('SIGINT with an idle keep-alive socket exits 0 within 3 s', async (t) => {
  const s = await startHttp(t, buildDb());
  const sock = await open(s.port);
  const gone = closed(sock);
  let reply = '';
  sock.on('data', (d) => { reply += d; });
  sock.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${PING.length}\r\n\r\n${PING}`);
  while (!/\r\n\r\n/.test(reply)) await sleep(20);
  assert.match(reply, /^HTTP\/1\.1 200/);
  s.child.kill('SIGINT');
  assert.equal(await within3s(s.exited), 0);
  await gone;
});

function emptyDb(version: number): string {
  const db = join(mkdtempSync(join(tmpdir(), 'pg-serve-')), 'e.db');
  const raw = new DatabaseSync(db);
  raw.exec(`PRAGMA user_version = ${version}`);
  raw.close();
  return db;
}

test('the schema check runs before the store opens (empty file, newer version)', () => {
  const db = emptyDb(SCHEMA_VERSION + 1);
  const a = runMcp(db);
  assert.equal(a.status, 1);
  assert.ok(a.stderr.includes(errorFor('mcp')), a.stderr);
  const b = spawnSync('node', [CLI, 'mcp-http', '--db', db, '--port', '0'], { encoding: 'utf8', timeout: 10000, env: ENV });
  assert.equal(b.status, 1);
  assert.ok(b.stderr.includes(errorFor('mcp-http')), b.stderr);
});

test('a db at user_version 1 is silent for both commands', async (t) => {
  const db = buildDb(1);
  const r = runMcp(db);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /identity links|newer than/);
  const s = await startHttp(t, db);
  assert.doesNotMatch(s.stderr(), /identity links|newer than/);
  s.child.kill('SIGINT');
  await s.exited;
});

test('schemaVersionOf throws on a missing file without creating it, and on a non-SQLite file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-serve-'));
  const missing = join(dir, 'nope.db');
  assert.throws(() => schemaVersionOf(missing));
  assert.equal(existsSync(missing), false);
  const junk = join(dir, 'junk.db');
  writeFileSync(junk, 'not a database');
  assert.throws(() => schemaVersionOf(junk));
});
