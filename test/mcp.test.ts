import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { captureToGraphs } from '../src/pipeline.ts';
import { openStore } from '../src/store/sqlite.ts';
import { ValidationError } from '../src/validate.ts';
import { handleMessage, serveStdio, SUPPORTED_PROTOCOL_VERSIONS } from '../src/mcp/server.ts';
import { MAX_SEARCH_READS } from '../src/query.ts';

const LAMP = 'product:gtin:04006381333931';
const ROOT = new URL('..', import.meta.url);
const CLI = new URL('src/cli.ts', ROOT).pathname;

function makeDb(): string {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'pg-mcp-')), 'p.db');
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
const store = openStore(dbPath, { readOnly: true });
const rpc = (msg: unknown) => handleMessage(store, msg) as any;
const call = (name: string, args?: unknown, id = 1) =>
  rpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('initialize negotiates protocol version', () => {
  const ok = rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(ok.result.protocolVersion, '2025-03-26');
  assert.deepEqual(ok.result.capabilities, { tools: { listChanged: false } });
  assert.equal(ok.result.serverInfo.name, 'product-graph');
  const other = rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(other.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
});

test('ping and tools/list', () => {
  assert.deepEqual(rpc({ jsonrpc: '2.0', id: 'a', method: 'ping' }), { jsonrpc: '2.0', id: 'a', result: {} });
  const { tools } = rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  assert.deepEqual(tools.map((t: any) => t.name), ['get_product', 'search_products', 'price_history', 'compare_offers']);
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.deepEqual(t.annotations, { readOnlyHint: true, openWorldHint: false });
  }
});

test('tools succeed on the lamp', () => {
  const got = call('get_product', { productId: LAMP }).result;
  assert.equal(got.isError, undefined);
  assert.equal(JSON.parse(got.content[0].text).name, 'Aurora Table Lamp');
  const found = JSON.parse(call('search_products', { query: 'lamp', limit: 5 }).result.content[0].text);
  assert.ok(Array.isArray(found.products));
  assert.equal(found.products.length, 1);
  assert.equal(found.truncated, false);
  const all = JSON.parse(call('search_products', { query: '' }).result.content[0].text);
  assert.equal(all.products.length, 1);
  assert.equal(all.truncated, false);
  const hist = JSON.parse(call('price_history', { productId: LAMP }).result.content[0].text);
  assert.equal(hist[0].price, '49.99');
});

test('search_products description explains truncated', () => {
  const tool = rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools.find((t: any) => t.name === 'search_products');
  assert.match(tool.description, /\{products, truncated\}/);
  assert.match(tool.description, /truncated: true/);
  assert.match(tool.description, /narrow the query or lower limit/);
});

// Each clone repeats the lamp's edges so a 100-product search spends the whole default budget.
const CLONE_EDGE_COPIES = 50;

/** A reader whose search has `hits` distinct products; every call is counted and each findNodes records its limit. */
function fakeSearchReader(hits: number) {
  const lampNode = store.getNode(LAMP)!;
  const cloneId = (i: number) => `product:gtin:clone${i}`;
  const isClone = (id: string) => id.startsWith('product:gtin:clone');
  const seen = { calls: 0, limits: [] as number[] };
  const count = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
    seen.calls += 1;
    return f(...a);
  };
  const reader = {
    stats: count(() => store.stats()),
    getNode: count((id: string) => (isClone(id) ? { ...lampNode, id } : store.getNode(id))),
    findNodes: count((q: any) => {
      seen.limits.push(q.limit);
      if (q.type !== 'Product' || q.text === undefined) return store.findNodes(q);
      return Array.from({ length: Math.min(hits, q.limit) }, (_, i) => ({ ...lampNode, id: cloneId(i) }));
    }),
    edgesFrom: count((id: string, t?: any) =>
      isClone(id) ? Array.from({ length: CLONE_EDGE_COPIES }, () => store.edgesFrom(LAMP, t)).flat() : store.edgesFrom(id, t)),
    edgesTo: count((id: string, t?: any) => store.edgesTo(isClone(id) ? LAMP : id, t)),
  };
  return { reader, seen };
}

const searchCall = (reader: unknown, args: Record<string, unknown>) =>
  handleMessage(reader as any, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: args } }) as any;

