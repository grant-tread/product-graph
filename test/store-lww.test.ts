import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store/sqlite.ts';
import { buildLocalGraph } from '../src/graph/build.ts';
import type { LocalGraph, ProductRecord } from '../src/types.ts';

const P = 'product:gtin:04006381333931';
const T0 = '2026-10-01T10:00:00.000Z';
const T1 = '2026-11-01T10:00:00.000Z';
const T2 = '2026-11-08T10:00:00.000Z';
const T3 = '2026-11-15T10:00:00.000Z';
const T4 = '2026-11-22T10:00:00.000Z';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-lww-')), 'db.sqlite');
const rows = (file: string, sql: string): unknown[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return JSON.parse(JSON.stringify(db.prepare(sql).all())); } finally { db.close(); }
};
const nodeRow = (file: string, id = P) =>
  rows(file, `SELECT props, prop_times, first_seen, last_seen FROM nodes WHERE id = '${id}'`)[0] as
    { props: string; prop_times: string | null; first_seen: string; last_seen: string };

const product = (capturedAt: string, props: Record<string, string>): LocalGraph => ({
  version: 1, capturedAt, sourceUrl: 'https://shop.example.com/p/lamp',
  nodes: [{ id: P, type: 'Product', props }], edges: [],
});

const permutations = <T>(xs: readonly T[]): T[][] =>
  xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

/** Merges the graphs in order into a fresh file store and returns the Product row as stored. */
function mergeAll(graphs: readonly LocalGraph[]) {
  const file = tmp();
  const st = openStore(file);
  for (const g of graphs) st.merge(g);
  st.close();
  return nodeRow(file);
}

test('three distinct times give the same row in all 6 orders', () => {
  const A = product(T1, { name: 'a', description: 'x' });
  const B = product(T3, { name: 'b' });
  const C = product(T2, { name: 'c', description: 'y' });
  const results = permutations([A, B, C]).map(mergeAll);
  assert.equal(results.length, 6);
  for (const r of results) {
    assert.deepEqual(JSON.parse(r.props), { name: 'b', description: 'y' });
    assert.deepEqual(r, results[0]);
  }
  assert.equal(results[0].prop_times, JSON.stringify({ description: T2, name: T3 }));
  assert.equal(results[0].first_seen, T1);
  assert.equal(results[0].last_seen, T3);
});

test('equal capturedAt is broken by value in either order', () => {
  const e1 = product(T1, { name: 'e1' });
  const e2 = product(T1, { name: 'e2' });
  assert.deepEqual(JSON.parse(mergeAll([e1, e2]).props), { name: 'e2' });
  assert.deepEqual(JSON.parse(mergeAll([e2, e1]).props), { name: 'e2' });

  const three = [e1, e2, product(T1, { name: 'e0' })];
  const results = permutations(three).map(mergeAll);
  for (const r of results) assert.deepEqual(r, results[0]);
  assert.deepEqual(JSON.parse(results[0].props), { name: 'e2' });
});

test('merging the same graph twice changes nothing', () => {
  const file = tmp();
  const st = openStore(file);
  const g = product(T2, { name: 'Lamp', description: 'd' });
  st.merge(g);
  const once = nodeRow(file);
  st.merge(g);
  st.close();
  assert.deepEqual(nodeRow(file), once);
});

test('an older graph adds a missing key and does not overwrite a newer one', () => {
  const r = mergeAll([product(T2, { name: 'new' }), product(T1, { name: 'old', description: 'd' })]);
  assert.deepEqual(JSON.parse(r.props), { name: 'new', description: 'd' });
  assert.equal(r.props, JSON.stringify({ description: 'd', name: 'new' }));
  assert.equal(r.prop_times, JSON.stringify({ description: T1, name: T2 }));
  assert.equal(r.first_seen, T1);
  assert.equal(r.last_seen, T2);
});

const V1_SQL = `
CREATE TABLE nodes (id TEXT PRIMARY KEY, type TEXT NOT NULL, props TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE edges (id TEXT PRIMARY KEY, type TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE product_links (alias_id TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (alias_id, target_id)) WITHOUT ROWID;
PRAGMA user_version = 1;
`;

test('a version 1 database is read as is and migrated in place', () => {
  const file = tmp();
  const raw = new DatabaseSync(file);
  raw.exec(V1_SQL);
  raw.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?)').run(P, 'Product', JSON.stringify({ name: 'old' }), T1, T3);
  raw.close();

  const ro = openStore(file, { readOnly: true });
  assert.deepEqual(ro.getNode(P), { id: P, type: 'Product', props: { name: 'old' }, firstSeen: T1, lastSeen: T3 });
  ro.close();

  openStore(file).close();
  assert.deepEqual(rows(file, 'PRAGMA user_version'), [{ user_version: 2 }]);
  assert.deepEqual(nodeRow(file), { props: JSON.stringify({ name: 'old' }), prop_times: null, first_seen: T1, last_seen: T3 });

  const st = openStore(file);
  st.merge(product(T2, { name: 'older' }));
  assert.equal(JSON.parse(nodeRow(file).props).name, 'old');
  st.merge(product(T4, { name: 'newer' }));
  st.close();
  const r = nodeRow(file);
  assert.equal(JSON.parse(r.props).name, 'newer');
  assert.equal(r.prop_times, JSON.stringify({ name: T4 }));
  assert.equal(r.first_seen, T1);
  assert.equal(r.last_seen, T4);
});

