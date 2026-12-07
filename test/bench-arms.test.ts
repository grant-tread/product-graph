import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARMS, captureOf } from '../src/bench/arms.ts';
import { ARM_IDS } from '../src/bench/types.ts';
import type { Arm, ArmId, Page, Task } from '../src/bench/types.ts';
import { jsonLdText, productFile, visibleText } from '../src/bench/tokens.ts';
import { defaultExtractors, extractProducts } from '../src/extract/index.ts';
import { captureToGraphs } from '../src/pipeline.ts';
import { openStore } from '../src/store/sqlite.ts';
import { compareOffers } from '../src/compare.ts';

const AT = '2026-12-01T00:00:00.000Z';
const GTIN = '4006381333931';
const GRAPH_ID = `product:gtin:0${GTIN}`;

const armOf = (id: ArmId): Arm => ARMS.find((a) => a.id === id)!;

const ld = (host: string, price: string): string => JSON.stringify({
  '@context': 'https://schema.org', '@type': 'Product', name: 'Brewline Kettle',
  brand: { '@type': 'Brand', name: 'Brewline' }, gtin13: GTIN, sku: `sku-${host}`,
  offers: {
    '@type': 'Offer', price, priceCurrency: 'EUR', availability: 'https://schema.org/InStock',
    seller: { '@type': 'Organization', name: host },
  },
});

function kettle(host: string, price: string): Page {
  return {
    id: `kettle@${host}`, productKey: 'kettle', shop: host, profile: 'jsonld',
    url: `https://${host}/p/kettle`, capturedAt: AT,
    html: `<html><head><script type="application/ld+json">${ld(host, price)}</script></head>`
      + `<body><h1>Brewline Kettle</h1><p>Price ${price} EUR</p></body></html>`,
  };
}

/** A page whose visibleText is exactly `text` (single spaces, no markup in it). */
function textPage(id: string, text: string): Page {
  const page: Page = {
    id, productKey: 'k', shop: 'x', profile: 'jsonld', url: 'https://x.example/p/k', capturedAt: AT,
    html: `<html><body><p>${text}</p></body></html>`,
  };
  assert.equal(visibleText(page.html), text);
  return page;
}

/** `len` dashes (no terms) with words written over them at the given offsets. */
function filler(len: number, words: readonly (readonly [number, string])[]): string {
  const chars = Array.from({ length: len }, () => '-');
  for (const [at, w] of words) chars.splice(at, w.length, ...w);
  assert.equal(chars.length, len);
  return chars.join('');
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: 'price:kettle@a.example', family: 'price', question: 'What is the price of Brewline Kettle at A?',
    productKey: 'kettle', graphId: GRAPH_ID, pageIds: ['kettle@a.example'], expected: [], distractors: [],
    ...over,
  };
}

const ask = (id: ArmId, pages: readonly Page[], t: Task): string => armOf(id).prepare(pages)(t);
const rag = (pages: readonly Page[], question: string): string => ask('R', pages, task({ question }));

const A = kettle('a.example', '59.99');
const B = kettle('b.example', '49.00');

test('ARMS are in ARM_IDS order', () => {
  assert.deepEqual(ARMS.map((a) => a.id), [...ARM_IDS]);
});

test('captureOf maps a page to a text/html capture', () => {
  assert.deepEqual(captureOf(A), { url: A.url, capturedAt: AT, contentType: 'text/html', body: A.html });
});

const RENDER: { readonly [K in 'A' | 'B' | 'C' | 'P']: (p: Page) => string } = {
  A: (p) => p.html,
  B: (p) => visibleText(p.html),
  C: (p) => jsonLdText(p.html),
  P: (p) => productFile(extractProducts(captureOf(p), defaultExtractors)),
};

for (const id of ['A', 'B', 'C', 'P'] as const) {
  test(`${id}: one-page task is that page; two-page task joins in pageIds order`, () => {
    const one = ask(id, [A, B], task({ pageIds: [B.id] }));
    assert.equal(one, RENDER[id](B));
    const two = ask(id, [A, B], task({ pageIds: [B.id, A.id] }));
    assert.equal(two, `${RENDER[id](B)}\n${RENDER[id](A)}`);
  });
}

