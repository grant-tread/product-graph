import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { jsonLdExtractor } from '../src/extract/jsonld.ts';
import { ValidationError } from '../src/validate.ts';

const load = (file: string, url: string, capturedAt: string, contentType: CaptureInput['contentType']): CaptureInput => ({
  url, capturedAt, contentType, body: readFileSync(new URL(`../fixtures/${file}`, import.meta.url), 'utf8'),
});
const lamp1 = load('lamp-2026-11-01.html', 'https://shop.example.com/p/aurora-table-lamp', '2026-11-01T10:00:00.000Z', 'text/html');
const lamp2 = load('lamp-2026-11-15.html', 'https://shop.example.com/p/aurora-table-lamp?utm_source=news#reviews', '2026-11-15T10:00:00.000Z', 'text/html');
const chair = load('chair-client-output.json', 'https://chairs.example.org/products/fjord', '2026-11-20T09:00:00.000Z', 'application/json');
const none = load('no-product.html', 'https://shop.example.com/blog/lighting-tips', '2026-11-01T10:00:00.000Z', 'text/html');

test('lamp 11-01 (inside @graph)', () => {
  const out = extractProducts(lamp1);
  assert.equal(out.length, 1);
  const r = out[0]!;
  assert.equal(r.name, 'Aurora Table Lamp');
  assert.equal(r.gtin, '04006381333931');
  assert.equal(r.brand, 'Lumina');
  assert.deepEqual(r.category, ['Lighting', 'Table Lamps']);
  assert.deepEqual(r.images, ['https://shop.example.com/img/aurora-1.jpg', 'https://shop.example.com/img/aurora-2.jpg']);
  assert.equal(r.offers.length, 1);
  assert.deepEqual(
    { ...r.offers[0]! },
    { price: '49.99', priceCurrency: 'USD', availability: 'InStock', seller: 'Example Home', url: 'https://shop.example.com/p/aurora-table-lamp' },
  );
  assert.deepEqual(r.source, { url: lamp1.url, capturedAt: lamp1.capturedAt, extractor: 'jsonld' });
});

test('lamp 11-15 (top-level, numeric price)', () => {
  const r = extractProducts(lamp2)[0]!;
  assert.equal(r.offers[0]!.price, '39.99');
  assert.equal(r.offers[0]!.availability, 'InStock');
  assert.equal(r.source.url, lamp2.url);
});

test('chair (bare JSON)', () => {
  const r = extractProducts(chair)[0]!;
  assert.equal(r.brand, 'Nordsit');
  assert.equal(r.mpn, 'FJ900-BLK');
  assert.equal(r.gtin, null);
  assert.equal(r.offers[0]!.price, '199');
  assert.equal(r.offers[0]!.priceCurrency, 'EUR');
  assert.equal(r.offers[0]!.availability, 'OutOfStock');
  assert.equal(r.offers[0]!.seller, null);
});

test('no product / malformed JSON gives []', () => {
  assert.deepEqual(extractProducts(none), []);
  assert.deepEqual(jsonLdExtractor.extract({ ...chair, body: '{nope' }), []);
});

test('offer rules: thousands commas, bad price or currency dropped', () => {
  const body = JSON.stringify({ '@type': ['Thing', 'Product'], name: ' X ', gtin8: '12345670', offers: [
    { '@type': 'Offer', price: '1,299.50', priceCurrency: 'USD' },
    { '@type': 'Offer', price: '12,34', priceCurrency: 'USD' },
    { '@type': 'Offer', price: '5', priceCurrency: 'usd' },
  ] });
  const r = jsonLdExtractor.extract({ ...chair, body })[0]!;
  assert.equal(r.name, 'X');
  assert.equal(r.gtin, '00000012345670');
  assert.deepEqual(r.offers.map((o) => o.price), ['1299.50']);
});

test('invalid input throws ValidationError', () => {
  assert.throws(() => extractProducts({ ...chair, url: 'nope' }), ValidationError);
});
