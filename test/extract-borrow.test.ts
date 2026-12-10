import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput, Extractor, OfferRecord, ProductRecord } from '../src/types.ts';
import { ValidationError, validateProductRecord } from '../src/validate.ts';
import { extractProducts } from '../src/extract/index.ts';
import { microdataExtractor } from '../src/extract/microdata.ts';
import { buildLocalGraph } from '../src/graph/build.ts';
import { captureToGraphs } from '../src/pipeline.ts';
import { auditPage } from '../src/audit/checks.ts';
import { cpuMs } from './cpu-time.ts';

const MD = '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Shirt</span><meta itemprop="sku" content="S1"></div>';
const OG = '<meta property="og:type" content="product"><meta property="og:title" content="Shirt | Shop"><meta property="product:price:amount" content="93.00"><meta property="product:price:currency" content="USD">';
const page = (body: string): CaptureInput => ({
  url: 'https://shop.example.com/p/shirt', capturedAt: '2026-12-01T10:00:00.000Z', contentType: 'text/html',
  body: `<html><head>${body}</head></html>`,
});
const MD_OFFER = (name: string, price: string): string =>
  `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">${name}</span><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="${price}"><meta itemprop="priceCurrency" content="EUR"></div></div>`;
const LD = (name: string): string => `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"${name}"}</script>`;

const offer = (price: string): OfferRecord => ({ price, priceCurrency: 'EUR', availability: null, seller: null, url: null });
const rec = (
  offers: readonly OfferRecord[], gtin: string | null = null,
  keys: { sku?: string; brand?: string; mpn?: string } = {},
): ProductRecord => ({
  name: 'Stub', description: null, sku: keys.sku ?? null, gtin, mpn: keys.mpn ?? null, brand: keys.brand ?? null, category: [], images: [], offers,
  source: { url: 'https://shop.example.com/p/shirt', capturedAt: '2026-12-01T10:00:00.000Z', extractor: 'stub' },
});
const stub = (name: string, out: readonly ProductRecord[], calls?: string[]): Extractor => ({
  name, extract: () => { calls?.push(name); return out; },
});
const input = page('');

test('borrow: kokatat shape, microdata record without offers takes the Open Graph offer', () => {
  const out = extractProducts(page(MD + OG));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.source.extractor, 'microdata');
  assert.equal(out[0]!.name, 'Shirt');
  assert.equal(out[0]!.offers.length, 1);
  const o = out[0]!.offers[0]!;
  assert.equal(o.price, '93.00');
  assert.equal(o.priceCurrency, 'USD');
  assert.equal(o.borrowedFrom, 'opengraph');
});

test('borrow: a chosen record that has offers is returned unchanged', () => {
  const p = page(MD_OFFER('Shirt', '5') + OG);
  const out = extractProducts(p);
  assert.deepEqual(out, microdataExtractor.extract(p));
  assert.ok(out[0]!.offers.length > 0);
  for (const o of out[0]!.offers) assert.equal(Object.hasOwn(o, 'borrowedFrom'), false);
});

test('borrow: two records without offers are left alone', () => {
  const out = extractProducts(page(MD + MD + OG));
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((r) => r.offers), [[], []]);
});

test('borrow: one of two records has offers, nothing is borrowed', () => {
  const out = extractProducts(page(MD + MD_OFFER('Other', '7') + OG));
  assert.equal(out.length, 2);
  assert.deepEqual(out[0]!.offers, []);
});

test('borrow: the first qualifying donor wins', () => {
  const out = extractProducts(page(LD('Shirt') + MD_OFFER('Shirt', '5') + OG));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.source.extractor, 'jsonld');
  assert.equal(out[0]!.offers.length, 1);
  assert.equal(out[0]!.offers[0]!.price, '5');
  assert.equal(out[0]!.offers[0]!.priceCurrency, 'EUR');
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'microdata');
});

test('borrow: a donor without offers is skipped', () => {
  const out = extractProducts(page(LD('Shirt') + MD + OG));
  assert.equal(out[0]!.source.extractor, 'jsonld');
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'opengraph');
});

test('borrow: a donor with two records is skipped', () => {
  const a = stub('A', [rec([])]);
  const b = stub('B', [rec([offer('1')]), rec([offer('2')])]);
  const c = stub('C', [rec([offer('3')])]);
  assert.equal(extractProducts(input, [a, b, c])[0]!.offers[0]!.price, '3');
  assert.deepEqual(extractProducts(input, [a, b])[0]!.offers, []);
});

