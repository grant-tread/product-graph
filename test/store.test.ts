import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store/sqlite.ts';
import { ValidationError } from '../src/validate.ts';
import type { LocalGraph } from '../src/types.ts';

const T0 = '2026-10-01T10:00:00.000Z';
const T1 = '2026-11-01T10:00:00.000Z';
const T2 = '2026-11-15T10:00:00.000Z';
const P = 'product:gtin:04006381333931';

function graph(capturedAt: string, name: string, hash: string, extra: Record<string, string> = {}): LocalGraph {
  const offer = `offer:${hash}`;
  const cap = `capture:${hash}`;
  return {
    version: 1,
    capturedAt,
    sourceUrl: 'https://shop.example.com/p/lamp',
    nodes: [
      { id: P, type: 'Product', props: { name, ...extra } },
      { id: offer, type: 'Offer', props: { price: '49.99', priceCurrency: 'USD', observedAt: capturedAt } },
      { id: cap, type: 'CaptureEvent', props: { capturedAt, extractor: 'jsonld' } },
    ],
    edges: [
      { id: `${P}|offers|${offer}`, type: 'offers', from: P, to: offer },
      { id: `${cap}|observed|${P}`, type: 'observed', from: cap, to: P },
    ],
  };
}

function single(id: string, type: 'Product' | 'Brand' | 'Organization', name: string, at: string): LocalGraph {
  return {
    version: 1, capturedAt: at, sourceUrl: 'https://a.example.com/',
    nodes: [{ id, type, props: { name } }], edges: [],
  };
}

test('merge then getNode sets firstSeen = lastSeen = capturedAt', () => {
  const s = openStore(':memory:');
  const r = s.merge(graph(T1, 'Lamp', '0000000000000001'));
  assert.deepEqual(r, { nodesInserted: 3, nodesUpdated: 0, edgesInserted: 2 });
  const n = s.getNode(P);
  assert.equal(n?.props.name, 'Lamp');
  assert.equal(n?.firstSeen, T1);
  assert.equal(n?.lastSeen, T1);
  assert.equal(s.getNode('product:nope'), null);
  s.close();
});

test('merging the same graph twice is idempotent', () => {
  const s = openStore(':memory:');
  const g = graph(T1, 'Lamp', '0000000000000001');
  s.merge(g);
  const before = s.stats();
  const r = s.merge(g);
  assert.deepEqual(s.stats(), before);
  assert.equal(r.nodesInserted, 0);
  assert.equal(r.edgesInserted, 0);
  assert.equal(s.getNode(P)?.props.name, 'Lamp');
  s.close();
});

test('newer graph adds offer, newer props win; older graph never overwrites', () => {
  const s = openStore(':memory:');
  s.merge(graph(T1, 'Lamp', '0000000000000001', { sku: 'A' }));
  s.merge(graph(T2, 'Lamp v2', '0000000000000002'));
  assert.ok(s.getNode('offer:0000000000000001'));
  assert.ok(s.getNode('offer:0000000000000002'));
  let n = s.getNode(P)!;
  assert.equal(n.firstSeen, T1);
  assert.equal(n.lastSeen, T2);
  assert.equal(n.props.name, 'Lamp v2');
  assert.equal(n.props.sku, 'A');

  s.merge(graph(T0, 'Lamp old', '0000000000000003', { sku: 'OLD', mpn: 'M' }));
  n = s.getNode(P)!;
  assert.equal(n.props.name, 'Lamp v2');
  assert.equal(n.props.sku, 'A');
  assert.equal(n.props.mpn, 'M');
  assert.equal(n.firstSeen, T0);
  assert.equal(n.lastSeen, T2);
  s.close();
});

test('existing Offer node is never modified', () => {
  const s = openStore(':memory:');
  s.merge(graph(T1, 'Lamp', '0000000000000001'));
  const g = graph(T2, 'Lamp', '0000000000000001');
  const changed: LocalGraph = {
    ...g,
    nodes: g.nodes.map((n) => (n.type === 'Offer' ? { ...n, props: { ...n.props, price: '1.00' } } : n)),
  };
  const r = s.merge(changed);
  assert.equal(r.nodesUpdated, 1);
  const o = s.getNode('offer:0000000000000001')!;
  assert.equal(o.props.price, '49.99');
  assert.equal(o.firstSeen, T1);
  assert.equal(o.lastSeen, T1);
  s.close();
});