test('per-page arms render what the contract says', () => {
  const t = task({ pageIds: [B.id, A.id] });
  assert.equal(ask('A', [A, B], t), `${B.html}\n${A.html}`);
  assert.equal(ask('B', [A, B], t), 'Brewline Kettle Price 49.00 EUR\nBrewline Kettle Price 59.99 EUR');
  assert.equal(ask('C', [A, B], t), `${ld('b.example', '49.00')}\n${ld('a.example', '59.99')}`);
  const files = ask('P', [A, B], t).split('\n').map((s) => JSON.parse(s));
  assert.deepEqual(files.map((f) => f[0].offers[0].price), ['49.00', '59.99']);
  assert.deepEqual(files.map((f) => f[0].gtin), [`0${GTIN}`, `0${GTIN}`]);
});

test('per-page arms throw on a page id they were not prepared with', () => {
  for (const id of ['A', 'B', 'C', 'P'] as const) {
    assert.throws(() => ask(id, [A], task({ pageIds: ['nope@x'] })), /unknown page id: nope@x/);
  }
});

test('R: one-page and two-page tasks search all prepared pages, not task.pageIds', () => {
  const p1 = textPage('p1@x', 'alpha kettle');
  const p2 = textPage('p2@x', 'bravo kettle');
  assert.equal(ask('R', [p1, p2], task({ question: 'bravo?', pageIds: [p1.id] })), 'bravo kettle');
  assert.equal(ask('R', [p2, p1], task({ question: 'kettle?', pageIds: [p2.id, p1.id] })), 'alpha kettle\nbravo kettle');
});

test('R: a 2,000-char page has windows at 0, 700 and 1400; the last is shorter', () => {
  const text = filler(2000, [[0, 'alpha'], [750, 'bravo'], [1450, 'charlie'], [1900, 'delta'], [20, 'echo'], [790, 'echo'], [1600, 'echo']]);
  const p = textPage('p@x', text);
  const w0 = text.slice(0, 800);
  const w700 = text.slice(700, 1500);
  const w1400 = text.slice(1400);
  assert.equal(w1400.length, 600);
  assert.equal(rag([p], 'alpha'), w0);
  assert.equal(rag([p], 'bravo'), `${w0}\n${w700}`);
  assert.equal(rag([p], 'charlie'), `${w700}\n${w1400}`);
  assert.equal(rag([p], 'delta'), w1400);
  assert.equal(rag([p], 'echo'), `${w0}\n${w700}\n${w1400}`); // exactly three windows
});

test('R: a page under 800 chars is one window, even past offset 700', () => {
  const text = filler(750, [[0, 'alpha'], [720, 'omega']]);
  assert.equal(rag([textPage('p@x', text)], 'omega'), text);
  const exact = filler(800, [[790, 'omega']]);
  assert.equal(rag([textPage('p@x', exact)], 'omega'), exact);
});

test('R: terms are 3+ letters or digits, case-insensitive, Unicode letters kept', () => {
  const pages = [
    textPage('a@x', 'is it ok to go'),
    textPage('b@x', 'Größe naïve ÉCLAIR'),
    textPage('c@x', 'model 123 v2'),
  ];
  assert.equal(rag(pages, 'Is it ok? Go!'), '');
  assert.equal(rag(pages, 'größe'), 'Größe naïve ÉCLAIR');
  assert.equal(rag(pages, 'NAÏVE'), 'Größe naïve ÉCLAIR');
  assert.equal(rag(pages, 'éclair'), 'Größe naïve ÉCLAIR');
  assert.equal(rag(pages, 'size 123'), 'model 123 v2');
  assert.equal(rag(pages, 'v2'), '');
});