test('borrow: GTIN guard blocks only two different GTINs', () => {
  const g1 = '04006381333931';
  const g2 = '00012345678905';
  const donor = (g: string | null) => stub('D', [rec([offer('4')], g)]);
  assert.equal(extractProducts(input, [stub('A', [rec([], g1)]), donor(g1)])[0]!.offers[0]!.borrowedFrom, 'D');

  assert.deepEqual(extractProducts(input, [stub('A', [rec([], g1)]), donor(g2)])[0]!.offers, []);
  const whole = extractProducts(input, [stub('A', [rec([], null)]), donor(g2)])[0]!;
  assert.equal(whole.offers.length, 1);
  assert.equal(whole.source.extractor, 'stub');
  assert.equal(Object.hasOwn(whole.offers[0]!, 'borrowedFrom'), false);
  assert.equal(extractProducts(input, [stub('A', [rec([], g1)]), donor(null)])[0]!.offers.length, 1);
});

test('borrow: at most 100 offers, the first 100 in order', () => {
  const many = Array.from({ length: 101 }, (_, i) => offer(String(i + 1)));
  const out = extractProducts(input, [stub('A', [rec([])]), stub('D', [rec(many)])]);
  assert.equal(out[0]!.offers.length, 100);
  assert.deepEqual(out[0]!.offers.map((o) => o.price), many.slice(0, 100).map((o) => o.price));
});

test('borrow: call counts', () => {
  const has: string[] = [];
  extractProducts(input, [stub('A', [rec([offer('1')])], has), stub('B', [rec([offer('2')])], has)]);
  assert.deepEqual(has, ['A']);
  const calls: string[] = [];
  extractProducts(input, [
    stub('A', [rec([])], calls), stub('B', [], calls), stub('C', [rec([offer('2')])], calls), stub('D', [rec([offer('3')])], calls),
  ]);
  assert.deepEqual(calls, ['A', 'B', 'C']);
});

test('borrow: the donor is not mutated', () => {
  const o = Object.freeze(offer('9'));
  const d = Object.freeze({ ...rec([o]), offers: Object.freeze([o]) });
  const out = extractProducts(input, [stub('A', [rec([])]), stub('D', Object.freeze([d]))]);
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'D');
  assert.equal(Object.hasOwn(o, 'borrowedFrom'), false);
});

test('borrow: nothing found gives []', () => {
  assert.deepEqual(extractProducts(input, [stub('A', []), stub('B', [])]), []);
});

test('borrow: validateProductRecord checks borrowedFrom', () => {
  const withLabel = (v: unknown) => rec([{ ...offer('1'), ...(v === undefined ? {} : { borrowedFrom: v }) } as OfferRecord]);
  assert.doesNotThrow(() => validateProductRecord(withLabel(undefined)));
  assert.doesNotThrow(() => validateProductRecord(withLabel('opengraph')));
  for (const bad of ['', null, 5]) {
    assert.throws(() => validateProductRecord(withLabel(bad)), (e: unknown) =>
      e instanceof ValidationError && e.message.includes('offers[0].borrowedFrom'));
  }
});

test('borrow: the graph Offer node carries the label only when set, the offer id is unchanged', () => {
  const offerNode = (p: CaptureInput) => captureToGraphs(p)[0]!.nodes.find((n) => n.type === 'Offer')!;
  assert.equal(offerNode(page(MD + OG)).props.borrowedFrom, 'opengraph');
  assert.equal(Object.keys(offerNode(page(MD_OFFER('Shirt', '5') + OG)).props).includes('borrowedFrom'), false);
  const r = extractProducts(page(MD + OG))[0]!;
  const { borrowedFrom: _label, ...plainOffer } = r.offers[0]!;
  const plainGraph = buildLocalGraph({ ...r, offers: [plainOffer] });
  assert.equal(plainGraph.nodes.find((n) => n.type === 'Offer')!.id, offerNode(page(MD + OG)).id);
});