test('same id with different type throws and writes nothing', () => {
  // The validator ties id prefixes to types, so corrupt a stored row out of band.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-store-'));
  const file = path.join(dir, 'p.db');
  const s0 = openStore(file);
  s0.merge(single('org:x', 'Organization', 'X', T1));
  s0.close();
  const raw = new DatabaseSync(file);
  raw.prepare('UPDATE nodes SET type = ? WHERE id = ?').run('Brand', 'org:x');
  raw.close();
  const s = openStore(file);
  const bad: LocalGraph = {
    version: 1, capturedAt: T2, sourceUrl: 'https://a.example.com/',
    nodes: [
      { id: 'brand:fresh', type: 'Brand', props: { name: 'F' } },
      { id: 'org:x', type: 'Organization', props: { name: 'X2' } },
    ],
    edges: [],
  };
  assert.throws(() => s.merge(bad), ValidationError);
  assert.equal(s.stats().nodes, 1);
  assert.equal(s.getNode('brand:fresh'), null);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('invalid graph throws and writes nothing', () => {
  const s = openStore(':memory:');
  const g = graph(T1, 'Lamp', '0000000000000001');
  assert.throws(() => s.merge({ ...g, version: 2 } as unknown as LocalGraph), ValidationError);
  assert.deepEqual(s.stats(), { nodes: 0, edges: 0 });
  s.close();
});

test('findNodes: case-insensitive, literal %, ordering, limit, edges', () => {
  const s = openStore(':memory:');
  s.merge(single('product:sku:a:1', 'Product', 'Blue Lamp', T1));
  s.merge(single('product:sku:a:2', 'Product', '100% Cotton_Rug', T2));
  s.merge(single('product:sku:a:3', 'Product', 'Red lamp', T2));
  assert.deepEqual(s.findNodes({ text: 'LAMP' }).map((n) => n.id), ['product:sku:a:3', 'product:sku:a:1']);
  assert.deepEqual(s.findNodes({ text: '%' }).map((n) => n.id), ['product:sku:a:2']);
  assert.deepEqual(s.findNodes({ text: '_r' }).map((n) => n.id), ['product:sku:a:2']);
  assert.deepEqual(s.findNodes({ type: 'Product', limit: 1 }).map((n) => n.id), ['product:sku:a:2']);
  assert.equal(s.findNodes({ type: 'Brand' }).length, 0);
  s.merge(graph(T1, 'Lamp', '0000000000000001'));
  assert.equal(s.edgesFrom(P).length, 1);
  assert.equal(s.edgesFrom(P, 'brand').length, 0);
  assert.equal(s.edgesTo(P, 'observed')[0]?.from, 'capture:0000000000000001');
  s.close();
});

test('findNodes limit: default 20, clamped to 1..100, non-finite rejected', () => {
  const s = openStore(':memory:');
  for (let i = 0; i < 120; i++) {
    s.merge(single(`product:sku:a:${String(i).padStart(3, '0')}`, 'Product', `Item ${i}`, T1));
  }
  const n = (limit?: number): number => s.findNodes(limit === undefined ? {} : { limit }).length;
  assert.equal(n(), 20);
  assert.equal(n(0), 1);
  assert.equal(n(0.5), 1);
  assert.equal(n(-5), 1);
  assert.equal(n(7.9), 7);
  assert.equal(n(500), 100);
  assert.throws(() => s.findNodes({ limit: NaN }), ValidationError);
  assert.throws(() => s.findNodes({ limit: Infinity }), ValidationError);
  s.close();
});

test('data survives close and reopen of a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-store-'));
  const file = path.join(dir, 'p.db');
  const s = openStore(file);
  s.merge(graph(T1, 'Lamp', '0000000000000001'));
  s.close();
  const s2 = openStore(file);
  assert.equal(s2.getNode(P)?.props.name, 'Lamp');
  assert.deepEqual(s2.stats(), { nodes: 3, edges: 2 });
  s2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
