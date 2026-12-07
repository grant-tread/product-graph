import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EdgeType, FindQuery, GraphEdge, GraphReader, NodeType, StoredNode } from '../src/types.ts';
import { getProduct, searchProducts, priceHistory } from '../src/query.ts';

const T0 = '2026-11-01T00:00:00.000Z';
const node = (id: string, type: NodeType, props: StoredNode['props'], seen = T0, last = seen): StoredNode =>
  ({ id, type, props, firstSeen: seen, lastSeen: last });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Counted extends GraphReader { readonly calls: { linksTo: number; linksFrom: number } }

function reader(nodes: StoredNode[], edges: GraphEdge[], links: readonly (readonly [string, string])[]): Counted {
  const calls = { linksTo: 0, linksFrom: 0 };
  return {
    calls,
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
    linksFrom: (a, limit) => {
      calls.linksFrom += 1;
      return links.filter(([x]) => x === a).map(([, t]) => t).sort().slice(0, limit);
    },
    linksTo: (t, limit) => {
      calls.linksTo += 1;
      return links.filter(([, y]) => y === t).map(([a]) => a).sort().slice(0, limit);
    },
  };
}

const G = 'product:gtin:1';
const M = 'product:mpn:acme:x1';
const S = 'product:sku:shop.test:s1';
const offer = (id: string, price: string, at: string, extra = {}) =>
  node(id, 'Offer', { price, priceCurrency: 'USD', observedAt: at, ...extra });

const merged = () => reader(
  [
    node(G, 'Product', { name: 'Gtin Name', sku: 'GS', gtin: '1', url: 'https://a.test/g' }, '2026-11-02T00:00:00.000Z', '2026-11-05T00:00:00.000Z'),
    node(M, 'Product', { name: 'Mpn Name', description: 'from mpn', mpn: 'X1' }, '2026-11-01T00:00:00.000Z', '2026-11-09T00:00:00.000Z'),
    node('brand:acme', 'Brand', { name: 'Acme' }),
    node('category:l', 'Category', { name: 'Lamps' }),
    node('image:m', 'ImageObject', { url: 'https://a.test/m.jpg' }),
    node('org:amy', 'Organization', { name: 'Amy' }),
    node('org:zed', 'Organization', { name: 'Zed' }),
    offer('offer:g1', '10', '2026-11-02T00:00:00.000Z'),
    offer('offer:m1', '9', '2026-11-03T00:00:00.000Z'),
    offer('offer:m2', '8', '2026-11-04T00:00:00.000Z'),
  ],
  [
    edge(M, 'brand', 'brand:acme'),
    edge(M, 'category', 'category:l'),
    edge(M, 'image', 'image:m'),
    edge(G, 'offers', 'offer:g1'),
    edge(M, 'offers', 'offer:m1'),
    edge(M, 'offers', 'offer:m2'),
    edge('offer:g1', 'seller', 'org:amy'),
    edge('offer:m1', 'seller', 'org:zed'),
    edge('offer:m2', 'seller', 'org:amy'),
  ],
  [[M, G], [S, G]],
);

test('merged product is the same whichever member id is asked for', () => {
  const r = merged();
  const byG = getProduct(r, G)!;
  assert.deepEqual(getProduct(r, M), byG);
  assert.deepEqual(getProduct(r, S), byG); // S is not a node
  assert.equal(byG['@id'], G);
  assert.deepEqual(byG.offers.map((o) => o.seller?.name), ['Amy', 'Zed']);
});

test('one seller under two member nodes shows only its latest offer', () => {
  const p = getProduct(merged(), G)!;
  assert.deepEqual(p.offers.map((o) => o['@id']), ['offer:m2', 'offer:m1']);
});

test('fill rules: canonical first, else first member with a value', () => {
  const p = getProduct(merged(), G)!;
  assert.equal(p.name, 'Gtin Name');
  assert.equal(p.sku, 'GS');
  assert.equal(p.url, 'https://a.test/g');
  assert.equal(p.description, 'from mpn');
  assert.equal(p.mpn, 'X1');
  assert.deepEqual(p.brand, { '@type': 'Brand', name: 'Acme' });
  assert.equal(p.category, 'Lamps');
  assert.deepEqual(p.image, ['https://a.test/m.jpg']);
});

test('canonical image wins and images are never unioned', () => {
  const r = reader(
    [node(G, 'Product', { name: 'G' }), node(M, 'Product', { name: 'M' }),
      node('image:g', 'ImageObject', { url: 'https://a.test/g.jpg' }),
      node('image:m', 'ImageObject', { url: 'https://a.test/m.jpg' })],
    [edge(G, 'image', 'image:g'), edge(M, 'image', 'image:m')],
    [[M, G]],
  );
  assert.deepEqual(getProduct(r, M)!.image, ['https://a.test/g.jpg']);
});

test('firstSeen is the min and lastSeen the max over member nodes', () => {
  const p = getProduct(merged(), G)!;
  assert.equal(p.firstSeen, '2026-11-01T00:00:00.000Z');
  assert.equal(p.lastSeen, '2026-11-09T00:00:00.000Z');
});

test('alternateIds lists the other members in order and is omitted when empty', () => {
  assert.deepEqual(getProduct(merged(), M)!.alternateIds, [M, S]);
  const lone = reader([node(G, 'Product', { name: 'G' })], [], []);
  assert.equal('alternateIds' in getProduct(lone, G)!, false);
});

