import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EdgeType, GraphEdge, GraphReader, NodeType, StoredNode } from '../src/types.ts';
import { observationsOf } from '../src/observations.ts';

const node = (id: string, type: NodeType, props: StoredNode['props']): StoredNode =>
  ({ id, type, props, firstSeen: '2026-11-01T00:00:00.000Z', lastSeen: '2026-11-01T00:00:00.000Z' });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function reader(nodes: StoredNode[], edges: GraphEdge[]): GraphReader {
  return {
    getNode: (id) => nodes.find((n) => n.id === id) ?? null,
    findNodes: () => [],
    edgesFrom: (id, t) => edges.filter((e) => e.from === id && (!t || e.type === t)).sort((a, b) => cmp(a.id, b.id)),
    edgesTo: (id, t) => edges.filter((e) => e.to === id && (!t || e.type === t)).sort((a, b) => cmp(a.id, b.id)),
    stats: () => ({ nodes: nodes.length, edges: edges.length }),
  };
}

const offer = (id: string, at: string, extra = {}) =>
  node(id, 'Offer', { price: '5.00', priceCurrency: 'USD', observedAt: at, ...extra });

const r = reader(
  [
    node('product:gtin:1', 'Product', {}), node('product:sku:1', 'Product', {}),
    node('org:amy', 'Organization', { name: 'Amy' }), node('org:nameless', 'Organization', {}),
    offer('offer:a', '2026-11-02T00:00:00.000Z', { availability: 'InStock', url: 'https://a.test/a' }),
    offer('offer:b', '2026-11-01T00:00:00.000Z'),
    offer('offer:c', '2026-11-01T00:00:00.000Z'),
    node('offer:weird', 'Offer', { price: 5, priceCurrency: null, observedAt: 7, availability: {}, url: 1 }),
    node('brand:x', 'Brand', {}),
  ],
  [
    edge('product:gtin:1', 'offers', 'offer:a'), edge('product:gtin:1', 'offers', 'offer:c'),
    edge('product:sku:1', 'offers', 'offer:b'), edge('product:sku:1', 'offers', 'offer:c'),
    edge('product:sku:1', 'offers', 'offer:missing'), edge('product:sku:1', 'offers', 'brand:x'),
    edge('product:sku:1', 'offers', 'offer:weird'),
    edge('offer:a', 'seller', 'org:aaa-gone'), edge('offer:a', 'seller', 'org:amy'),
    edge('offer:b', 'seller', 'org:nameless'),
  ],
);

test('merges two products, sorts by observedAt then offerId, dedupes with first productId', () => {
  const obs = observationsOf(r, ['product:gtin:1', 'product:sku:1']);
  assert.deepEqual(obs.map((o) => [o.offerId, o.productId]), [
    ['offer:weird', 'product:sku:1'], // observedAt '' sorts first
    ['offer:b', 'product:sku:1'],
    ['offer:c', 'product:gtin:1'],
    ['offer:a', 'product:gtin:1'],
  ]);
});

test('seller is the first existing seller target; missing seller or name is null', () => {
  const all = observationsOf(r, ['product:gtin:1', 'product:sku:1']);
  const get = (id: string) => all.find((o) => o.offerId === id)!;
  assert.deepEqual([get('offer:a').sellerId, get('offer:a').seller], ['org:amy', 'Amy']);
  assert.deepEqual([get('offer:b').sellerId, get('offer:b').seller], ['org:nameless', null]);
  assert.deepEqual([get('offer:c').sellerId, get('offer:c').seller], [null, null]);
});

test('non-string props become defaults; dangling and non-Offer targets are skipped', () => {
  const obs = observationsOf(r, ['product:sku:1']);
  assert.deepEqual(obs.map((o) => o.offerId), ['offer:weird', 'offer:b', 'offer:c']);
  const w = obs[0]!;
  assert.deepEqual([w.price, w.priceCurrency, w.observedAt, w.availability, w.url], ['', '', '', null, null]);
});

test('empty and unknown ids yield nothing', () => {
  assert.deepEqual(observationsOf(r, []), []);
  assert.deepEqual(observationsOf(r, ['product:nope']), []);
});
