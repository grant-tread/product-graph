import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { jsonLdExtractor } from '../src/extract/jsonld.ts';
import { cpuMs } from './cpu-time.ts';

const base: CaptureInput = { url: 'https://shop.example.org/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body: '' };
const ctx = 'https://schema.org';
const product = (offers: unknown = { '@id': '#offers' }, name = 'Stripe Fabric') => ({ '@context': ctx, '@type': 'Product', name, offers });
const offerNode = (price = '12.95', extra: object = {}) => ({ '@context': ctx, '@type': 'Offer', '@id': '#offers', availability: 'https://schema.org/InStock', price, priceCurrency: 'USD', ...extra });
const PRODUCT = product();
const OFFER = offerNode();
const block = (b: unknown): string => `<script type="application/ld+json">${typeof b === 'string' ? b : JSON.stringify(b)}</script>`;
const page = (...blocks: unknown[]): string => `<html><body>${blocks.map(block).join('\n')}</body></html>`;
const run = (body: string, over: Partial<CaptureInput> = {}) => jsonLdExtractor.extract({ ...base, body, ...over });
const prices = (body: string): string[] => run(body)[0]!.offers.map((o) => `${o.price} ${o.priceCurrency}`);
const one = [{ price: '12.95', priceCurrency: 'USD', availability: 'InStock', seller: null, url: null }];

test('offer reference in another block', () => {
  const r = run(page(PRODUCT, OFFER));
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.offers.map((o) => ({ ...o })), one);
});

test('target block before the product', () => {
  assert.deepEqual(run(page(OFFER, PRODUCT))[0]!.offers.map((o) => ({ ...o })), one);
});

test('same block, @graph', () => {
  assert.deepEqual(run(page({ '@graph': [PRODUCT, OFFER] }))[0]!.offers.map((o) => ({ ...o })), one);
});

test('duplicate id in two other blocks: first wins', () => {
  assert.deepEqual(prices(page(offerNode('1'), offerNode('2'), PRODUCT)), ['1 USD']);
});

test('same block beats an earlier block', () => {
  assert.deepEqual(prices(page(offerNode('1'), { '@graph': [PRODUCT, offerNode('2')] })), ['2 USD']);
});

test('unknown id, missing id, non-string id', () => {
  for (const o of [{ '@id': '#nope' }, { '@type': 'Offer' }, { '@id': 5 }]) {
    const r = run(page(product(o), OFFER));
    assert.equal(r.length, 1);
    assert.deepEqual(r[0]!.offers, []);
  }
});

test('reference mixed with inline', () => {
  const inline = { '@type': 'Offer', price: '3', priceCurrency: 'USD' };
  assert.deepEqual(prices(page(product([{ '@id': '#offers' }, inline]), OFFER)), ['12.95 USD', '3 USD']);
});

test('same reference twice', () => {
  assert.equal(run(page(product([{ '@id': '#offers' }, { '@id': '#offers' }]), OFFER))[0]!.offers.length, 1);
});

test('two products, one Offer', () => {
  const r = run(page(product(undefined, 'A'), product(undefined, 'B'), OFFER));
  assert.deepEqual(r.map((p) => p.offers.length), [1, 1]);
});

test('reference with @type and @context is still a reference', () => {
  assert.deepEqual(prices(page(product({ '@type': 'Offer', '@id': '#offers', '@context': ctx }), OFFER)), ['12.95 USD']);
});

test('node with an @id and other keys is not resolved', () => {
  assert.deepEqual(run(page(product({ '@type': 'Offer', '@id': '#offers', url: '/x' }), OFFER))[0]!.offers, []);
});

test('reference to an AggregateOffer', () => {
  const agg = { '@type': 'AggregateOffer', '@id': '#offers', lowPrice: '9', priceCurrency: 'USD' };
  assert.deepEqual(prices(page(PRODUCT, agg)), ['9 USD']);
});

test('AggregateOffer whose inner offers are references', () => {
  const o = (id: string, price: string) => ({ '@type': 'Offer', '@id': id, price, priceCurrency: 'USD' });
  const agg = { '@type': 'AggregateOffer', lowPrice: '1', priceCurrency: 'USD', offers: [{ '@id': '#a' }, { '@id': '#b' }] };
  assert.deepEqual(prices(page(product(agg), o('#a', '5'), o('#b', '6'))), ['5 USD', '6 USD']);
});

test('self-referencing AggregateOffer terminates', () => {
  const agg = { '@type': 'AggregateOffer', '@id': '#agg', lowPrice: '9', priceCurrency: 'USD', offers: [{ '@id': '#agg' }] };
  assert.deepEqual(run(page(product({ '@id': '#agg' }), agg))[0]!.offers, []);
});

