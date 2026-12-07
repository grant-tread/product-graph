import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCatalog, renderPages, stalePrice } from '../src/bench/corpus.ts';
import { buildTasks } from '../src/bench/truth.ts';
import { AVAILABILITY_TEXT } from '../src/bench/types.ts';
import { captureToGraphs } from '../src/pipeline.ts';

const shipped = loadCatalog(JSON.parse(readFileSync(new URL('../bench/catalog.json', import.meta.url), 'utf8')));

const withCheck = (d12: string): string => {
  const sum = [...d12].reduce((s, c, i) => s + Number(c) * (i % 2 === 0 ? 1 : 3), 0);
  return d12 + String((10 - (sum % 10)) % 10);
};
const GTIN_A = withCheck('200000000001');
const GTIN_B = withCheck('200000000002');
const offer = (shop: string, sku: string, price: string, availability: string, profile: string) =>
  ({ shop, sku, price, currency: 'USD', availability, profile });
const small = loadCatalog({
  capturedAt: '2026-01-01T00:00:00.000Z',
  shops: [{ host: 'one.example.com', name: 'Shop One' }, { host: 'two.example.org', name: 'Second Store' }],
  products: [
    { key: 'widget', name: 'Widget Pro', brand: 'Acme', gtin: GTIN_A, mpn: 'W-1', description: 'A widget', category: ['Tools'],
      offers: [offer('one.example.com', 'W1A', '30.00', 'InStock', 'jsonld'), offer('two.example.org', 'W1B', '20.00', 'OutOfStock', 'broken')] },
    { key: 'gadget', name: 'Gadget Mini', brand: 'Acme', gtin: GTIN_B, mpn: 'G-1', description: 'A gadget', category: ['Tools'],
      offers: [offer('two.example.org', 'G1A', '10.00', 'PreOrder', 'og')] },
  ],
});
const T = (id: string) => buildTasks(small).find((t) => t.id === id)!;
const GA = `product:gtin:0${GTIN_A}`;

test('shipped catalog: count and order', () => {
  const tasks = buildTasks(shipped);
  const expected = shipped.products.reduce((n, p) => n + 2 * p.offers.length + 1 + (p.offers.length >= 2 ? 1 : 0), 0);
  assert.equal(tasks.length, expected);
  assert.equal(tasks.length, 84);
  const ids = shipped.products.flatMap((p) => [
    ...p.offers.map((o) => `price:${p.key}@${o.shop}`),
    ...p.offers.map((o) => `availability:${p.key}@${o.shop}`),
    `gtin:${p.key}`, `compare:${p.key}`,
  ]);
  assert.deepEqual(tasks.map((t) => t.id), ids);
  assert.equal(new Set(ids).size, ids.length);
});

test('small catalog: order, one-offer product has no compare task', () => {
  assert.deepEqual(buildTasks(small).map((t) => t.id), [
    'price:widget@one.example.com', 'price:widget@two.example.org',
    'availability:widget@one.example.com', 'availability:widget@two.example.org',
    'gtin:widget', 'compare:widget',
    'price:gadget@two.example.org', 'availability:gadget@two.example.org', 'gtin:gadget',
  ]);
});

test('price tasks', () => {
  assert.deepEqual(T('price:widget@one.example.com'), {
    id: 'price:widget@one.example.com', family: 'price', question: 'What is the price of Widget Pro at Shop One?',
    productKey: 'widget', graphId: GA, pageIds: ['widget@one.example.com'], expected: [['30.00']], distractors: [],
  });
  const broken = T('price:widget@two.example.org');
  assert.equal(broken.question, 'What is the price of Widget Pro at Second Store?');
  assert.deepEqual(broken.expected, [['20.00']]);
  assert.deepEqual(broken.distractors, [stalePrice('20.00')]);
  assert.deepEqual(broken.distractors, ['25.00']);
});

test('availability tasks carry no distractors, even for a broken offer', () => {
  assert.deepEqual(T('availability:widget@two.example.org'), {
    id: 'availability:widget@two.example.org', family: 'availability', question: 'Is Widget Pro in stock at Second Store?',
    productKey: 'widget', graphId: GA, pageIds: ['widget@two.example.org'],
    expected: [['OutOfStock', AVAILABILITY_TEXT.OutOfStock]], distractors: [],
  });
  assert.deepEqual(T('availability:gadget@two.example.org').expected, [['PreOrder', 'Pre-order']]);
});

test('gtin task', () => {
  assert.deepEqual(T('gtin:widget'), {
    id: 'gtin:widget', family: 'gtin', question: 'What is the GTIN of Widget Pro?', productKey: 'widget', graphId: GA,
    pageIds: ['widget@one.example.com'], expected: [[GTIN_A, '0' + GTIN_A]], distractors: [],
  });
  assert.deepEqual(T('gtin:gadget').pageIds, ['gadget@two.example.org']);
});

