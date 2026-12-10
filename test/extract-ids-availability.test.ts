import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput } from '../src/types.ts';
import { jsonLdExtractor } from '../src/extract/jsonld.ts';
import { extractProducts } from '../src/extract/index.ts';
import { availabilityOf, gtinFrom, idText } from '../src/extract/normalize.ts';
import { productId } from '../src/graph/ids.ts';
import { auditPage } from '../src/audit/checks.ts';

const URL_ = 'https://shop.example.org/p/x';
const base: CaptureInput = { url: URL_, capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'application/json', body: '' };
const run = (obj: unknown) => jsonLdExtractor.extract({ ...base, body: JSON.stringify(obj) });
const html = (body: string): CaptureInput => ({ ...base, contentType: 'text/html', body: `<html><body>${body}</body></html>` });
const ldPage = (obj: unknown) => html(`<script type="application/ld+json">${JSON.stringify(obj)}</script><h1>Stol</h1><p>10 PLN</p>`);
const woo = { '@graph': [{ '@type': 'Product', name: 'Stol', sku: 5996, offers: { '@type': 'Offer', price: '10', priceCurrency: 'PLN' } }] };

test('idText strings', () => {
  assert.equal(idText(' x '), 'x');
  assert.equal(idText('  '), null);
  assert.equal(idText(''), null);
});

test('idText numbers', () => {
  assert.equal(idText(5996), '5996');
  assert.equal(idText(0), '0');
  assert.equal(idText(-0), '0');
  assert.equal(idText(9007199254740991), '9007199254740991');
});

test('idText refused', () => {
  for (const v of [5996.5, -1, -5, 2 ** 53, 1e21, Infinity, NaN, true, null, [5996], { value: 5996 }]) assert.equal(idText(v), null, String(v));
});

test('idText parsed forms', () => {
  const p = (s: string) => idText(JSON.parse(s));
  assert.equal(p('5.996e3'), '5996');
  assert.equal(p('12.0'), '12');
  assert.equal(p('9007199254740993'), null);
  assert.equal(p('1e999'), null);
  assert.equal(p('9007199254740991.4'), '9007199254740991'); // known limit: the fraction is lost before we see it
});

test('gtinFrom numbers', () => {
  assert.equal(gtinFrom(12345670), '00000012345670');
  assert.equal(gtinFrom(4006381333931), '04006381333931');
  assert.equal(gtinFrom(99999999999999), '99999999999999');
});

test('gtinFrom refused', () => {
  for (const v of [1234567.5, -12345670, 1.23456e21, 123456789012345]) assert.equal(gtinFrom(v), null, String(v));
});

test('WooCommerce numeric sku', () => {
  const r = run(woo);
  assert.equal(r[0]!.sku, '5996');
  assert.equal(productId(r[0]!), 'product:sku:shop.example.org:5996');
});

test('numeric mpn', () => {
  const r = run({ '@type': 'Product', name: 'A', brand: 'Acme', mpn: 12345 });
  assert.equal(r[0]!.mpn, '12345');
  assert.equal(productId(r[0]!), 'product:mpn:acme:12345');
});

test('odd numbers in a record', () => {
  const r = run({ '@type': 'Product', name: 'A', sku: 5996.5, mpn: -5 });
  assert.equal(r.length, 1);
  assert.equal(r[0]!.sku, null);
  assert.equal(r[0]!.mpn, null);
});

test('negative sku is dropped', () => {
  const r = run({ '@type': 'Product', name: 'A', sku: -1 });
  assert.equal(r.length, 1);
  assert.equal(r[0]!.sku, null);
});

test('variants with numeric sku', () => {
  const r = run({ '@type': 'ProductGroup', name: 'G', hasVariant: [{ '@type': 'Product', name: 'A', sku: 1 }, { '@type': 'Product', name: 'B', sku: 2 }] });
  assert.deepEqual(r.map((x) => x.sku), ['1', '2']);
});

test('string identifiers unchanged', () => {
  const r = run({ '@type': 'Product', name: 'A', sku: ' A-1 ', mpn: 'M' });
  assert.equal(r[0]!.sku, 'A-1');
  assert.equal(r[0]!.mpn, 'M');
});

test('name stays strict', () => {
  assert.equal(run({ '@type': 'Product', name: 5 }).length, 0);
});

test('audit: numeric sku identifies by sku', () => {
  const r = auditPage(ldPage(woo), undefined).find((c) => c.id === 'identity.key')!;
  assert.deepEqual([r.status, r.value], ['warn', 'sku']);
  assert.equal(r.message, 'product identified by sku');
});

test('availability names', () => {
  for (const n of ['MadeToOrder', 'Reserved']) {
    for (const v of [n, `https://schema.org/${n}`, `http://schema.org/${n}`]) assert.equal(availabilityOf(v), n);
  }
});

test('availability text forms', () => {
  assert.equal(availabilityOf('Made to order'), 'MadeToOrder');
  assert.equal(availabilityOf('made_to_order'), 'MadeToOrder');
  assert.equal(availabilityOf('RESERVED'), 'Reserved');
  assert.equal(availabilityOf('https://schema.org/Maybe'), null);
});

test('JSON-LD offer MadeToOrder', () => {
  const r = run({ '@type': 'Product', name: 'A', offers: { '@type': 'Offer', price: '5', priceCurrency: 'USD', availability: 'https://schema.org/MadeToOrder' } });
  assert.equal(r[0]!.offers[0]!.availability, 'MadeToOrder');
});

const micro = `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Widget</span>` +
  `<div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="5"><meta itemprop="priceCurrency" content="USD">` +
  `<link itemprop="availability" href="https://schema.org/Reserved"></div></div>`;

test('microdata offer Reserved', () => {
  const r = extractProducts(html(micro));
  assert.equal(r[0]!.offers[0]!.availability, 'Reserved');
});

test('audit: MadeToOrder counts as availability', () => {
  const p = ldPage({ '@type': 'Product', name: 'Stol', offers: { '@type': 'Offer', price: '10', priceCurrency: 'PLN', availability: 'https://schema.org/MadeToOrder' } });
  const r = auditPage(p, undefined).find((c) => c.id === 'offer.availability')!;
  assert.deepEqual([r.status, r.value], ['pass', 1]);
  assert.equal(r.message, '1 of 1 offers state availability');
});