test('search_products passes its limit to the reader query', () => {
  const { reader, seen } = fakeSearchReader(50);
  const body = JSON.parse(searchCall(reader, { query: 'lamp', limit: 7 }).result.content[0].text);
  assert.deepEqual(seen.limits, [7]);
  assert.ok(body.products.length <= 7);
  assert.equal(body.products.length, 7);
});

test('search_products reports truncated when the read budget is spent', () => {
  const { reader, seen } = fakeSearchReader(2_000);
  const body = JSON.parse(searchCall(reader, { query: 'lamp', limit: 100 }).result.content[0].text);
  assert.equal(body.truncated, true);
  assert.equal(seen.calls, MAX_SEARCH_READS);
  assert.ok(body.products.length < 100);
});

test('search_products text is exactly JSON.stringify({ products, truncated })', () => {
  const text = call('search_products', { query: 'lamp' }).result.content[0].text;
  const r = JSON.parse(text);
  assert.equal(r.truncated, false);
  assert.equal(text, JSON.stringify({ products: r.products, truncated: false }));
});

test('initialize reports 0.6.0', () => {
  const r = rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }).result;
  assert.equal(r.serverInfo.version, '0.6.0');
});

test('server/discover is unknown here, so stdio clients fall back to initialize', () => {
  const r = rpc({ jsonrpc: '2.0', id: 1, method: 'server/discover' });
  assert.equal(r.error.code, -32601);
});

test('tool errors are isError results, one line', () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['get_product', { productId: 'nope' }, /^product not found: nope$/],
    ['price_history', { productId: 'nope' }, /^product not found: nope$/],
    ['get_product', {}, /productId/],
    ['get_product', { productId: '' }, /productId/],
    ['get_product', { productId: 5 }, /productId/],
    ['get_product', { productId: 'x'.repeat(501) }, /productId/],
    ['get_product', { productId: LAMP, extra: 1 }, /extra/],
    ['get_product', 'str', /object/],
    ['search_products', { query: 3 }, /query/],
    ['search_products', {}, /query/],
    ['search_products', { query: 'x'.repeat(201) }, /query/],
    ['search_products', { query: 'a', limit: 0 }, /limit/],
    ['search_products', { query: 'a', limit: 101 }, /limit/],
    ['search_products', { query: 'a', limit: 1.5 }, /limit/],
    ['search_products', { query: 'a', limit: '5' }, /limit/],
    ['search_products', { query: 'a', nope: 1 }, /nope/],
    ['price_history', { productId: LAMP, x: 1 }, /x/],
  ];
  for (const [name, args, re] of cases) {
    const r = call(name, args).result;
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(r.content[0].text, re);
    assert.ok(!r.content[0].text.includes('\n') && r.content[0].text.length <= 300);
  }
  const long = call('get_product', { productId: 'a\nb'.repeat(150) }).result;
  assert.equal(long.isError, true);
  assert.ok(long.content[0].text.length <= 300 && !long.content[0].text.includes('\n'));
});

test('thrown errors become isError results', () => {
  const boom = { ...store, getNode: () => { throw new ValidationError('disk\nfail'); } };
  const r = handleMessage(boom, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_product', arguments: { productId: 'x' } } }) as any;
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, 'disk fail');
});

test('protocol errors', () => {
  const unk = call('drop_tables');
  assert.equal(unk.error.code, -32602);
  assert.match(unk.error.message, /^Unknown tool: drop_tables$/);
  assert.ok(call('x'.repeat(500)).error.message.length <= 'Unknown tool: '.length + 100);
  assert.equal(rpc({ jsonrpc: '2.0', id: 1, method: 'nope' }).error.code, -32601);
});

test('notifications get no response', () => {
  assert.equal(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(rpc({ jsonrpc: '2.0', method: 'who/knows' }), null);
});

test('invalid requests', () => {
  const bad: Array<[unknown, unknown]> = [
    [[], null],
    [[{ jsonrpc: '2.0', id: 1, method: 'ping' }], null],
    ['str', null],
    [null, null],
    [{ jsonrpc: '1.0', id: 1, method: 'ping' }, 1],
    [{ jsonrpc: '2.0', id: 1 }, 1],
    [{ jsonrpc: '2.0', id: 1, method: 5 }, 1],
    [{ jsonrpc: '2.0', id: 1.5, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: null, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: {}, method: 'ping' }, null],
    [{ id: 'z', method: 'ping' }, 'z'],
  ];
  for (const [msg, id] of bad) {
    const r = rpc(msg);
    assert.equal(r.error.code, -32600, JSON.stringify(msg));
    assert.equal(r.id, id, JSON.stringify(msg));
  }
});

test('a readOnly store rejects merge', () => {
  const g = captureToGraphs({
    url: 'https://shop.example.com/p/aurora-table-lamp',
    capturedAt: '2026-11-15T10:00:00.000Z',
    contentType: 'text/html',
    body: readFileSync(new URL('fixtures/lamp-2026-11-15.html', ROOT), 'utf8'),
  })[0]!;
  assert.throws(() => store.merge(g));
});

test('mcp on a missing db exits 1 and creates nothing', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'pg-mcp-')), 'missing.db');
  const r = spawnSync('node', [CLI, 'mcp', '--db', p], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /error: mcp: database not found: /);
  assert.equal(r.stdout, '');
  assert.equal(existsSync(p), false);
});