test('compare task: one group per offer in offer order, broken offers add distractors', () => {
  assert.deepEqual(T('compare:widget'), {
    id: 'compare:widget', family: 'compare', question: 'Which shop sells Widget Pro for the lowest price?',
    productKey: 'widget', graphId: GA, pageIds: ['widget@one.example.com', 'widget@two.example.org'],
    expected: [['30.00'], ['20.00']], distractors: ['25.00'],
  });
  assert.equal(buildTasks(small).some((t) => t.id === 'compare:gadget'), false);
});

test('only broken offers produce distractors, and only in price and compare tasks', () => {
  const withDistractors = buildTasks(shipped).filter((t) => t.distractors.length > 0);
  assert.ok(withDistractors.every((t) => t.family === 'price' || t.family === 'compare'));
  const broken = shipped.products.flatMap((p) => p.offers.filter((o) => o.profile === 'broken'));
  assert.equal(broken.length, 3);
  assert.equal(withDistractors.filter((t) => t.family === 'price').length, 3);
  assert.equal(withDistractors.filter((t) => t.family === 'compare').length, 3);
});

test('graphId matches the id the graph store gives the product', () => {
  const pages = renderPages(shipped);
  let checked = 0;
  for (const t of buildTasks(shipped)) {
    const page = pages.find((p) => p.id === t.pageIds[0])!;
    // og pages carry no GTIN, so they get another id; gtin tasks never point at one (unless every offer is og)
    if (page.profile === 'og') {
      assert.notEqual(t.family, 'gtin', t.id);
      continue;
    }
    const graphs = captureToGraphs({ url: page.url, capturedAt: page.capturedAt, contentType: 'text/html', body: page.html });
    const productIds = graphs.flatMap((g) => g.nodes.filter((n) => n.type === 'Product').map((n) => n.id));
    assert.ok(productIds.includes(t.graphId), `${t.id}: ${t.graphId} not in ${productIds.join(',')}`);
    checked++;
  }
  assert.ok(checked > 40);
});

test('deterministic', () => {
  assert.deepEqual(buildTasks(shipped), buildTasks(shipped));
});

const GTIN_C = withCheck('200000000003');
const GTIN_D = withCheck('200000000004');
const GTIN_E = withCheck('200000000005');
const extra = loadCatalog({
  capturedAt: '2026-01-01T00:00:00.000Z',
  shops: [{ host: 'one.example.com', name: 'Shop One' }, { host: 'two.example.org', name: 'Second Store' }, { host: 'three.example.net', name: 'Third Place' }],
  products: [
    { key: 'trio', name: 'Trio Lamp', brand: 'Acme', gtin: GTIN_C, mpn: 'T-1', description: 'A lamp', category: ['Home'],
      offers: [offer('one.example.com', 'T1', '41.00', 'InStock', 'og'), offer('two.example.org', 'T2', '35.00', 'OutOfStock', 'broken'), offer('three.example.net', 'T3', '38.00', 'PreOrder', 'microdata')] },
    { key: 'twice', name: 'Twice Pan', brand: 'Acme', gtin: GTIN_D, mpn: 'P-1', description: 'A pan', category: ['Home'],
      offers: [offer('one.example.com', 'P1', '12.00', 'InStock', 'broken'), offer('two.example.org', 'P2', '11.00', 'OutOfStock', 'broken')] },
    { key: 'allog', name: 'Only Og', brand: 'Acme', gtin: GTIN_E, mpn: 'O-1', description: 'An og item', category: ['Home'],
      offers: [offer('one.example.com', 'O1', '3.50', 'InStock', 'og'), offer('two.example.org', 'O2', '4.50', 'OutOfStock', 'og')] },
  ],
});
const X = (id: string) => buildTasks(extra).find((t) => t.id === id)!;

test('three-offer compare task in full', () => {
  assert.deepEqual(X('compare:trio'), {
    id: 'compare:trio', family: 'compare', question: 'Which shop sells Trio Lamp for the lowest price?',
    productKey: 'trio', graphId: `product:gtin:0${GTIN_C}`,
    pageIds: ['trio@one.example.com', 'trio@two.example.org', 'trio@three.example.net'],
    expected: [['41.00'], ['35.00'], ['38.00']], distractors: ['40.00'],
  });
});

test('every shipped compare task has one group per offer', () => {
  const tasks = buildTasks(shipped);
  for (const p of shipped.products) {
    const t = tasks.find((x) => x.id === `compare:${p.key}`);
    if (p.offers.length < 2) assert.equal(t, undefined);
    else assert.equal(t!.expected.length, p.offers.length);
  }
});

test('two broken offers give two stale distractors in offer order', () => {
  assert.deepEqual(X('compare:twice').distractors, ['17.00', '16.00']);
  assert.deepEqual(X('compare:twice').expected, [['12.00'], ['11.00']]);
});

test('gtin task skips og first offers; all-og falls back to the first offer', () => {
  assert.deepEqual(X('gtin:trio').pageIds, ['trio@two.example.org']);
  assert.deepEqual(X('gtin:allog').pageIds, ['allog@one.example.com']);
  assert.deepEqual(T('gtin:widget').pageIds, ['widget@one.example.com']);
});

test('graphId is a literal gtin id', () => {
  assert.equal(GTIN_A, '2000000000015');
  assert.equal(T('gtin:widget').graphId, 'product:gtin:02000000000015');
});
