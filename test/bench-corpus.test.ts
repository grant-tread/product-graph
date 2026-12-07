import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCatalog, pageId, renderPages, stalePrice } from '../src/bench/corpus.ts';
import { estTokens, priceIndex, visibleText } from '../src/bench/tokens.ts';
import { AVAILABILITY_TEXT } from '../src/bench/types.ts';
import type { Catalog } from '../src/bench/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { comparePrice } from '../src/price.ts';

const raw: unknown = JSON.parse(readFileSync(new URL('../bench/catalog.json', import.meta.url), 'utf8'));
const catalog = loadCatalog(raw);
const pages = renderPages(catalog);
const clone = (): any => structuredClone(raw);
const capture = (p: { url: string; capturedAt: string; html: string }) =>
  ({ url: p.url, capturedAt: p.capturedAt, contentType: 'text/html', body: p.html }) as const;

test('shipped catalog meets the S6 content rules', () => {
  assert.equal(catalog.shops.length, 3);
  assert.ok(catalog.products.length >= 12);
  const counts: Record<string, number> = {};
  const currencies = new Set<string>();
  for (const p of catalog.products) {
    assert.ok(p.offers.length >= 2 && p.offers.length <= 3);
    for (const o of p.offers) {
      counts[o.profile] = (counts[o.profile] ?? 0) + 1;
      currencies.add(o.currency);
    }
  }
  for (const k of ['jsonld', 'microdata', 'og', 'bloated']) assert.ok(counts[k]! >= 3, k);
  assert.equal(counts['broken'], 3);
  assert.ok(currencies.has('USD') && currencies.has('EUR'));
});

test('loadCatalog rejects each rule', () => {
  const cases: ReadonlyArray<readonly [string, (c: any) => void, RegExp]> = [
    ['shape: not an object', () => {}, /object/],
    ['duplicate product key', (c) => { c.products[1].key = c.products[0].key; }, /duplicate product key/],
    ['duplicate shop host', (c) => { c.shops[1].host = c.shops[0].host; }, /duplicate shop host/],
    ['unknown offer shop', (c) => { c.products[0].offers[0].shop = 'nope.example.com'; }, /not a catalog shop/],
    ['two offers one shop', (c) => { c.products[0].offers[1].shop = c.products[0].offers[0].shop; }, /one shop/],
    ['bad gtin check digit', (c) => { c.products[0].gtin = c.products[0].gtin.slice(0, 12) + ((Number(c.products[0].gtin[12]) + 1) % 10); }, /check digit/],
    ['duplicate gtin', (c) => { c.products[1].gtin = c.products[0].gtin; }, /duplicate gtin/],
    ['duplicate price', (c) => { c.products[0].offers[1].price = c.products[0].offers[0].price; }, /duplicate price/],
    ['stale price equals a price', (c) => { c.products[0].offers[1].price = stalePrice(c.products[0].offers[0].price); }, /stalePrice/],
    ['capturedAt without ms', (c) => { c.capturedAt = '2026-01-15T12:00:00Z'; }, /capturedAt/],
    ['capturedAt impossible date', (c) => { c.capturedAt = '2026-13-45T12:00:00.000Z'; }, /capturedAt/],
    ['bad price shape', (c) => { c.products[0].offers[0].price = '59'; }, /price/],
    ['bad availability', (c) => { c.products[0].offers[0].availability = 'Gone'; }, /availability/],
    ['bad profile', (c) => { c.products[0].offers[0].profile = 'xml'; }, /profile/],
    ['bad key', (c) => { c.products[0].key = 'Bad Key'; }, /key/],
  ];
  assert.throws(() => loadCatalog(null), /object/);
  for (const [label, mutate, re] of cases.slice(1)) {
    const c = clone();
    mutate(c);
    assert.throws(() => loadCatalog(c), re, label);
  }
});

test('stalePrice', () => {
  assert.equal(stalePrice('59.00'), '64.00');
  assert.equal(stalePrice('0.99'), '5.99');
  assert.equal(stalePrice('1999.95'), '2004.95');
  assert.equal(pageId('k', 'h.example.com'), 'k@h.example.com');
});