test('Offer and CaptureEvent rows have no prop_times and are never updated', () => {
  const file = tmp();
  const st = openStore(file);
  const g = (at: string, price: string): LocalGraph => ({
    version: 1, capturedAt: at, sourceUrl: 'https://shop.example.com/p/lamp',
    nodes: [
      { id: 'offer:1', type: 'Offer', props: { price, priceCurrency: 'USD', observedAt: at } },
      { id: 'capture:1', type: 'CaptureEvent', props: { capturedAt: at, extractor: 'jsonld' } },
    ],
    edges: [],
  });
  st.merge(g(T1, '1.00'));
  const before = rows(file, "SELECT * FROM nodes WHERE id IN ('offer:1', 'capture:1') ORDER BY id");
  st.merge(g(T3, '2.00'));
  st.close();
  assert.deepEqual(rows(file, "SELECT * FROM nodes WHERE id IN ('offer:1', 'capture:1') ORDER BY id"), before);
  for (const r of before as { prop_times: unknown }[]) assert.equal(r.prop_times, null);
  assert.equal(before.length, 2);
});

test('user_version 3 refuses a read-write open', () => {
  const file = tmp();
  openStore(file).close();
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version = 3');
  raw.close();
  assert.throws(() => openStore(file), /database schema is newer than this program/);
});

test('merge on a read-only store throws', () => {
  const file = tmp();
  openStore(file).close();
  const ro = openStore(file, { readOnly: true });
  try {
    assert.throws(() => ro.merge(product(T1, { name: 'x' })), /readonly database/);
  } finally {
    ro.close();
  }
});

test('a "__proto__" prop key is kept as data in props and prop_times', () => {
  const file = tmp();
  const st = openStore(file);
  const at = (t: string, json: string): LocalGraph =>
    ({ ...product(t, {}), nodes: [{ id: P, type: 'Product', props: JSON.parse(json) }] });
  st.merge(at(T1, '{"__proto__":"zz","name":"a"}'));
  st.merge(at(T2, '{"__proto__":"yy","name":"b"}'));
  st.merge(at(T0, '{"__proto__":"aa","name":"c"}'));
  const node = st.getNode(P);
  st.close();
  const r = nodeRow(file);
  const props = JSON.parse(r.props);
  const times = JSON.parse(r.prop_times!);
  assert.ok(Object.hasOwn(props, '__proto__'));
  assert.equal(props.__proto__, 'yy');
  assert.equal(props.name, 'b');
  assert.ok(Object.hasOwn(times, '__proto__'));
  assert.equal(times.__proto__, T2);
  assert.equal(Object.getPrototypeOf(props), Object.prototype);
  assert.equal(Object.getPrototypeOf(node!.props), Object.prototype);
});

test('a version 1 database is migrated without backfilling links', () => {
  const file = tmp();
  const record: ProductRecord = {
    name: 'Lamp', description: null, sku: 'AUR-1', gtin: '04006381333931', mpn: 'ATL-100', brand: 'Lumina',
    category: [], images: [], offers: [],
    source: { url: 'https://shop.example.com/p/lamp', capturedAt: T1, extractor: 'jsonld' },
  };
  const cap = buildLocalGraph(record).nodes.find((n) => n.type === 'CaptureEvent')!;
  // The same record does yield links in a fresh store, so an empty table below means no backfill ran.
  const probe = openStore(':memory:');
  probe.merge(buildLocalGraph(record));
  assert.ok(probe.linksTo!(P, 10).length > 0);
  probe.close();

  const raw = new DatabaseSync(file);
  raw.exec(V1_SQL);
  raw.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?)').run(cap.id, cap.type, JSON.stringify(cap.props), T1, T1);
  raw.close();

  openStore(file).close();
  assert.deepEqual(rows(file, 'PRAGMA user_version'), [{ user_version: 2 }]);
  assert.deepEqual(rows(file, 'SELECT * FROM product_links'), []);
});

test('a key missing from a non-NULL prop_times counts as written at last_seen', () => {
  const file = tmp();
  openStore(file).close();
  const raw = new DatabaseSync(file);
  raw.prepare('INSERT INTO nodes (id, type, props, first_seen, last_seen, prop_times) VALUES (?, ?, ?, ?, ?, ?)')
    .run(P, 'Product', JSON.stringify({ a: '1', b: 'old' }), T1, T3, JSON.stringify({ a: T1 }));
  raw.close();

  const st = openStore(file);
  st.merge(product(T2, { b: 'new' }));
  st.close();
  const r = nodeRow(file);
  assert.deepEqual(JSON.parse(r.props), { a: '1', b: 'old' });
  assert.deepEqual(JSON.parse(r.prop_times!), { a: T1, b: T3 });
});