test('R: score is distinct question terms; ties go by page id (code units) then offset', () => {
  const twoWindows = filler(1500, [[10, 'kettle'], [1000, 'kettle']]);
  const pages = [
    textPage('b@x', 'kettle'),
    textPage('a@x', twoWindows),
    textPage('Z@x', 'kettle kettle kettle'),
    textPage('m@x', 'steel kettle'),
  ];
  assert.equal(
    rag(pages, 'steel kettle kettle'),
    ['steel kettle', 'kettle kettle kettle', twoWindows.slice(0, 800), twoWindows.slice(700, 1500), 'kettle'].join('\n'),
  );
});

test('R: at most 5 windows; zero-score windows dropped', () => {
  const pages = ['g', 'f', 'e', 'd', 'c', 'b', 'a'].map((c) => textPage(`${c}@x`, `${c}${c}${c} kettle`));
  assert.equal(rag(pages, 'kettle'), ['aaa', 'bbb', 'ccc', 'ddd', 'eee'].map((c) => `${c} kettle`).join('\n'));
  assert.equal(rag([...pages, textPage('0@x', 'nothing here')], 'ggg'), 'ggg kettle');
  assert.equal(rag(pages, 'toaster'), '');
});

/** 'kettle kettle ...' cut to `len`, with strings written over it at the given offsets. */
function spaced(len: number, words: readonly (readonly [number, string])[]): string {
  const chars = [...'kettle '.repeat(Math.ceil(len / 7)).slice(0, len)];
  for (const [at, w] of words) chars.splice(at, w.length, ...w);
  return chars.join('');
}

test('R: windows never start or end inside a run of non-whitespace', () => {
  // Prices straddle the nominal cuts at 700 (start), 800 (end of window 0) and 1500 (end of window 700).
  const text = spaced(2000, [[698, ' 159.00 k'], [794, ' 159.00 '], [1498, '159.00']]);
  assert.ok(text.slice(700, 800).startsWith('59.00'));
  assert.ok(text.slice(0, 800).endsWith('159.0'));
  assert.ok(text.slice(700, 1500).endsWith('15'));
  const windows = rag([textPage('p@x', text)], 'kettle').split('\n');
  assert.deepEqual(windows, [text.slice(0, 794), text.slice(706, 1497), text.slice(1400)]);
  for (const w of windows) {
    assert.ok(!w.startsWith('59.00') && !w.endsWith('159.0') && !w.endsWith('15'), w);
    assert.ok(!w.startsWith(' ') && !w.endsWith(' '), w);
  }
});

test('R: a window that already starts after a space keeps its nominal start', () => {
  const text = spaced(2000, [[1505, 'zipper']]); // only in the window at 1400
  assert.equal(text[1399], ' ');
  assert.equal(rag([textPage('p@x', text)], 'zipper'), text.slice(1400));
});

test('R: a 2,000-char run of non-space chars keeps its nominal windows', () => {
  const text = filler(2000, [[790, 'omega']]);
  assert.equal(rag([textPage('p@x', text)], 'omega'), `${text.slice(0, 800)}\n${text.slice(700, 1500)}`);
});

test('R: question template words are not terms; window words are not filtered', () => {
  const pages = [textPage('a@x', 'the lowest price in stock at this shop, GTIN shown'), textPage('b@x', 'Brewline price')];
  assert.equal(rag([pages[0]!], 'Which shop sells Brewline Kettle for the lowest price? What is the GTIN?'), '');
  assert.equal(rag(pages, 'What is the price of Brewline Kettle at Shop?'), 'Brewline price');
});

test('R: repeated question words count once', () => {
  const pages = [textPage('a@x', 'kettle'), textPage('b@x', 'steel brew')];
  assert.equal(rag(pages, 'kettle kettle steel brew'), 'steel brew\nkettle');
});

test('R: terms are lowercased, not uppercased', () => {
  const pages = [textPage('a@x', 'Straße')];
  assert.equal(rag(pages, 'strasse'), '');
  assert.equal(rag(pages, 'STRAßE'), 'Straße');
});

test('R: identical windows from different pages are both kept', () => {
  assert.equal(rag([textPage('b@x', 'kettle'), textPage('a@x', 'kettle')], 'kettle'), 'kettle\nkettle');
});