test('renderPages is deterministic and ordered', () => {
  const again = renderPages(loadCatalog(clone()));
  assert.deepEqual(again, pages);
  assert.equal(again.map((p) => p.html).join('\0'), pages.map((p) => p.html).join('\0'));
  const expectedIds = catalog.products.flatMap((p) => p.offers.map((o) => pageId(p.key, o.shop)));
  assert.deepEqual(pages.map((p) => p.id), expectedIds);
  assert.equal(pages[0]!.url, `https://${catalog.products[0]!.offers[0]!.shop}/p/${catalog.products[0]!.key}`);
  assert.equal(pages[0]!.capturedAt, catalog.capturedAt);
});

test('every page shows name, shop, price, availability in its visible text, price first by number', () => {
  for (const page of pages) {
    const p = catalog.products.find((x) => x.key === page.productKey)!;
    const o = p.offers.find((x) => x.shop === page.shop)!;
    const shopName = catalog.shops.find((s) => s.host === page.shop)!.name;
    const text = visibleText(page.html);
    assert.ok(text.includes(p.name), page.id);
    assert.ok(text.includes(shopName), page.id);
    assert.ok(text.includes(`${o.price} ${o.currency}`), page.id);
    assert.ok(text.includes(AVAILABILITY_TEXT[o.availability]), page.id);
    assert.match(page.html, new RegExp(`<h1[^>]*>${p.name}</h1>`));
    const at = priceIndex(text, o.price);
    assert.equal(text.slice(at, at + o.price.length + 1 + o.currency.length), `${o.price} ${o.currency}`, page.id);
  }
});

test('profiles extract as specified', () => {
  for (const page of pages) {
    const p = catalog.products.find((x) => x.key === page.productKey)!;
    const o = p.offers.find((x) => x.shop === page.shop)!;
    const r = extractProducts(capture(page))[0];
    assert.ok(r, page.id);
    assert.equal(r.name, p.name);
    const offer = r.offers[0]!;
    const want = page.profile === 'broken' ? stalePrice(o.price) : o.price;
    assert.equal(comparePrice(offer.price, want), 0, page.id);
    assert.equal(offer.priceCurrency, o.currency);
    assert.equal(offer.availability, o.availability);
    assert.equal(r.gtin, page.profile === 'og' ? null : '0' + p.gtin, page.id);
    if (page.profile === 'og') {
      assert.equal(r.mpn, null);
      assert.equal(r.brand, null);
      assert.equal(r.source.extractor, 'opengraph');
    } else {
      assert.equal(r.brand, p.brand);
      assert.equal(r.mpn, p.mpn);
      assert.equal(r.source.extractor, page.profile === 'microdata' ? 'microdata' : 'jsonld');
    }
  }
});

test('broken pages keep the true price in visible text and not the stale one', () => {
  const broken = pages.filter((p) => p.profile === 'broken');
  assert.equal(broken.length, 3);
  for (const page of broken) {
    const o = catalog.products.find((x) => x.key === page.productKey)!.offers.find((x) => x.shop === page.shop)!;
    assert.equal(priceIndex(visibleText(page.html), stalePrice(o.price)), -1);
    assert.ok(page.html.includes(stalePrice(o.price)));
  }
});

test('bloated pages meet both size rules', () => {
  const bloated = pages.filter((p) => p.profile === 'bloated');
  assert.ok(bloated.length >= 3);
  for (const page of bloated) {
    const o = catalog.products.find((x) => x.key === page.productKey)!.offers.find((x) => x.shop === page.shop)!;
    const text = visibleText(page.html);
    assert.ok(priceIndex(text, o.price) >= 32_004, page.id);
    assert.ok(page.html.length >= 50_000, page.id);
    assert.ok(estTokens(text.slice(0, priceIndex(text, o.price))) > 8000);
  }
});

test('a name with < & and " renders escaped and still extracts', () => {
  const name = 'Tom & "Jerry" <b>Kettle</b>';
  const c = clone();
  c.products[0].name = name;
  // one product per profile so every renderer is exercised
  for (const [i, profile] of (['jsonld', 'microdata', 'og'] as const).entries()) c.products[0].offers[i].profile = profile;
  const rendered = renderPages(loadCatalog(c)).slice(0, 3);
  for (const page of rendered) {
    assert.ok(!page.html.includes('<b>Kettle'), page.profile);
    assert.ok(!page.html.includes('Tom & "Jerry"'), page.profile);
    assert.equal(extractProducts(capture(page))[0]!.name, name, page.profile);
    assert.ok(visibleText(page.html).includes(name), page.profile);
  }
  assert.ok(!rendered[0]!.html.includes('<b>'));
});

test('catalog type is usable', () => {
  const c: Catalog = catalog;
  assert.equal(c.products.length, 12);
});