test('borrow: audit sees the offer, sources.agree does not use it', () => {
  const checks = auditPage(page(MD + OG), undefined);
  const price = checks.find((c) => c.id === 'offer.price')!;
  assert.equal(price.status, 'pass');
  assert.equal(price.value, 1);
  const agree = checks.find((c) => c.id === 'sources.agree')!;
  assert.equal(agree.status, 'pass');
  assert.deepEqual(agree.value, { sources: ['microdata', 'opengraph'], differs: [] });
});

test('borrow: hostile 50 products without offers and a priced Open Graph block', () => {
  const p = page(MD.repeat(50) + OG);
  let out: readonly ProductRecord[] = [];
  const ms = cpuMs(() => { out = extractProducts(p); });
  assert.equal(out.length, 50);
  assert.ok(out.every((r) => r.offers.length === 0));
  assert.ok(ms < 2000, `took ${ms} ms`);
});

test('borrow: the whole borrowed offer is pinned, borrowedFrom last', () => {
  const offers = extractProducts(page(MD + OG))[0]!.offers;
  assert.deepEqual(offers, [{
    price: '93.00', priceCurrency: 'USD', availability: null, seller: null, url: null, borrowedFrom: 'opengraph',
  }]);
  assert.equal(JSON.stringify(offers),
    '[{"price":"93.00","priceCurrency":"USD","availability":null,"seller":null,"url":null,"borrowedFrom":"opengraph"}]');
});

test('borrow: a GTIN conflict skips that donor and later donors are still tried', () => {
  const g1 = '04006381333931';
  const g2 = '00012345678905';
  for (const cg of [g1, null]) {
    const out = extractProducts(input, [
      stub('A', [rec([], g1)]), stub('B', [rec([offer('2')], g2)]), stub('C', [rec([offer('3')], cg)]),
    ]);
    assert.equal(out[0]!.offers.length, 1);
    assert.equal(out[0]!.offers[0]!.price, '3');
    assert.equal(out[0]!.offers[0]!.borrowedFrom, 'C');
  }
});

test('borrow: the borrowed record is validated', () => {
  assert.throws(
    () => extractProducts(input, [stub('A', [rec([])]), stub('D', [rec([offer('abc')])])]),
    (e: unknown) => e instanceof ValidationError && e.message.includes('offers[0].price'),
  );
});

test('borrow: a donor offer that already has a label gets the donor extractor name', () => {
  const o = { ...offer('6'), borrowedFrom: 'X' };
  const out = extractProducts(input, [stub('A', [rec([])]), stub('D', [rec([o])])]);
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'D');
});

test('borrow: an empty borrowedFrom is rejected with the full reason', () => {
  const bad = rec([{ ...offer('1'), borrowedFrom: '' }]);
  assert.throws(() => validateProductRecord(bad), (e: unknown) =>
    e instanceof ValidationError && e.message.includes('offers[0].borrowedFrom: must be a non-empty string when present'));
});

const ld = (o: object): string => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const MDK = '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Milk</span><meta itemprop="gtin13" content="4052527000199"><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="15.90"><meta itemprop="priceCurrency" content="EUR"></div></div>';
const COMPANY = ld({ '@type': 'Product', name: 'Acme GmbH', brand: 'Acme GmbH' });

test('keyed donor: an unkeyed shop-rating record yields to the keyed microdata record', () => {
  const p = page(COMPANY + MDK);
  const out = extractProducts(p);
  assert.deepEqual(out, microdataExtractor.extract(p));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.source.extractor, 'microdata');
  assert.equal(out[0]!.name, 'Milk');
  assert.equal(out[0]!.gtin, '04052527000199');
  assert.equal(out[0]!.offers[0]!.price, '15.90');
  assert.equal(Object.hasOwn(out[0]!.offers[0]!, 'borrowedFrom'), false);
});

test('keyed donor: a keyed first record still borrows', () => {
  const out = extractProducts(page(ld({ '@type': 'Product', name: 'Milk', sku: 'M1' }) + MDK));
  assert.equal(out[0]!.source.extractor, 'jsonld');
  assert.equal(out[0]!.sku, 'M1');
  assert.equal(out[0]!.gtin, null);
  assert.equal(out[0]!.offers[0]!.price, '15.90');
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'microdata');
});

test('keyed donor: the first qualifying donor decides', () => {
  const out = extractProducts(input, [
    stub('A', [rec([])]), stub('B', [rec([offer('2')])]), stub('C', [rec([offer('3')], null, { sku: 'C1' })]),
  ]);
  assert.equal(out[0]!.offers[0]!.price, '2');
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'B');
});

