import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EdgeType, FindQuery, GraphEdge, GraphReader, NodeType, StoredNode } from '../src/types.ts';
import { getProduct, searchProducts, priceHistory } from '../src/query.ts';

const node = (id: string, type: NodeType, props: StoredNode['props'], seen = '2026-11-01T00:00:00.000Z'): StoredNode =>
  ({ id, type, props, firstSeen: seen, lastSeen: seen });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function reader(nodes: StoredNode[], edges: GraphEdge[]): GraphReader {
  return {
    getNode: (id) => nodes.find((n) => n.id === id) ?? null,
    findNodes: (q: FindQuery) =>
      nodes
        .filter((n) => (!q.type || n.type === q.type) &&
          (!q.text || String(n.props.name ?? '').toLowerCase().includes(q.text.toLowerCase())))
        .sort((a, b) => cmp(b.lastSeen, a.lastSeen) || cmp(a.id, b.id))
        .slice(0, Math.min(100, Math.max(1, q.limit ?? 20))),
    edgesFrom: (id, t) => edges.filter((e) => e.from === id && (!t || e.type === t)).sort((a, b) => cmp(a.id, b.id)),
    edgesTo: (id, t) => edges.filter((e) => e.to === id && (!t || e.type === t)).sort((a, b) => cmp(a.id, b.id)),
    stats: () => ({ nodes: nodes.length, edges: edges.length }),
  };
}

const offer = (id: string, price: string, at: string, extra = {}) =>
  node(id, 'Offer', { price, priceCurrency: 'USD', observedAt: at, ...extra });

const full = reader(
  [
    node('product:gtin:1', 'Product', { name: 'Desk Lamp', sku: 'L1', url: 'https://a.test/lamp' }),
    { ...node('product:gtin:2', 'Product', { name: 'Bare' }), lastSeen: '2026-12-01T00:00:00.000Z' },
    node('brand:acme', 'Brand', { name: 'Acme' }),
    node('category:l', 'Category', { name: 'Lighting > Table Lamps' }),
    node('image:b', 'ImageObject', { url: 'https://a.test/b.jpg' }),
    node('image:a', 'ImageObject', { url: 'https://a.test/a.jpg' }),
    node('org:zed', 'Organization', { name: 'Zed' }),
    node('org:amy', 'Organization', { name: 'Amy' }),
    offer('offer:1', '10.00', '2026-11-01T00:00:00.000Z', { availability: 'InStock' }),
    offer('offer:2', '9.00', '2026-11-15T00:00:00.000Z', { url: 'https://a.test/o2' }),
    offer('offer:3', '12.00', '2026-11-10T00:00:00.000Z'),
  ],
  [
    edge('product:gtin:1', 'brand', 'brand:acme'),
    edge('product:gtin:1', 'category', 'category:l'),
    edge('product:gtin:1', 'image', 'image:b'),
    edge('product:gtin:1', 'image', 'image:a'),
    edge('product:gtin:1', 'offers', 'offer:1'),
    edge('product:gtin:1', 'offers', 'offer:2'),
    edge('product:gtin:1', 'offers', 'offer:3'),
    edge('offer:1', 'seller', 'org:zed'),
    edge('offer:2', 'seller', 'org:zed'),
    edge('offer:3', 'seller', 'org:amy'),
  ],
);

test('getProduct shows latest offer per seller, sorted by seller name', () => {
  const p = getProduct(full, 'product:gtin:1')!;
  assert.deepEqual(p.offers.map((o) => o['@id']), ['offer:3', 'offer:2']);
  assert.equal(p.offers[1].price, '9.00');
  assert.equal(p.offers[1].url, 'https://a.test/o2');
  assert.deepEqual(p.offers[1].seller, { '@type': 'Organization', name: 'Zed' });
  assert.equal(p.offers[0].availability, undefined);
});

test('getProduct maps brand, category, images (edge id order), availability URL', () => {
  const p = getProduct(full, 'product:gtin:1')!;
  assert.equal(p['@context'], 'https://schema.org');
  assert.deepEqual(p.brand, { '@type': 'Brand', name: 'Acme' });
  assert.equal(p.category, 'Lighting > Table Lamps');
  assert.deepEqual(p.image, ['https://a.test/a.jpg', 'https://a.test/b.jpg']);
  assert.equal(p.sku, 'L1');
  assert.equal(p.lastSeen, '2026-11-01T00:00:00.000Z');
  const single = getProduct(reader(
    [node('product:x', 'Product', { name: 'X' }), offer('offer:o', '1', '2026-11-01T00:00:00.000Z', { availability: 'InStock' })],
    [edge('product:x', 'offers', 'offer:o')]), 'product:x')!;
  assert.equal(single.offers[0].availability, 'https://schema.org/InStock');
});

test('priceHistory lists every observation in order', () => {
  const h = priceHistory(full, 'product:gtin:1');
  assert.deepEqual(h.map((o) => o.offerId), ['offer:1', 'offer:3', 'offer:2']);
  assert.deepEqual(h[0], {
    offerId: 'offer:1', observedAt: '2026-11-01T00:00:00.000Z', price: '10.00', priceCurrency: 'USD',
    availability: 'InStock', seller: 'Zed', url: null,
  });
  assert.equal(h[1].seller, 'Amy');
});

test('bare product has no optional keys and offers []', () => {
  const p = getProduct(full, 'product:gtin:2')!;
  assert.deepEqual(Object.keys(p).sort(),
    ['@context', '@id', '@type', 'firstSeen', 'lastSeen', 'name', 'offers']);
  assert.deepEqual(p.offers, []);
  assert.deepEqual(priceHistory(full, 'product:gtin:2'), []);
});

test('unknown id or non-Product -> null and []', () => {
  assert.equal(getProduct(full, 'product:nope'), null);
  assert.equal(getProduct(full, 'brand:acme'), null);
  assert.deepEqual(priceHistory(full, 'product:nope'), []);
});

test('searchProducts returns SchemaOrgProduct objects', () => {
  const r = searchProducts(full, 'lamp');
  assert.equal(r.length, 1);
  assert.equal(r[0]['@type'], 'Product');
  assert.equal(r[0].offers.length, 2);
  assert.deepEqual(searchProducts(full, '').map((p) => p['@id']), ['product:gtin:2', 'product:gtin:1']);
  assert.equal(searchProducts(full, '', 1).length, 1);
});
