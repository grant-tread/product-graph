import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EdgeType, GraphEdge, GraphReader, NodeType, StoredNode } from '../src/types.ts';
import { compareOffers, MAX_OFFERS_PER_CURRENCY } from '../src/compare.ts';

const node = (id: string, type: NodeType, props: StoredNode['props']): StoredNode =>
  ({ id, type, props, firstSeen: '2026-11-01T00:00:00.000Z', lastSeen: '2026-11-01T00:00:00.000Z' });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const G = 'product:gtin:111';
const M = 'product:mpn:acme:x1';
const S = 'product:sku:shop.test:x1';

interface Fixture { nodes: StoredNode[]; edges: GraphEdge[]; links: [string, string][] }
const fixture = (): Fixture => ({
  nodes: [node(G, 'Product', { name: 'Widget' }), node(M, 'Product', { name: 'Widget mpn' })],
  edges: [],
  links: [[M, G], [S, G]],
});

/** Adds an offer (and optionally its seller org) hanging on `on`. */
function addOffer(f: Fixture, on: string, id: string, seller: string | null, props: Record<string, unknown>): void {
  f.nodes.push(node(id, 'Offer', props as StoredNode['props']));
  f.edges.push(edge(on, 'offers', id));
  if (seller === null) return;
  const org = `org:${seller}`;
  if (!f.nodes.some((n) => n.id === org)) f.nodes.push(node(org, 'Organization', { name: seller }));
  f.edges.push(edge(id, 'seller', org));
}
const o = (price: string, at: string, cur = 'USD') => ({ price, priceCurrency: cur, observedAt: at });

function reader(f: Fixture): GraphReader {
  return {
    getNode: (id) => f.nodes.find((n) => n.id === id) ?? null,
    findNodes: () => [],
    edgesFrom: (id, t) => f.edges.filter((e) => e.from === id && (!t || e.type === t)).sort((a, b) => cmp(a.id, b.id)),
    edgesTo: (id, t) => f.edges.filter((e) => e.to === id && (!t || e.type === t)).sort((a, b) => cmp(a.id, b.id)),
    stats: () => ({ nodes: f.nodes.length, edges: f.edges.length }),
    linksFrom: (a, n) => f.links.filter(([x]) => x === a).map(([, t]) => t).sort(cmp).slice(0, n),
    linksTo: (t, n) => f.links.filter(([, y]) => y === t).map(([x]) => x).sort(cmp).slice(0, n),
  };
}

const T1 = '2026-11-01T00:00:00.000Z';
const T2 = '2026-11-02T00:00:00.000Z';
const compare = (f: Fixture, id = G) => compareOffers(reader(f), id);
const prices = (f: Fixture, cur = 'USD') =>
  compare(f)!.currencies.find((c) => c.priceCurrency === cur)!.offers.map((x) => `${x.seller}:${x.price}`);

test('two shops under different keys, USD: cheapest first', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', o('20.00', T1));
  addOffer(f, M, 'offer:2', 'Bob', o('15.00', T1));
  const r = compare(f)!;
  assert.equal(r.productId, G);
  assert.equal(r.name, 'Widget');
  assert.deepEqual(r.alternateIds, [M, S]);
  assert.equal(r.truncated, false);
  assert.deepEqual(prices(f), ['Bob:15.00', 'Amy:20.00']);
  assert.deepEqual(Object.keys(r.currencies[0].offers[0]),
    ['offerId', 'seller', 'price', 'priceCurrency', 'availability', 'url', 'capturedAt']);
});

test('USD and EUR are never mixed or reordered across each other', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', o('900.00', T1, 'USD'));
  addOffer(f, G, 'offer:2', 'Bob', o('1.00', T1, 'EUR'));
  const r = compare(f)!;
  assert.deepEqual(r.currencies.map((c) => c.priceCurrency), ['EUR', 'USD']);
  assert.deepEqual(r.currencies.map((c) => c.offers.length), [1, 1]);
});

test("a seller's older, cheaper offer is not shown", () => {
  const f = fixture();
  addOffer(f, G, 'offer:old', 'Amy', o('5.00', T1));
  addOffer(f, G, 'offer:new', 'Amy', o('9.00', T2));
  assert.deepEqual(prices(f), ['Amy:9.00']);
});

test('one capture, one currency: cheaper wins; two currencies: one per currency', () => {
  const f = fixture();
  addOffer(f, G, 'offer:a', 'Amy', o('9.00', T1));
  addOffer(f, G, 'offer:b', 'Amy', o('7.00', T1));
  assert.deepEqual(prices(f), ['Amy:7.00']);
  addOffer(f, G, 'offer:c', 'Amy', o('6.00', T1, 'EUR'));
  assert.deepEqual(compare(f)!.currencies.map((c) => c.offers.length), [1, 1]);
});

test("a seller's stale EUR offer disappears once a newer USD-only capture exists", () => {
  const f = fixture();
  addOffer(f, G, 'offer:eur', 'Amy', o('6.00', T1, 'EUR'));
  addOffer(f, G, 'offer:usd', 'Amy', o('7.00', T2));
  assert.deepEqual(compare(f)!.currencies.map((c) => c.priceCurrency), ['USD']);
});

