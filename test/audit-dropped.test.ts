import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditPage } from '../src/audit/checks.ts';
import type { CheckId, CheckResult } from '../src/bench/types.ts';
import type { CaptureInput } from '../src/types.ts';

const U = 'https://shop.example.org/p/x';
const pg = (body: string): CaptureInput => ({ url: U, capturedAt: '2026-01-01T00:00:00.000Z', contentType: 'text/html', body: `<html><head>${body}</head><body></body></html>` });
const ld = (o: object): string => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const live = ld({ '@type': 'Product', name: 'Live', sku: 'L1', offers: { '@type': 'Offer', price: '5.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } });
const OG = '<meta property="og:type" content="product"><meta property="og:title" content="Leber"><meta property="product:price:amount" content="44"><meta property="product:price:currency" content="CHF">';
const OFFER_DROP = 'dropped: 1 jsonld Offer without a usable price and currency';
const get = (b: string, id: CheckId): CheckResult => auditPage(pg(b), undefined).find((r) => r.id === id)!;
const view = (r: CheckResult) => [r.status, r.value, r.message];
const microOffer = (price: string) =>
  `<div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="${price}"><meta itemprop="priceCurrency" content="EUR"></div>`;
const microProduct = (name: string | null, price: string) =>
  `<div itemscope itemtype="https://schema.org/Product">${name ? `<span itemprop="name">${name}</span>` : ''}${microOffer(price)}</div>`;

test('1 nameless microdata Product is named on a failing availability only', () => {
  const b = microProduct(null, '9.00') + OG;
  assert.deepEqual(view(get(b, 'extract.found')), ['pass', 1, '1 product found']);
  assert.deepEqual(view(get(b, 'offer.price')), ['pass', 1, '1 offer with a price']);
  assert.deepEqual(view(get(b, 'offer.availability')), ['fail', 0, '0 of 1 offers state availability; dropped: 1 microdata Product without a name']);
});

test('2 minPrice/maxPrice JSON-LD Offer is named on availability', () => {
  const b = ld({ '@type': 'Product', name: 'Leber', sku: 'S', offers: { '@type': 'Offer', minPrice: '1', maxPrice: '2', priceCurrency: 'CHF' } }) + OG;
  assert.deepEqual(view(get(b, 'offer.price')), ['pass', 1, '1 offer with a price, taken from opengraph']);
  assert.deepEqual(view(get(b, 'offer.availability')), ['fail', 0, `0 of 1 offers state availability; ${OFFER_DROP}`]);
});

test('3 priceless JSON-LD Offer is named on offer.price', () => {
  const b = ld({ '@type': 'Product', name: 'P', sku: 'S', offers: { '@type': 'Offer', price: '', priceCurrency: 'EUR' } });
  assert.deepEqual(view(get(b, 'offer.price')), ['fail', 0, `0 offers with a price; ${OFFER_DROP}`]);
  assert.equal(get(b, 'offer.availability').status, 'skip');
  assert.equal(get(b, 'offer.availability').message, 'no offer found');
});

test('4 nameless JSON-LD Product is named on extract.found', () => {
  const b = ld({ '@type': 'Product', sku: 'S' });
  assert.deepEqual(view(get(b, 'extract.found')), ['fail', 0, '0 products found; dropped: 1 jsonld Product without a name']);
  assert.equal(get(b, 'offer.price').status, 'skip');
});

test('5 a drop with all three checks passing leaves messages unchanged', () => {
  const b = ld({ '@type': 'Product', name: 'A', sku: 'A', offers: { '@type': 'AggregateOffer', offers: [
    { '@type': 'Offer', price: '5.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' }, { '@type': 'Offer', priceCurrency: 'EUR' }] } });
  assert.deepEqual(view(get(b, 'extract.found')), ['pass', 1, '1 product found']);
  assert.deepEqual(view(get(b, 'offer.price')), ['pass', 1, '1 offer with a price']);
  assert.deepEqual(view(get(b, 'offer.availability')), ['pass', 1, '1 of 1 offers state availability']);
});

test('6 microdata drops are listed products first, then offers', () => {
  const b = microProduct(null, '9.00') + microProduct('W', '');
  assert.deepEqual(view(get(b, 'offer.price')), ['fail', 0, '0 offers with a price; dropped: 1 microdata Product without a name, 1 microdata Offer without a usable price and currency']);
});

test('7 a warn carries the note (reasoned, then run)', () => {
  const b = ld({ '@type': 'Product', name: 'P', sku: 'S', offers: [
    { '@type': 'Offer', price: '5', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
    { '@type': 'Offer', price: '6', priceCurrency: 'EUR' }, { '@type': 'Offer', priceCurrency: 'EUR' }] });
  assert.deepEqual(view(get(b, 'offer.availability')), ['warn', 1, `1 of 2 offers state availability; ${OFFER_DROP}`]);
});

test('8 plural form counts two nameless Products', () => {
  const b = ld({ '@type': 'Product', sku: 'A' }) + ld({ '@type': 'Product', sku: 'B' });
  assert.equal(get(b, 'extract.found').message, '0 products found; dropped: 2 jsonld Products without a name');
});

test('9 the note never carries page text', () => {
  const b = ld({ '@type': 'Product', sku: 'SECRET', description: 'SECRET' }) + `<div itemscope itemtype="https://schema.org/Product" itemprop="SECRET" data-x="SECRET"></div>`;
  for (const r of auditPage(pg(b), undefined)) assert.ok(!r.message.includes('SECRET'), r.message);
});

test('10 jsonld drops come before microdata drops', () => {
  const b = ld({ '@type': 'Product', sku: 'S' }) + microProduct(null, '9.00');
  assert.equal(get(b, 'extract.found').message, '0 products found; dropped: 1 jsonld Product without a name, 1 microdata Product without a name');
});