test('priceHistory is the union of member observations with exactly 7 keys', () => {
  const h = priceHistory(merged(), S);
  assert.deepEqual(h.map((o) => o.offerId), ['offer:g1', 'offer:m1', 'offer:m2']);
  assert.deepEqual(Object.keys(h[0]).sort(),
    ['availability', 'observedAt', 'offerId', 'price', 'priceCurrency', 'seller', 'url']);
  assert.deepEqual(priceHistory(merged(), 'product:nope'), []);
});

test('search with both members matching returns one product', () => {
  const r = searchProducts(merged(), 'name');
  assert.deepEqual(r.map((p) => p['@id']), [G]);
});

test('search hitting only the alias returns the canonical', () => {
  const r = searchProducts(merged(), 'mpn name');
  assert.deepEqual(r.map((p) => p['@id']), [G]);
  assert.equal(r[0].name, 'Gtin Name');
});

test('ambiguous mpn claimed by two GTINs gives three separate products', () => {
  const G2 = 'product:gtin:2';
  const r = reader(
    [node(G, 'Product', { name: 'P' }), node(G2, 'Product', { name: 'P' }), node(M, 'Product', { name: 'P' })],
    [], [[M, G], [M, G2]],
  );
  assert.deepEqual(searchProducts(r, 'p').map((p) => p['@id']).sort(), [G, G2, M].sort());
  const m = getProduct(r, M)!;
  assert.equal(m['@id'], M);
  assert.equal('alternateIds' in m, false);
  assert.equal('alternateIds' in getProduct(r, G)!, false);
});

test('100 hits resolving to one canonical with 200 members read one group', () => {
  const skus = Array.from({ length: 200 }, (_, i) => `product:sku:shop.test:s${String(i).padStart(3, '0')}`);
  const r = reader(
    [node(G, 'Product', { name: 'Widget canon' }, T0, '2026-10-01T00:00:00.000Z'),
      ...skus.map((id) => node(id, 'Product', { name: 'Widget alias' }))],
    [], skus.map((s) => [s, G] as const),
  );
  const out = searchProducts(r, 'widget', 100);
  assert.deepEqual(out.map((p) => p['@id']), [G]);
  assert.equal(out[0].alternateIds!.length, 200);
  assert.equal(r.calls.linksTo, 1);
});

const A = 'product:mpn:acme:a';
const B = 'product:mpn:acme:b';
const brandNodes = [node('brand:b1', 'Brand', { name: 'B1' }), node('brand:b2', 'Brand', { name: 'B2' })];

test('sku, gtin and url come from the canonical node only', () => {
  const r = reader(
    [node(G, 'Product', { name: 'G' }),
      node(M, 'Product', { name: 'M', sku: 'MS', gtin: '9', url: 'https://a.test/m' })],
    [], [[M, G]],
  );
  const p = getProduct(r, G)!;
  for (const key of ['sku', 'gtin', 'url']) assert.equal(key in p, false, key);
});

test('description and brand: canonical wins, else the first member in group order', () => {
  const nodes = [
    node(G, 'Product', { name: 'G', description: 'canon' }),
    node(A, 'Product', { name: 'A', description: 'da' }),
    node(B, 'Product', { name: 'B', description: 'db' }),
    ...brandNodes,
  ];
  const edges = [edge(A, 'brand', 'brand:b1'), edge(B, 'brand', 'brand:b2')];
  const p = getProduct(reader(nodes, edges, [[A, G], [B, G]]), G)!;
  assert.equal(p.description, 'canon');
  assert.deepEqual(p.brand, { '@type': 'Brand', name: 'B1' });

  const noDesc = [node(G, 'Product', { name: 'G' }), ...nodes.slice(1)];
  assert.equal(getProduct(reader(noDesc, edges, [[A, G], [B, G]]), G)!.description, 'da');
});

test('brand uses the first edge by edge id', () => {
  const r = reader(
    [node(G, 'Product', { name: 'G' }), ...brandNodes],
    [edge(G, 'brand', 'brand:b2'), edge(G, 'brand', 'brand:b1')], [],
  );
  assert.deepEqual(getProduct(r, G)!.brand, { '@type': 'Brand', name: 'B1' });
});

test('a group member that is not a Product node contributes nothing', () => {
  const r = reader(
    [node(G, 'Product', { name: 'G' }),
      node(M, 'Organization', { name: 'Org', description: 'nope' }, '2020-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z'),
      ...brandNodes, offer('offer:x', '1', '2026-11-02T00:00:00.000Z')],
    [edge(M, 'brand', 'brand:b1'), edge(M, 'offers', 'offer:x')], [[M, G]],
  );
  const p = getProduct(r, G)!;
  assert.equal('description' in p, false);
  assert.equal('brand' in p, false);
  assert.deepEqual(p.offers, []);
  assert.equal(p.firstSeen, T0);
  assert.equal(p.lastSeen, T0);
  assert.deepEqual(priceHistory(r, G), []);
});

test('a canonical id that is not a node means not found everywhere', () => {
  const r = reader(
    [node(M, 'Product', { name: 'Mpn only' }), offer('offer:x', '1', T0)],
    [edge(M, 'offers', 'offer:x')], [[M, G]],
  );
  assert.equal(getProduct(r, M), null);
  assert.deepEqual(priceHistory(r, M), []);
  assert.deepEqual(searchProducts(r, 'mpn'), []);
});
