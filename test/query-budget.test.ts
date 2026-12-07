import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EdgeType, FindQuery, GraphEdge, GraphReader, NodeType, StoredNode } from '../src/types.ts';
import { MAX_SEARCH_READS, searchProducts, searchProductsWithin } from '../src/query.ts';

const T = '2026-11-01T00:00:00.000Z';
const node = (id: string, type: NodeType, props: StoredNode['props']): StoredNode =>
  ({ id, type, props, firstSeen: T, lastSeen: T });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function fixture(n: number, prefix = 'product:gtin:') {
  const nodes: StoredNode[] = [];
  const edges: GraphEdge[] = [];
  for (let i = 0; i < n; i++) {
    const id = `${prefix}${String(i).padStart(4, '0')}`;
    nodes.push(node(id, 'Product', { name: `Lamp ${i}` }));
    nodes.push(node(`offer:${i}`, 'Offer', { price: '1.00', priceCurrency: 'USD', observedAt: T }));
    edges.push(edge(id, 'offers', `offer:${i}`));
  }
  return { nodes, edges };
}

function counting(n: number, opts: { links?: boolean; fail?: boolean; prefix?: string } = {}) {
  const { nodes, edges } = fixture(n, opts.prefix);
  const byId = new Map(nodes.map((x) => [x.id, x]));
  const from = new Map<string, GraphEdge[]>();
  const to = new Map<string, GraphEdge[]>();
  for (const e of edges) {
    from.set(e.from, [...(from.get(e.from) ?? []), e]);
    to.set(e.to, [...(to.get(e.to) ?? []), e]);
  }
  const calls = { n: 0 };
  const hit = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
    calls.n += 1;
    if (opts.fail && calls.n > 3) throw new Error('boom');
    return f(...a);
  };
  const r: GraphReader = {
    getNode: hit((id: string) => byId.get(id) ?? null),
    findNodes: hit((q: FindQuery) =>
      nodes.filter((x) => x.type === q.type && String(x.props.name ?? '').includes(q.text ?? ''))
        .sort((a, b) => cmp(a.id, b.id)).slice(0, q.limit ?? 20)),
    edgesFrom: hit((id: string, t?: EdgeType) => (from.get(id) ?? []).filter((e) => !t || e.type === t)),
    edgesTo: hit((id: string, t?: EdgeType) => (to.get(id) ?? []).filter((e) => !t || e.type === t)),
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

const MPN = 'product:mpn:acme:';

test('reader without link methods handles an mpn id', () => {
  const { r } = counting(1, { prefix: MPN });
  const res = searchProductsWithin(r, 'Lamp', 5, 1000);
  assert.equal(res.products.length, 1);
  assert.equal(res.truncated, false);
});

test('link calls are counted against the budget', () => {
  const { r, calls } = counting(100, { links: true, prefix: MPN });
  const res = searchProductsWithin(r, 'Lamp', 100, 500);
  assert.ok(calls.n <= 500);
  assert.equal(res.truncated, true);
});

test('searchProducts is unbudgeted and the default budget is 20_000', () => {
  const n = 3000;
  const { r, calls } = counting(n);
  assert.equal(MAX_SEARCH_READS, 20_000);
  assert.equal(searchProducts(r, 'Lamp', n).length, n);
  assert.ok(calls.n > MAX_SEARCH_READS);
  const res = searchProductsWithin(r, 'Lamp', n);
  assert.equal(res.truncated, true);
  assert.ok(res.products.length < n);
});

test('default limit is 20', () => {
  const { r } = counting(25);
  assert.equal(searchProductsWithin(r, 'Lamp').products.length, 20);
  assert.equal(searchProducts(r, 'Lamp').length, 20);
});