test('"9.99" sorts before "10.00"', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', o('10.00', T1));
  addOffer(f, G, 'offer:2', 'Bob', o('9.99', T1));
  assert.deepEqual(prices(f), ['Bob:9.99', 'Amy:10.00']);
});

test('invalid price, currency or observedAt is skipped', () => {
  const f = fixture();
  addOffer(f, G, 'offer:p', 'Amy', o('1,5', T1));
  addOffer(f, G, 'offer:c', 'Bob', o('1.00', T1, 'usd'));
  addOffer(f, G, 'offer:t', 'Cy', o('1.00', ''));
  addOffer(f, G, 'offer:ok', 'Dee', o('2.00', T1));
  assert.deepEqual(prices(f), ['Dee:2.00']);
});

test("an invalid newer observation does not hide a seller's valid older one", () => {
  const f = fixture();
  addOffer(f, G, 'offer:ok', 'Amy', o('2.00', T1));
  addOffer(f, G, 'offer:bad', 'Amy', o('x', T2));
  assert.deepEqual(prices(f), ['Amy:2.00']);
});

test('null seller sorts last; ties are stable by offerId', () => {
  const f = fixture();
  addOffer(f, G, 'offer:a', null, o('5.00', T1));
  addOffer(f, G, 'offer:c', 'Zed', o('5.00', T1));
  addOffer(f, G, 'offer:b', 'Amy', o('5.00', T1));
  addOffer(f, G, 'offer:d', 'Amy2', o('5.00', T1));
  const offers = compare(f)!.currencies[0].offers;
  assert.deepEqual(offers.map((x) => x.offerId), ['offer:b', 'offer:d', 'offer:c', 'offer:a']);
  assert.equal(offers[3].seller, null);
});

test('same seller, equal price: lowest offerId kept', () => {
  const f = fixture();
  addOffer(f, G, 'offer:b', 'Amy', o('5.00', T1));
  addOffer(f, G, 'offer:a', 'Amy', o('5.0', T1));
  assert.deepEqual(compare(f)!.currencies[0].offers.map((x) => x.offerId), ['offer:a']);
});

test('150 sellers in one currency gives 100 and truncated', () => {
  const f = fixture();
  for (let i = 0; i < 150; i++) addOffer(f, G, `offer:${String(i).padStart(3, '0')}`, `s${i}`, o('5.00', T1));
  const r = compare(f)!;
  assert.equal(MAX_OFFERS_PER_CURRENCY, 100);
  assert.equal(r.currencies[0].offers.length, 100);
  assert.equal(r.truncated, true);
});

test('exactly 100 sellers in one currency is not truncated', () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) addOffer(f, G, `offer:${String(i).padStart(3, '0')}`, `s${i}`, o('5.00', T1));
  const r = compare(f)!;
  assert.equal(r.currencies[0].offers.length, 100);
  assert.equal(r.truncated, false);
});

test('availability, url and capturedAt pass through', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', { ...o('5.00', T2), availability: 'InStock', url: 'https://amy.test/w' });
  const [x] = compare(f)!.currencies[0].offers;
  assert.equal(x.availability, 'InStock');
  assert.equal(x.url, 'https://amy.test/w');
  assert.equal(x.capturedAt, T2);
});

test('one seller under two member nodes shows only the later offer', () => {
  const f = fixture();
  addOffer(f, G, 'offer:old', 'Amy', o('1.00', T1));
  addOffer(f, M, 'offer:new', 'Amy', o('9.00', T2));
  assert.deepEqual(prices(f), ['Amy:9.00']);
});

test('one offer reachable from two member nodes appears once', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', o('5.00', T1));
  f.edges.push(edge(M, 'offers', 'offer:1'));
  assert.deepEqual(compare(f)!.currencies[0].offers.map((x) => x.offerId), ['offer:1']);
});

test('truncated also follows the group', () => {
  const f = fixture();
  f.links = Array.from({ length: 250 }, (_, i): [string, string] => [`product:sku:h.test:${String(i).padStart(3, '0')}`, G]);
  assert.equal(compare(f)!.truncated, true);
});

test('an old alias id gives the same result as the canonical id; unknown id is null', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', o('20.00', T1));
  addOffer(f, M, 'offer:2', 'Bob', o('15.00', T1));
  assert.deepEqual(compare(f, M), compare(f, G));
  assert.deepEqual(compare(f, S), compare(f, G));
  assert.equal(compare(f, 'product:gtin:999'), null);
});

test('non-Product node is null; no offers gives empty currencies; missing name is empty', () => {
  const f = fixture();
  f.nodes.push(node('org:x', 'Organization', { name: 'X' }), node('product:gtin:5', 'Product', {}));
  assert.equal(compare(f, 'org:x'), null);
  const r = compare(f, 'product:gtin:5')!;
  assert.deepEqual([r.name, r.currencies, r.alternateIds], ['', [], []]);
});

test('an offer with borrowedFrom carries it; one without has no such key', () => {
  const f = fixture();
  addOffer(f, G, 'offer:1', 'Amy', { ...o('20.00', T1), borrowedFrom: 'opengraph' });
  addOffer(f, G, 'offer:2', 'Bob', o('25.00', T1));
  const [a, b] = compare(f)!.currencies[0].offers;
  assert.equal(a.borrowedFrom, 'opengraph');
  assert.equal(Object.hasOwn(b, 'borrowedFrom'), false);
});
