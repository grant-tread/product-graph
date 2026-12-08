import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store/sqlite.ts';
import { SCHEMA_VERSION } from '../src/store/schema.ts';
import { buildLocalGraph } from '../src/graph/build.ts';
import { ValidationError } from '../src/validate.ts';
import type { LocalGraph, ProductRecord } from '../src/types.ts';
import { tempDir } from './temp-dir.ts';
import { cpuMs } from './cpu-time.ts';

const G = 'product:gtin:04006381333931';
const M = 'product:mpn:lumina:atl-100';
const S = 'product:sku:shop.example.com:aur-1';
const T1 = '2026-11-01T10:00:00.000Z';
const T2 = '2026-11-15T10:00:00.000Z';

const rec = (over: Partial<ProductRecord>, at = T1): ProductRecord => ({
  name: 'Lamp', description: null, sku: null, gtin: null, mpn: null, brand: null,
  category: [], images: [], offers: [],
  source: { url: 'https://shop.example.com/p/lamp', capturedAt: at, extractor: 'jsonld' },
  ...over,
});
const full = { gtin: '04006381333931', brand: 'Lumina', mpn: 'ATL-100', sku: 'AUR-1' };
const tmp = () => path.join(tempDir('pg-links-'), 'db.sqlite');
const rows = (file: string, sql: string): unknown[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return JSON.parse(JSON.stringify(db.prepare(sql).all())); } finally { db.close(); }
};
const linkRows = (file: string) => rows(file, 'SELECT * FROM product_links ORDER BY alias_id, target_id');
const dump = (file: string) => [rows(file, 'SELECT * FROM nodes ORDER BY id'), rows(file, 'SELECT * FROM edges ORDER BY id')];
const raw2 = (file: string) => { const d = new DatabaseSync(file); d.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`); d.close(); };
const withCaptureProps = (g: LocalGraph, f: (p: Record<string, unknown>) => Record<string, unknown>): LocalGraph =>
  ({ ...g, nodes: g.nodes.map((n) => (n.type === 'CaptureEvent' ? { ...n, props: f(n.props) as typeof n.props } : n)) });

test('merge writes exactly the two links, idempotently', () => {
  const file = tmp();
  const st = openStore(file);
  const g = buildLocalGraph(rec(full));
  st.merge(g);
  st.merge(g);
  assert.deepEqual(st.linksFrom!(M, 10), [G]);
  assert.deepEqual(st.linksTo!(G, 10), [M, S]);
  st.close();
  assert.equal(linkRows(file).length, 2);
});

test('link rows do not depend on merge order', () => {
  const a = buildLocalGraph(rec(full, T1));
  const b = buildLocalGraph(rec({ ...full, sku: 'AUR-2' }, T2));
  const files = [tmp(), tmp()];
  for (const [file, order] of [[files[0], [a, b]], [files[1], [b, a]]] as const) {
    const st = openStore(file);
    order.forEach((g) => st.merge(g));
    st.close();
  }
  assert.deepEqual(linkRows(files[0]), linkRows(files[1]));
  assert.equal(linkRows(files[0]).length, 3);
});

test('missing or invalid record writes no links and does not fail', () => {
  const st = openStore(tmp());
  const g = buildLocalGraph(rec(full));
  st.merge(withCaptureProps(g, ({ record: _r, ...rest }) => rest));
  st.merge(withCaptureProps(g, (p) => ({ ...p, record: { name: 5 } })));
  assert.deepEqual(st.linksTo!(G, 10), []);
  st.close();
});

test('a rolled-back merge writes no links', () => {
  const file = tmp();
  const s0 = openStore(file);
  s0.merge({ version: 1, capturedAt: T1, sourceUrl: 'https://a.example.com/', nodes: [{ id: 'brand:lumina', type: 'Brand', props: { name: 'Lumina' } }], edges: [] });
  s0.close();
  const raw = new DatabaseSync(file);
  raw.prepare('UPDATE nodes SET type = ? WHERE id = ?').run('Organization', 'brand:lumina');
  raw.close();
  const st = openStore(file);
  // lamp graph orders the CaptureEvent before the brand node, so links are written, then the type conflict rolls back
  assert.throws(() => st.merge(buildLocalGraph(rec(full))), ValidationError);
  assert.deepEqual(st.linksTo!(G, 10), []);
  assert.deepEqual(st.linksFrom!(M, 10), []);
  assert.deepEqual(st.linksFrom!(S, 10), []);
  st.close();
});

test('link methods order asc and clamp limit', () => {
  const st = openStore(tmp());
  st.merge(buildLocalGraph(rec(full)));
  assert.deepEqual(st.linksTo!(G, 1), [M]);
  assert.deepEqual(st.linksTo!(G, 0), [M]);
  assert.deepEqual(st.linksTo!(G, -5), [M]);
  assert.deepEqual(st.linksTo!(G, 1.9), [M]);
  assert.deepEqual(st.linksTo!(G, 1e9), [M, S]);
  assert.throws(() => st.linksFrom!(M, NaN), ValidationError);
  assert.throws(() => st.linksTo!(G, Infinity), ValidationError);
  st.close();
});

test('migration backfills links once and leaves nodes and edges alone', () => {
  const file = tmp();
  const st = openStore(file);
  st.merge(buildLocalGraph(rec(full)));
  st.close();
  const before = dump(file);
  const expected = linkRows(file);
  const raw = new DatabaseSync(file);
  raw.exec('DROP TABLE product_links; PRAGMA user_version = 0');
  raw.close();

  const ro = openStore(file, { readOnly: true });
  assert.deepEqual(ro.linksFrom!(M, 10), []);
  assert.deepEqual(ro.linksTo!(G, 10), []);
  ro.close();

  openStore(file).close();
  assert.deepEqual(linkRows(file), expected);
  assert.deepEqual(dump(file), before);
  assert.deepEqual(rows(file, 'PRAGMA user_version'), [{ user_version: SCHEMA_VERSION }]);
  openStore(file).close();
  assert.deepEqual(linkRows(file), expected);
  assert.deepEqual(dump(file), before);
});

test('newer schema version refuses read-write open', () => {
  const file = tmp();
  openStore(file).close();
  const raw = new DatabaseSync(file);
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  raw.close();
  assert.throws(() => openStore(file), /database schema is newer than this program/);
  raw2(file);
  assert.throws(() => openStore(file), /database schema is newer/); // handle was closed, file still usable
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  assert.equal(fs.existsSync(file), false);
});

test('5000 CaptureEvents merge in linear time', () => {
  const st = openStore(tmp());
  const nodes = Array.from({ length: 5000 }, (_, i) => ({
    id: `capture:${i}`, type: 'CaptureEvent' as const,
    props: { capturedAt: T1, extractor: 'jsonld', record: rec({ gtin: '04006381333931', sku: `S${i}` }) as never },
  }));
  const ms = cpuMs(() => st.merge({ version: 1, capturedAt: T1, sourceUrl: 'https://shop.example.com/', nodes, edges: [] }));
  assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms of CPU`);
  assert.equal(st.linksTo!(G, 1000).length, 1000);
  st.close();
});