const GTIN_2 = '4006381333948';
const TWO_PRODUCTS: Page = {
  ...kettle('a.example', '59.99'),
  id: 'two@a.example',
  html: `<html><head><script type="application/ld+json">[${ld('a.example', '59.99')},${
    ld('a.example', '19.50').replace(GTIN, GTIN_2).replace('Brewline Kettle', 'Brewline Mug').replace('sku-a', 'sku-m')
  }]</script></head><body><p>Two products</p></body></html>`,
};

test('D: every graph of a page is merged', () => {
  const answer = armOf('D').prepare([TWO_PRODUCTS]);
  const mug = JSON.parse(answer(task({ graphId: `product:gtin:0${GTIN_2}` })));
  assert.equal(mug['@id'], `product:gtin:0${GTIN_2}`);
  assert.equal(mug.name, 'Brewline Mug');
  assert.equal(JSON.parse(answer(task()))['@id'], GRAPH_ID);
});

test('P: every record of a page is kept', () => {
  const file = JSON.parse(ask('P', [TWO_PRODUCTS], task({ pageIds: [TWO_PRODUCTS.id] })));
  assert.deepEqual(file.map((r: { name: string }) => r.name), ['Brewline Kettle', 'Brewline Mug']);
});

test('D: one page gives that product with its one offer', () => {
  const product = JSON.parse(ask('D', [A], task()));
  assert.equal(product['@id'], GRAPH_ID);
  assert.deepEqual(product.offers.map((o: { price: string }) => o.price), ['59.99']);
});

test('D: two pages of the same GTIN give one product with both offers', () => {
  const answer = armOf('D').prepare([A, B]);
  const out = answer(task({ pageIds: [A.id, B.id] }));
  const product = JSON.parse(out);
  assert.equal(product['@id'], GRAPH_ID);
  assert.deepEqual(product.offers.map((o: { price: string }) => o.price).sort(), ['49.00', '59.99']);
  assert.deepEqual(product.offers.map((o: { seller: { name: string } }) => o.seller.name).sort(), ['a.example', 'b.example']);
  for (const family of ['availability', 'gtin'] as const) assert.equal(answer(task({ family })), out);
});

test('D: compare gives compareOffers JSON over the merged store', () => {
  const oracle = openStore(':memory:');
  try {
    for (const p of [A, B]) for (const g of captureToGraphs(captureOf(p))) oracle.merge(g);
    const out = ask('D', [A, B], task({ family: 'compare', pageIds: [A.id, B.id] }));
    assert.equal(out, JSON.stringify(compareOffers(oracle, GRAPH_ID)));
    const cmp = JSON.parse(out);
    assert.deepEqual(cmp.currencies[0].offers.map((o: { seller: string; price: string }) => [o.seller, o.price]),
      [['b.example', '49.00'], ['a.example', '59.99']]);
  } finally {
    oracle.close();
  }
});

test("D: an unknown graphId gives 'null' for every family", () => {
  const answer = armOf('D').prepare([A, B]);
  for (const family of ['price', 'availability', 'gtin', 'compare'] as const) {
    assert.equal(answer(task({ family, graphId: 'product:gtin:00000000000000' })), 'null');
  }
});

test('every arm does its work in prepare; the answerer can be called many times', () => {
  const tasks = [
    task({ pageIds: [A.id] }),
    task({ family: 'compare', question: 'Which shop sells Brewline Kettle for the lowest price?', pageIds: [A.id, B.id] }),
  ];
  for (const arm of ARMS) {
    const pages = [A, B];
    const answer = arm.prepare(pages);
    const first = tasks.map(answer);
    assert.ok(first.every((s) => s.length > 0), arm.id);
    pages[0] = kettle('a.example', '11.11'); // same id, new content: a prepared arm must not see it
    for (let i = 0; i < 3; i++) assert.deepEqual(tasks.map(answer), first, arm.id);
    assert.ok(!tasks.map(answer).join('').includes('11.11'), arm.id);
  }
});
