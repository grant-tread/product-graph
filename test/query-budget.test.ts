import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EdgeType, FindQuery, GraphEdge, GraphReader, NodeType, StoredNode } from '../src/types.ts';
import { MAX_SEARCH_READS, searchProducts, searchProductsWithin } from '../src/query.ts';

const T = '2026-11-01T00:00:00.000Z';
const node = (id: string, type: NodeType, props: StoredNode['props']): StoredNode =>
  ({ id, type, props, firstSeen: T, lastSeen: T });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function fixture(n: number) {
  const nodes: StoredNode[] = [];
  const edges: GraphEdge[] = [];
  for (let i = 0; i < n; i++) {
    const id = `product:gtin:${String(i).padStart(3, '0')}`;
    nodes.push(node(id, 'Product', { name: `Lamp ${i}` }));
    nodes.push(node(`offer:${i}`, 'Offer', { price: '1.00', priceCurrency: 'USD', observedAt: T }));
    edges.push(edge(id, 'offers', `offer:${i}`));
  }
  return { nodes, edges };
}

function counting(n: number, opts: { links?: boolean; fail?: boolean } = {}) {
  const { nodes, edges } = fixture(n);
  const calls = { n: 0 };
  const hit = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
    calls.n += 1;
    if (opts.fail && calls.n > 3) throw new Error('boom');
    return f(...a);
  };
  const r: GraphReader = {
    getNode: hit((id: string) => nodes.find((x) => x.id === id) ?? null),
    findNodes: hit((q: FindQuery) =>
      nodes.filter((x) => x.type === q.type && String(x.props.name ?? '').includes(q.text ?? ''))
        .sort((a, b) => cmp(a.id, b.id)).slice(0, q.limit ?? 20)),
    edgesFrom: hit((id: string, t?: EdgeType) => edges.filter((e) => e.from === id && (!t || e.type === t))),
    edgesTo: hit((id: string, t?: EdgeType) => edges.filter((e) => e.to === id && (!t || e.type === t))),
    stats: hit(() => ({ nodes: nodes.length, edges: edges.length })),
    ...(opts.links && {
      linksFrom: hit((_id: string, _n: number) => [] as readonly string[]),
      linksTo: hit((_id: string, _n: number) => [] as readonly string[]),
    }),
  };
  return { r, calls };
}

test('budget caps inner calls and returns a prefix of the unbudgeted result', () => {
  const { r, calls } = counting(100);
  const all = searchProducts(r, 'Lamp', 100);
  assert.equal(all.length, 100);
  calls.n = 0;
  const res = searchProductsWithin(r, 'Lamp', 100, 500);
  assert.ok(calls.n <= 500);
  assert.equal(res.truncated, true);
  assert.ok(res.products.length > 0 && res.products.length < 100);
  assert.deepEqual(res.products, all.slice(0, res.products.length));
});

test('Infinity budget equals searchProducts and is not truncated', () => {
  const { r } = counting(30);
  const res = searchProductsWithin(r, 'Lamp', 30, Infinity);
  assert.equal(res.truncated, false);
  assert.deepEqual(res.products, searchProducts(r, 'Lamp', 30));
});

test('zero budget returns nothing and touches nothing', () => {
  const { r, calls } = counting(5);
  assert.deepEqual(searchProductsWithin(r, 'Lamp', 5, 0), { products: [], truncated: true });
  assert.equal(calls.n, 0);
});

test('a budget running out mid-product drops that product', () => {
  const { r, calls } = counting(10);
  const full = searchProductsWithin(r, 'Lamp', 1, Infinity);
  calls.n = 0;
  searchProductsWithin(r, 'Lamp', 1, Infinity);
  const needed = calls.n; // everything one product costs, including findNodes
  assert.deepEqual(searchProductsWithin(r, 'Lamp', 1, needed - 1), { products: [], truncated: true });
  assert.deepEqual(searchProductsWithin(r, 'Lamp', 1, needed), { products: full.products, truncated: false });
});

test('reader without link methods works; with them they are counted', () => {
  const plain = counting(3);
  assert.equal(searchProductsWithin(plain.r, 'Lamp', 3).products.length, 3);
  const linked = counting(3, { links: true });
  assert.equal(searchProductsWithin(linked.r, 'Lamp', 3, 1000).products.length, 3);
  assert.ok(linked.calls.n <= 1000);
});

test('non-sentinel reader errors propagate', () => {
  const { r } = counting(5, { fail: true });
  assert.throws(() => searchProductsWithin(r, 'Lamp', 5), /boom/);
});

test('default budget on a small graph is not truncated', () => {
  const { r } = counting(5);
  assert.equal(MAX_SEARCH_READS, 20_000);
  assert.equal(searchProductsWithin(r, 'Lamp').truncated, false);
});