test('serveStdio handles oversized and empty lines in-process', async () => {
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough();
  const output = new PassThrough();
  const done = serveStdio(store, input, output);
  input.write('\n' + 'x'.repeat(1_000_001) + '\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
  input.end();
  await done;
  output.end();
  const lines = (output.read() as Buffer).toString().trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id), [null, 9]);
  assert.equal(lines[0].error.code, -32700);
});

test('end to end over stdio', async () => {
  const child = spawn('node', [CLI, 'mcp', '--db', dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((res) => child.on('close', res));
  const send = (o: unknown) => child.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'lamp' } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_product', arguments: { productId: LAMP } } });
  child.stdin.write('{not json\n');
  send({ jsonrpc: '2.0', method: 'whatever' });
  child.stdin.end();
  assert.equal(await exited, 0);
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id), [1, 2, 3, 4, null]);
  assert.ok(lines.every((l) => l.jsonrpc === '2.0'));
  assert.equal(lines[4].error.code, -32700);
  assert.equal(JSON.parse(lines[3].result.content[0].text).name, 'Aurora Table Lamp');
});

const PING = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n';
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('non-string tool name, missing or non-object params, null limit', () => {
  const weird = rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: { toString: 1 } } });
  assert.equal(weird.id, 7);
  assert.equal(weird.error.code, -32602);
  for (const params of [undefined, null, 'x', [1]]) {
    const r = rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', ...(params === undefined ? {} : { params }) });
    assert.equal(r.id, 8);
    assert.equal(r.error.code, -32602);
  }
  const r = call('search_products', { query: 'a', limit: null }).result;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /limit/);
});

test('serveStdio: overflow line split across many chunks gets one parse error', async () => {
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough();
  const output = new PassThrough();
  const done = serveStdio(store, input, output);
  const big = 'x'.repeat(1_200_000);
  for (let i = 0; i < big.length; i += 50_000) {
    input.write(big.slice(i, i + 50_000));
    await tick(0);
  }
  input.write('\n' + PING(5));
  input.end();
  await done;
  output.end();
  const lines = (output.read() as Buffer).toString().trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id), [null, 5]);
  assert.equal(lines[0].error.code, -32700);
});

test('serveStdio: stops reading while output is full, loses nothing', async () => {
  const { PassThrough, Writable } = await import('node:stream');
  const received: string[] = [];
  let open = false;
  let pending: (() => void) | null = null;
  const output = new Writable({
    highWaterMark: 16,
    write(chunk, _e, cb) {
      received.push(chunk.toString());
      if (open) cb(); else pending = cb;
    },
  });
  const input = new PassThrough();
  const N = 2000;
  const done = serveStdio(store, input, output);
  for (let i = 1; i <= N; i++) input.write(PING(i));
  input.end();
  await tick(100);
  assert.equal(received.length, 1); // output stuck: nothing more written, reading paused
  assert.ok(output.writableLength < 100);
  open = true;
  (pending as (() => void) | null)?.();
  await done;
  const ids = received.join('').trim().split('\n').map((l) => JSON.parse(l).id);
  assert.deepEqual(ids, Array.from({ length: N }, (_, i) => i + 1));
});

test('serveStdio: output error (EPIPE) ends serving cleanly', async () => {
  const { PassThrough, Writable } = await import('node:stream');
  const output = new Writable({ write(_c, _e, cb) { cb(new Error('write EPIPE')); } });
  const input = new PassThrough();
  const done = serveStdio(store, input, output);
  input.write(PING(1));
  await tick(20);
  input.write(PING(2)); // input stays open: serving must still end
  await done;
});