test('target that is not an Offer', () => {
  for (const t of [{ '@type': 'Organization', '@id': '#offers', name: 'X' }, { '@type': 'Product', '@id': '#offers', name: 'Y' }]) {
    assert.deepEqual(run(page(PRODUCT, t))[0]!.offers, []);
  }
});

test('block that fails to parse contributes nothing', () => {
  const broken = '{"@type":"Offer","@id":"#offers","price":"1",';
  assert.deepEqual(prices(page(PRODUCT, broken, OFFER)), ['12.95 USD']);
  assert.deepEqual(run(page(PRODUCT, broken))[0]!.offers, []);
});

test('application/json body with @graph', () => {
  const r = run(JSON.stringify({ '@graph': [PRODUCT, OFFER] }), { contentType: 'application/json' });
  assert.equal(r[0]!.offers.length, 1);
});

test('extractProducts end to end', () => {
  const og = '<meta property="og:title" content="Stripe Fabric"><meta property="product:price:amount" content="99"><meta property="product:price:currency" content="USD">';
  const r = extractProducts({ ...base, body: page(PRODUCT, OFFER).replace('<body>', `<head>${og}</head><body>`) });
  assert.equal(r[0]!.source.extractor, 'jsonld');
  assert.equal(r[0]!.offers.length, 1);
});

test('many references to one offer stay linear', () => {
  const refs = Array.from({ length: 100_000 }, () => ({ '@id': '#offers' }));
  const body = page(product(refs), offerNode('12.95', { url: `https://shop.example.org/${'a'.repeat(100_000)}` }));
  let n = -1;
  assert.ok(cpuMs(() => { n = run(body)[0]!.offers.length; }) < 500);
  assert.equal(n, 1);
});

test('many blocks with references stay linear', () => {
  const blocks: unknown[] = Array.from({ length: 2000 }, (_, i) => product(undefined, `P${i}`));
  blocks.push(OFFER);
  const body = page(...blocks);
  let r: ReturnType<typeof run> = [];
  assert.ok(cpuMs(() => { r = run(body); }) < 500);
  assert.equal(r.length, 50);
  assert.ok(r.every((p) => p.offers.length === 1));
});

const inner = (n: number) => Array.from({ length: n }, (_, i) => ({ '@type': 'Offer', price: String(i + 1), priceCurrency: 'USD' }));
const aggOf = (n: number, extra: object = {}) => ({ '@type': 'AggregateOffer', '@id': '#offers', lowPrice: '1', priceCurrency: 'USD', offers: inner(n), ...extra });

test('seen is shared across AggregateOffer nesting', () => {
  const p = product([{ '@id': '#o' }, { '@type': 'AggregateOffer', offers: [{ '@id': '#o' }] }]);
  assert.deepEqual(prices(page(p, { '@type': 'Offer', '@id': '#o', price: '1', priceCurrency: 'USD' })), ['1 USD']);
});

test('referenced offers: cap boundary 100 vs 101', () => {
  assert.equal(run(page(PRODUCT, aggOf(100)))[0]!.offers.length, 100);
  const o = run(page(PRODUCT, aggOf(101)))[0]!.offers;
  assert.equal(o.length, 100);
  assert.equal(o[0]!.price, '1');
  assert.equal(o[99]!.price, '100');
});

test('inline offers are not counted by the cap', () => {
  const o = run(page(product([...inner(3), { '@id': '#offers' }]), aggOf(150)))[0]!.offers;
  assert.equal(o.length, 103);
});

test('inline AggregateOffer is not capped', () => {
  assert.equal(run(page(product({ '@type': 'AggregateOffer', offers: inner(150) })))[0]!.offers.length, 150);
});

test('two references share the budget', () => {
  const b = { ...aggOf(80), '@id': '#b' };
  assert.equal(run(page(product([{ '@id': '#offers' }, { '@id': '#b' }]), aggOf(80), b))[0]!.offers.length, 100);
});

test('hostile: fan-in of 50 products to one large AggregateOffer stays linear', () => {
  const body = page(...Array.from({ length: 50 }, (_, i) => product(undefined, `P${i}`)), aggOf(20_000));
  let r: ReturnType<typeof run> = [];
  const ms = cpuMs(() => { r = run(body); });
  assert.ok(ms < 1000, `cpu ${ms}`);
  assert.equal(r.length, 50);
  assert.ok(r.every((p) => p.offers.length === 100));
});

test('hostile: inline AggregateOffer with 130000 offers does not throw', () => {
  const body = page(product({ '@type': 'AggregateOffer', offers: inner(130_000) }));
  let n = -1;
  const ms = cpuMs(() => { n = run(body)[0]!.offers.length; });
  assert.ok(ms < 3000, `cpu ${ms}`);
  assert.equal(n, 130_000);
});