test('keyed donor: sku, or brand plus mpn, makes the donor win whole', () => {
  for (const keys of [{ sku: 'S1' }, { brand: 'Acme', mpn: 'AB-123' }]) {
    const out = extractProducts(input, [stub('A', [rec([])]), stub('D', [rec([offer('4')], null, keys)])]);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.source.extractor, 'stub');
    assert.equal(out[0]!.sku, keys.sku ?? null);
    assert.equal(out[0]!.offers[0]!.price, '4');
    assert.equal(Object.hasOwn(out[0]!.offers[0]!, 'borrowedFrom'), false);
  }
});

test('keyed donor: a junk mpn is not a key, so the offer is borrowed', () => {
  const out = extractProducts(input, [stub('A', [rec([])]), stub('D', [rec([offer('5')], null, { brand: 'Acme', mpn: 'N/A' })])]);
  assert.equal(out[0]!.offers[0]!.borrowedFrom, 'D');
  assert.equal(out[0]!.name, 'Stub');
});

test('keyed donor: the returned donor record is validated', () => {
  assert.throws(
    () => extractProducts(input, [stub('A', [rec([])]), stub('D', [rec([offer('abc')], null, { sku: 'S1' })])]),
    (e: unknown) => e instanceof ValidationError && e.message.includes('offers[0].price'),
  );
});

test('keyed donor: a donor with two records is skipped', () => {
  const two = [rec([offer('1')], null, { sku: 'S1' }), rec([offer('2')], null, { sku: 'S2' })];
  const out = extractProducts(input, [stub('A', [rec([])]), stub('D', two)]);
  assert.equal(out[0]!.source.extractor, 'stub');
  assert.deepEqual(out[0]!.offers, []);
});

test('keyed donor: audit identifies the product by the donor GTIN', () => {
  const checks = auditPage(page(COMPANY + MDK), undefined);
  const key = checks.find((c) => c.id === 'identity.key')!;
  assert.deepEqual([key.status, key.value], ['pass', 'gtin']);
  const gtin = checks.find((c) => c.id === 'identity.gtin')!;
  assert.deepEqual([gtin.status, gtin.value], ['pass', '04052527000199']);
  assert.equal(checks.find((c) => c.id === 'offer.price')!.message, '1 offer with a price');
});

test('keyed donor: the graph node is keyed by the donor GTIN and the offer has no label', () => {
  const g = captureToGraphs(page(COMPANY + MDK))[0]!;
  assert.equal(g.nodes.find((n) => n.type === 'Product')!.id, 'product:gtin:04052527000199');
  assert.equal(Object.keys(g.nodes.find((n) => n.type === 'Offer')!.props).includes('borrowedFrom'), false);
});

test('keyed donor: description, images and category are the donor\'s, not the decoy\'s or a mix', () => {
  const decoy = ld({
    '@type': 'Product', name: 'Acme GmbH', description: 'Decoy text', image: 'https://shop.example.org/decoy.jpg', category: 'Decoy > Cat',
  });
  const donor = MDK.replace('<span itemprop="name">Milk</span>',
    '<span itemprop="name">Milk</span><meta itemprop="description" content="Real milk"><meta itemprop="image" content="https://shop.example.org/milk.jpg"><meta itemprop="category" content="Food > Dairy">');
  const p = page(decoy + donor);
  const expected = microdataExtractor.extract(p)[0]!;
  assert.equal(expected.description, 'Real milk');
  assert.deepEqual(expected.images, ['https://shop.example.org/milk.jpg']);
  assert.ok(expected.category.length > 0);
  const out = extractProducts(p);
  assert.deepEqual(out, [expected]);
  assert.ok(!out[0]!.images.some((i) => i.includes('decoy')));
  assert.ok(!out[0]!.category.some((c) => c.includes('Decoy')));
});

test('keyed donor: a whole donor record keeps all 150 offers', () => {
  const many = Array.from({ length: 150 }, (_, i) => offer(String(i + 1)));
  const out = extractProducts(input, [stub('A', [rec([])]), stub('D', [rec(many, null, { sku: 'S1' })])]);
  assert.equal(out[0]!.offers.length, 150);
  assert.deepEqual(out[0]!.offers.map((o) => o.price), many.map((o) => o.price));
});
