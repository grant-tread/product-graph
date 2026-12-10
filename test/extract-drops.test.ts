import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonLdDrops, jsonLdExtractor } from '../src/extract/jsonld.ts';
import type { CaptureInput } from '../src/types.ts';

const U = 'https://shop.example.org/p/x';
const pg = (body: string): CaptureInput => ({ url: U, capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body });
const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const off = (o: unknown) => ld({ '@type': 'Product', name: 'A', offers: o });
const live = ld({ '@type': 'Product', name: 'Live', sku: 'L1', offers: { '@type': 'Offer', price: '5.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } });
const named = (n: number) => Array.from({ length: n }, (_, i) => ({ '@type': 'Product', name: `N${i}`, sku: `S${i}` }));
const nameless = (n: number) => Array.from({ length: n }, (_, i) => ({ '@type': 'Product', sku: `Z${i}` }));

// [label, input, [products, offers] dropped, [records, offers] the extractor returns (same as main)]
const cases: ReadonlyArray<readonly [string, CaptureInput, readonly [number, number], readonly [number, number]]> = [
  ['nameless product', pg(ld({ '@type': 'Product', sku: 'S' })), [1, 0], [0, 0]],
  ['min/max price offer', pg(off({ '@type': 'Offer', priceCurrency: 'USD', minPrice: '32.65', maxPrice: '489.99', availability: 'https://schema.org/InStock' })), [0, 1], [1, 0]],
  ['empty price', pg(off({ '@type': 'Offer', price: '', priceCurrency: 'SEK' })), [0, 1], [1, 0]],
  ['no currency', pg(off({ '@type': 'Offer', price: '5' })), [0, 1], [1, 0]],
  ['aggregate without inner offers', pg(off({ '@type': 'AggregateOffer', priceCurrency: 'EUR' })), [0, 1], [1, 0]],
  ['aggregate with one bad inner offer', pg(off({ '@type': 'AggregateOffer', offers: [{ '@type': 'Offer', price: '5', priceCurrency: 'EUR' }, { '@type': 'Offer', priceCurrency: 'EUR' }] })), [0, 1], [1, 1]],
  ['non-offers and unresolved ref', pg(off(['x', 5, { '@type': 'Thing' }, { '@id': '#nope' }])), [0, 0], [1, 0]],
  ['group with usable variants', pg(ld({ '@type': 'ProductGroup', name: 'G', hasVariant: [{ '@type': 'Product', sku: '1' }, { '@type': 'Product', name: 'V2' }] })), [0, 0], [2, 0]],
  ['nameless group', pg(ld({ '@type': 'ProductGroup', productGroupID: 'g' })), [1, 0], [0, 0]],
  ['mixed array', pg(ld([{ '@type': 'Product', sku: 'S' }, { '@type': 'Product', name: 'B', offers: [{ '@type': 'Offer', url: 'https://shop.example.org/a' }, { '@type': 'Offer', priceCurrency: 'EUR' }] }])), [1, 2], [1, 0]],
  ['type-only objects are references', pg(ld([{ '@type': 'Product' }, { '@type': 'Product', name: 'B', offers: [{ '@type': 'Offer' }] }])), [0, 0], [1, 0]],
  ['referenced priceless offer', pg(ld({ '@graph': [{ '@type': 'Product', name: 'B', offers: { '@id': '#o' } }, { '@type': 'Offer', '@id': '#o', priceCurrency: 'EUR' }] })), [0, 1], [1, 0]],
  ['60 nameless products', pg(ld(nameless(60))), [60, 0], [0, 0]],
  ['50 named then 10 nameless', pg(ld([...named(50), ...nameless(10)])), [0, 0], [50, 0]],
  ['invalid json block', pg('<script type="application/ld+json">{"@type":</script>'), [0, 0], [0, 0]],
  ['json body', { ...pg('{"@type":"Product","sku":"S"}'), contentType: 'application/json' }, [1, 0], [0, 0]],
  ['live product', pg(live), [0, 0], [1, 1]],
];

for (const [label, input, [products, offers], [records, offerTotal]] of cases) {
  test(`drops: ${label}`, () => {
    assert.deepEqual(jsonLdDrops(input), { products, offers });
    const rs = jsonLdExtractor.extract(input);
    assert.equal(rs.length, records);
    assert.equal(rs.reduce((n, r) => n + r.offers.length, 0), offerTotal);
  });
}

test('drops: the 50-record cap applies to kept records, not to drops', () => {
  const html = pg(ld(Array.from({ length: 60 }, (_, i) => ({ '@type': 'Product', name: `P${i}`, offers: { '@type': 'Offer', price: '', priceCurrency: 'EUR' } }))));
  assert.deepEqual(jsonLdDrops(html), { products: 0, offers: 50 });
  assert.equal(jsonLdExtractor.extract(html).length, 50);
});

test('drops: fast on one product with 5000 inline priceless offers', { timeout: 5000 }, () => {
  const html = off(Array.from({ length: 5000 }, () => ({ '@type': 'Offer', priceCurrency: 'EUR' })));
  assert.deepEqual(jsonLdDrops(pg(html)), { products: 0, offers: 5000 });
  const rs = jsonLdExtractor.extract(pg(html));
  assert.equal(rs.length, 1);
  assert.equal(rs[0]!.offers.length, 0);
});

test('drops: repeated calls share no state', () => {
  const p = pg(ld({ '@type': 'Product', sku: 'S' }));
  assert.deepEqual(jsonLdDrops(p), jsonLdDrops(p));
});

test('drops: an offer skipped by the reference budget is not counted', () => {
  const ids = Array.from({ length: 101 }, (_, i) => `#o${i}`);
  const offers = ids.map((id, i) => (i < 100 ? { '@type': 'Offer', '@id': id, price: '5', priceCurrency: 'EUR' } : { '@type': 'Offer', '@id': id, priceCurrency: 'EUR' }));
  const input = pg(ld({ '@graph': [{ '@type': 'Product', name: 'B', offers: ids.map((id) => ({ '@id': id })) }, ...offers] }));
  assert.deepEqual(jsonLdDrops(input), { products: 0, offers: 0 });
  const rs = jsonLdExtractor.extract(input);
  assert.equal(rs.length, 1);
  assert.equal(rs[0]!.offers.length, 100);
});

// R6 does not decide `offers: []`; the extractor treats an array as inner offers (none), so nothing is counted. Pinned as-is.
test('drops: an AggregateOffer with offers [] and no price counts nothing', () => {
  const input = pg(off({ '@type': 'AggregateOffer', priceCurrency: 'EUR', offers: [] }));
  assert.deepEqual(jsonLdDrops(input), { products: 0, offers: 0 });
  const rs = jsonLdExtractor.extract(input);
  assert.equal(rs.length, 1);
  assert.equal(rs[0]!.offers.length, 0);
});
