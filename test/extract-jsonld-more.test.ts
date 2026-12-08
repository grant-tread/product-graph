import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { jsonLdExtractor } from '../src/extract/jsonld.ts';
import { validateProductRecord } from '../src/validate.ts';
import { cpuMs } from './cpu-time.ts';

const base: CaptureInput = { url: 'https://shop.example.org/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'application/json', body: '' };
const run = (json: unknown) => {
  const out = jsonLdExtractor.extract({ ...base, body: JSON.stringify(json) });
  for (const r of out) validateProductRecord(r);
  return out;
};
const fixture = (f: string, url: string): CaptureInput =>
  ({ ...base, url, contentType: 'text/html', body: readFileSync(new URL(`../fixtures/${f}`, import.meta.url), 'utf8') });
const offer = (price: string) => ({ '@type': 'Offer', price, priceCurrency: 'USD' });

test('AggregateOffer: lowPrice only', () => {
  const r = run({ '@type': 'Product', name: 'A', offers: { '@type': 'AggregateOffer', lowPrice: '9.5', priceCurrency: 'USD', availability: 'https://schema.org/InStock' } });
  assert.deepEqual(r[0]!.offers.map((o) => ({ ...o })), [{ price: '9.5', priceCurrency: 'USD', availability: 'InStock', seller: null, url: null }]);
});

test('AggregateOffer: nested offers used instead', () => {
  const r = run({ '@type': 'Product', name: 'A', offers: { '@type': 'AggregateOffer', lowPrice: '1', priceCurrency: 'USD', offers: [offer('5'), offer('6'), { '@type': 'AggregateOffer', lowPrice: '1', priceCurrency: 'USD' }] } });
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['5', '6']);
});

test('AggregateOffer: no price is dropped', () => {
  const r = run({ '@type': 'Product', name: 'A', offers: [{ '@type': 'AggregateOffer', priceCurrency: 'USD' }] });
  assert.deepEqual(r[0]!.offers, []);
});

test('aggregate fixture', () => {
  const r = extractProducts(fixture('jsonld-aggregate.html', 'https://shop.example.org/p/kettle'));
  assert.equal(r[0]!.offers[0]!.price, '24.50');
  assert.equal(r[0]!.offers[0]!.priceCurrency, 'GBP');
});

test('variants fixture: @id refs in @graph, inheritance, no sku/gtin/offers inheritance', () => {
  const r = extractProducts(fixture('jsonld-variants.html', 'https://shop.example.org/p/tern'));
  assert.deepEqual(r.map((x) => x.name), ['Tern Jacket Red', 'Tern Jacket']);
  const [red, blue] = r;
  assert.equal(red!.brand, 'Tern');
  assert.deepEqual(red!.category, ['Apparel', 'Jackets']);
  assert.deepEqual(red!.images, ['https://shop.example.org/img/tern.jpg']);
  assert.equal(red!.description, 'Packable rain jacket.');
  assert.equal(red!.sku, 'TERN-R');
  assert.equal(red!.gtin, '04006381333931');
  assert.equal(blue!.sku, 'TERN-B');
  assert.equal(blue!.gtin, null);
  assert.equal(blue!.offers[0]!.availability, 'OutOfStock');
});

test('ProductGroup with inline variants; own fields win, offers not inherited', () => {
  const r = run({
    '@type': 'ProductGroup', name: 'G', brand: 'B', image: '/g.jpg', sku: 'G-SKU', gtin: '12345670', offers: offer('1'),
    hasVariant: [{ '@type': 'Product', name: 'V1', brand: 'Own' }, { '@type': 'Product', name: 'V2' }],
  });
  assert.deepEqual(r.map((x) => x.name), ['V1', 'V2']);
  assert.deepEqual(r.map((x) => x.brand), ['Own', 'B']);
  assert.deepEqual(r[0]!.images, ['https://shop.example.org/g.jpg']);
  for (const v of r) { assert.equal(v.sku, null); assert.equal(v.gtin, null); assert.deepEqual(v.offers, []); }
});

test('variant also standalone is emitted once, with inheritance, in first-sighting order', () => {
  const v = { '@type': 'Product', '@id': '#v', sku: 'S' };
  const r = run({ '@graph': [v, { '@type': 'ProductGroup', name: 'G', hasVariant: [{ '@id': '#v' }] }, { '@type': 'Product', name: 'Z' }] });
  assert.deepEqual(r.map((x) => x.name), ['G', 'Z']);
  assert.equal(r[0]!.sku, 'S');
});

test('group without usable variants is emitted itself', () => {
  const r = run({ '@type': 'ProductGroup', name: 'Solo', sku: 'X', hasVariant: [{ '@id': '#missing' }, 'junk'] });
  assert.deepEqual(r.map((x) => [x.name, x.sku]), [['Solo', 'X']]);
});

test('isVariantOf inherits (inline and by @id)', () => {
  const group = { '@type': 'ProductGroup', '@id': '#g', name: 'G', brand: 'B' };
  const r = run({ '@graph': [group, { '@type': 'Product', name: 'P1', isVariantOf: { '@id': '#g' } }, { '@type': 'Product', name: 'P2', isVariantOf: group }] });
  // a group reached only through isVariantOf is not also emitted itself
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['P1', 'B'], ['P2', 'B']]);
});

test('isVariantOf inherits category and images', () => {
  const g = { '@type': 'ProductGroup', '@id': '#g', name: 'G', category: 'A > B', image: '/g.jpg' };
  const r = run({ '@graph': [{ '@type': 'Product', name: 'P', isVariantOf: { '@id': '#g' } }, g] });
  assert.deepEqual(r.map((x) => [x.name, x.category, x.images]), [['P', ['A', 'B'], ['https://shop.example.org/g.jpg']]]);
});

test('group listed before its standalone variant: order is first sighting', () => {
  const r = run({ '@graph': [
    { '@type': 'Product', name: 'First' },
    { '@type': 'ProductGroup', name: 'G', brand: 'B', hasVariant: [{ '@id': '#v' }, { '@type': 'Product', name: 'Inline' }] },
    { '@type': 'Product', '@id': '#v', name: 'V' },
  ] });
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['First', null], ['V', 'B'], ['Inline', 'B']]);
});

test('variant listed in two groups is emitted once, with the first group', () => {
  const v = { '@type': 'Product', '@id': '#v', name: 'V' };
  const r = run({ '@graph': [
    v,
    { '@type': 'ProductGroup', name: 'G1', brand: 'One', hasVariant: [{ '@id': '#v' }] },
    { '@type': 'ProductGroup', name: 'G2', brand: 'Two', hasVariant: [{ '@id': '#v' }] },
  ] });
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['V', 'One']]);
});

test('hasVariant pointing at a ProductGroup is ignored', () => {
  const r = run({ '@graph': [
    { '@type': 'ProductGroup', '@id': '#a', name: 'A', hasVariant: [{ '@id': '#b' }] },
    { '@type': 'ProductGroup', '@id': '#b', name: 'B', hasVariant: [{ '@id': '#a' }, { '@type': 'ProductGroup', name: 'C' }] },
  ] });
  assert.deepEqual(r.map((x) => x.name), ['A', 'B']);
});

test('priceCurrency must be valid as written', () => {
  const r = run({ '@type': 'Product', name: 'A', offers: [offer('1'), { ...offer('2'), priceCurrency: ' USD ' }, { ...offer('3'), priceCurrency: 'usd' }] });
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['1']);
});

test('objects in scalar fields never throw', () => {
  const o = { toString: 1, valueOf: 1 };
  const r = run({ '@type': 'Product', name: 'x', gtin: o, gtin13: o, sku: o, mpn: o, brand: o, category: o, image: o, description: o,
    offers: { '@type': 'Offer', price: o, priceCurrency: o, availability: o, seller: o, url: o } });
  assert.equal(r.length, 1);
  assert.equal(r[0]!.gtin, null);
});

test('many products pointing at one group with many images stay linear', () => {
  const image = Array.from({ length: 3000 }, (_, i) => `/i${i}.jpg`);
  const nodes = Array.from({ length: 3000 }, () => ({ '@type': 'Product', isVariantOf: { '@id': 'g' } }));
  const body = JSON.stringify({ '@graph': [{ '@type': 'ProductGroup', '@id': 'g', image }, ...nodes] });
  const ms = cpuMs(() => jsonLdExtractor.extract({ ...base, body }));
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms of CPU`);
});

test('hasVariant capped at 100 items', () => {
  const hasVariant = [...Array.from({ length: 100 }, () => 'junk'), ...Array.from({ length: 50 }, (_, i) => ({ '@type': 'Product', name: `V${i}` }))];
  const r = run({ '@type': 'ProductGroup', name: 'G', hasVariant });
  assert.deepEqual(r.map((x) => x.name), ['G']); // the 50 real variants sit past item 100
});

test('self-referencing @id cycle terminates', () => {
  const r = run({ '@graph': [
    { '@type': 'ProductGroup', '@id': '#g', name: 'G', hasVariant: [{ '@id': '#g' }] },
    { '@type': 'Product', '@id': '#p', name: 'P', isVariantOf: { '@id': '#p' } },
  ] });
  assert.deepEqual(r.map((x) => x.name), ['G', 'P']);
});

test('at most 50 products per page', () => {
  const r = run(Array.from({ length: 80 }, (_, i) => ({ '@type': 'Product', name: `P${i}` })));
  assert.equal(r.length, 50);
});

test('lamp fixtures unchanged', () => {
  const r = extractProducts(fixture('lamp-2026-11-01.html', 'https://shop.example.com/p/aurora-table-lamp'));
  assert.equal(r.length, 1);
  assert.equal(r[0]!.offers[0]!.price, '49.99');
});

// ---- T47a: Stryker gap tests ----
const P = { '@type': 'Product', name: 'A' };
const html = (tag: string, body: string): CaptureInput => ({ ...base, contentType: 'text/html', body: `${tag}${body}</script>` });
const names = (i: CaptureInput) => jsonLdExtractor.extract(i).map((x) => x.name);
const LD = '<script type="application/ld+json"';

test('ld script type attribute: spaces around =, unquoted forms', () => {
  const j = JSON.stringify(P);
  assert.deepEqual(names(html('<script type = "application/ld+json">', j)), ['A']);
  assert.deepEqual(names(html("<script type\t=\t'application/ld+json'>", j)), ['A']);
  assert.deepEqual(names(html('<script type=application/ld+json defer>', j)), ['A']);
  assert.deepEqual(names(html('<script type=application/ld+json>', j)), ['A']);
  assert.deepEqual(names(html('<script type=application/ld+jsonx>', j)), []);
});

test('priceCurrency with one stray space is no offer', () => {
  for (const c of [' USD', 'USD ', 'USDX', 'XUSD']) {
    assert.deepEqual(run({ ...P, offers: { ...offer('1'), priceCurrency: c } })[0]!.offers, [], c);
  }
});

test('an Offer uses price, not lowPrice', () => {
  const r = run({ ...P, offers: { '@type': 'Offer', lowPrice: '1', price: '2', priceCurrency: 'USD' } });
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['2']);
});

test('no group and no category gives an empty category list', () => {
  assert.deepEqual([...run(P)[0]!.category], []);
});

const wrapArr = (n: number, x: unknown): unknown => { let r = x; for (let i = 0; i < n; i++) r = [r]; return r; };
const wrapGraph = (n: number, x: unknown): unknown => { let r = x; for (let i = 0; i < n; i++) r = { '@graph': r }; return r; };

test('depth limit is exact: 64 levels found, 65 not (arrays and @graph)', () => {
  assert.deepEqual(run(wrapArr(64, P)).map((x) => x.name), ['A']);
  assert.deepEqual(run(wrapArr(65, P)), []);
  assert.deepEqual(run(wrapGraph(64, P)).map((x) => x.name), ['A']);
  assert.deepEqual(run(wrapGraph(65, P)), []);
});

test('two nodes with one @id: a reference resolves to the first', () => {
  const r = run({ '@graph': [
    { '@type': 'ProductGroup', name: 'G', brand: 'B', hasVariant: [{ '@id': '#v' }] },
    { '@type': 'Product', '@id': '#v', name: 'V1' },
    { '@type': 'Product', '@id': '#v', name: 'V2' },
  ] });
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['V1', 'B'], ['V2', null]]);
});

test('inline typed variant or group with an unknown @id is still used', () => {
  assert.deepEqual(run({ '@type': 'ProductGroup', name: 'G', hasVariant: [{ '@type': 'Product', '@id': '#nope', name: 'V' }] }).map((x) => x.name), ['V']);
  const r = run({ '@type': 'Product', name: 'P', isVariantOf: { '@type': 'ProductGroup', '@id': '#nope', name: 'G', brand: 'B' } });
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['P', 'B']]);
});

test('an untyped object in hasVariant is not a variant', () => {
  assert.deepEqual(run({ '@type': 'ProductGroup', name: 'G', hasVariant: [{ name: 'X' }] }).map((x) => x.name), ['G']);
});

test('hasVariant as a single object', () => {
  assert.deepEqual(run({ '@type': 'ProductGroup', name: 'G', hasVariant: { '@type': 'Product', name: 'V' } }).map((x) => x.name), ['V']);
});

test('a plain Product with hasVariant is not a group', () => {
  const r = run({ '@graph': [
    { '@type': 'Product', name: 'P', brand: 'PB', hasVariant: [{ '@id': '#o' }] },
    { '@type': 'Product', '@id': '#o', name: 'O' },
  ] });
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['P', 'PB'], ['O', null]]);
});

test('a variant keeps the group that lists it, not its isVariantOf', () => {
  const r = run({ '@graph': [
    { '@type': 'ProductGroup', name: 'A', brand: 'BA', hasVariant: [{ '@id': '#v' }] },
    { '@type': 'ProductGroup', '@id': '#b', name: 'B', brand: 'BB' },
    { '@type': 'Product', '@id': '#v', name: 'V', isVariantOf: { '@id': '#b' } },
  ] });
  assert.deepEqual(r.map((x) => [x.name, x.brand]), [['V', 'BA'], ['B', 'BB']]);
});

test('a group with isVariantOf another group is still emitted', () => {
  const r = run({ '@graph': [
    { '@type': 'ProductGroup', '@id': '#g1', name: 'G1' },
    { '@type': 'ProductGroup', name: 'G2', isVariantOf: { '@id': '#g1' } },
  ] });
  assert.deepEqual(r.map((x) => x.name), ['G1', 'G2']);
});

test('isVariantOf pointing at a plain Product inherits nothing', () => {
  const r = run({ '@type': 'Product', name: 'P', isVariantOf: { '@type': 'Product', name: 'Q', brand: 'QB' } });
  assert.equal(r[0]!.brand, null);
});

test('one group with 60 variants gives 50 records', () => {
  const hasVariant = Array.from({ length: 60 }, (_, i) => ({ '@type': 'Product', name: `V${i}` }));
  assert.equal(run({ '@type': 'ProductGroup', name: 'G', hasVariant }).length, 50);
});

test('script opener length limit is exact (1000 ok, 1001 skipped)', () => {
  const j = JSON.stringify(P);
  const opener = (len: number) => LD + ' '.repeat(len - LD.length); // '>' sits at index len
  assert.deepEqual(names(html(`${opener(1000)}>`, j)), ['A']);
  assert.deepEqual(names(html(`${opener(1001)}>`, j)), []);
});

test('an ld script after long padding is still found', () => {
  assert.deepEqual(names(html(`<p>${'x'.repeat(1200)}</p>${LD}>`, JSON.stringify(P))), ['A']);
});

test('only the opener is checked for the ld type', () => {
  const i = { ...base, contentType: 'text/html', body: `<script>${JSON.stringify(P)}</script>${LD}>{}</script>` };
  assert.deepEqual(names(i), []);
});

test('an unterminated ld script gives nothing and does not throw', () => {
  assert.deepEqual(names({ ...base, contentType: 'text/html', body: `${LD}>${JSON.stringify(P)}` }), []);
});

test('extractor name is jsonld', () => {
  assert.equal(jsonLdExtractor.name, 'jsonld');
});

test('two ld scripts of 30 products give 50', () => {
  const s = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ '@type': 'Product', name: `P${i}` })));
  const r = jsonLdExtractor.extract({ ...base, contentType: 'text/html', body: `${LD}>${s}</script>${LD}>${s}</script>` });
  assert.equal(r.length, 50);
});

test('unquoted ld type may end at a slash', () => {
  assert.deepEqual(names(html('<script type=application/ld+json/>', JSON.stringify(P))), ['A']);
});

test('script opener needs a delimiter after the tag name', () => {
  assert.deepEqual(names(html('<scriptx type="application/ld+json">', JSON.stringify(P))), []);
});

test('a closing tag with a space still closes an ld script', () => {
  const i = { ...base, contentType: 'text/html', body: `${LD}>${JSON.stringify(P)}</script >` };
  assert.deepEqual(names(i), ['A']);
});

test('hasVariant limit is exact: entry 100 is used, entry 101 is not', () => {
  const group = (junk: number) => ({ '@type': 'ProductGroup', name: 'G', hasVariant: [...Array.from({ length: junk }, () => ({ name: 'x' })), { '@type': 'Product', name: 'V' }] });
  assert.deepEqual(run(group(99)).map((x) => x.name), ['V']);
  assert.deepEqual(run(group(100)).map((x) => x.name), ['G']);
});

test('a variant with exactly one own image keeps it', () => {
  const r = run({ '@type': 'ProductGroup', name: 'G', image: '/g.jpg', hasVariant: [{ '@type': 'Product', name: 'V', image: '/v.jpg' }] });
  assert.deepEqual(r[0]!.images, ['https://shop.example.org/v.jpg']);
});

// ---- T52: full type URLs, priceSpecification, mainEntity ----
const prod = (extra: Record<string, unknown>) => ({ '@type': 'Product', name: 'A', ...extra });
const priced = (r: ReturnType<typeof run>) => r[0]!.offers.map((o) => `${o.price} ${o.priceCurrency}`);

test('full schema.org type URLs match, as string or in an array', () => {
  for (const [p, o] of [['http://schema.org/Product', 'https://schema.org/Offer'], [['Thing', 'https://schema.org/Product'], ['http://schema.org/Offer']]] as const) {
    const r = run({ '@type': p, name: 'A', offers: { '@type': o, price: '59.00', priceCurrency: 'EUR' } });
    assert.deepEqual(priced(r), ['59.00 EUR']);
  }
});

test('schema: prefixed and look-alike types stay unmatched', () => {
  assert.deepEqual(run({ '@type': 'schema:Product', name: 'A' }), []);
  assert.deepEqual(run({ '@type': 'http://schema.org/Products', name: 'A' }), []);
  assert.deepEqual(run({ '@type': 'ftp://schema.org/Product', name: 'A' }), []);
});

test('priceSpecification object or array supplies price and currency', () => {
  const spec = { '@type': 'PriceSpecification', price: '59.00', priceCurrency: 'EUR' };
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceSpecification: spec } }))), ['59.00 EUR']);
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceSpecification: [spec] } }))), ['59.00 EUR']);
});

test('priceSpecification: offer currency wins, spec currency fills in', () => {
  const spec = { price: '59.00', priceCurrency: 'EUR' };
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceCurrency: 'USD', priceSpecification: spec } }))), ['59.00 USD']);
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceCurrency: 'usd', priceSpecification: spec } }))), ['59.00 EUR']);
  assert.deepEqual(run(prod({ offers: { '@type': 'Offer', priceSpecification: { price: '1', priceCurrency: 'eur' } } }))[0]!.offers, []);
});

test('priceSpecification array skips priceType entries, non-objects and bad prices', () => {
  const specs = [{ priceType: 'https://schema.org/ListPrice', price: '99', priceCurrency: 'EUR' }, 'x', { price: 'abc', priceCurrency: 'EUR' }, { price: '59.00', priceCurrency: 'EUR' }];
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceSpecification: specs } }))), ['59.00 EUR']);
});

test('own price wins over priceSpecification', () => {
  const o = { '@type': 'Offer', price: '2', priceCurrency: 'EUR', priceSpecification: { price: '1', priceCurrency: 'EUR' } };
  assert.deepEqual(priced(run(prod({ offers: o }))), ['2 EUR']);
});

test('priceSpecification without a price gives no offer', () => {
  const o = { '@type': 'Offer', priceCurrency: 'EUR', priceSpecification: { priceCurrency: 'EUR' } };
  assert.deepEqual(run(prod({ offers: o }))[0]!.offers, []);
});

test('priceSpecification reads at most 10 entries', () => {
  const filler = Array.from({ length: 9 }, () => ({ priceType: 'x', price: '9', priceCurrency: 'EUR' }));
  const good = { price: '1', priceCurrency: 'EUR' };
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceSpecification: [...filler, good] } }))), ['1 EUR']);
  assert.deepEqual(run(prod({ offers: { '@type': 'Offer', priceSpecification: [...filler, filler[0], good] } }))[0]!.offers, []);
});

test('Product under mainEntity is found', () => {
  assert.deepEqual(priced(run({ '@type': 'WebPage', mainEntity: prod({ offers: offer('5') }) })), ['5 USD']);
});

const stubs = [{ '@id': '#v1' }, { '@id': '#v1', '@type': 'Product' }, { '@id': '#v1', '@context': 'https://schema.org' }];
for (const stub of stubs) {
  test(`a mainEntity reference stub ${JSON.stringify(stub)} never shadows the full node (WebPage first or last)`, () => {
    const v1 = { '@type': 'Product', '@id': '#v1', name: 'V1', sku: 'S1', offers: offer('59.00') };
    const group = { '@type': 'ProductGroup', '@id': '#g', name: 'G', brand: 'Acme', hasVariant: [{ '@id': '#v1' }] };
    const page = { '@type': 'WebPage', mainEntity: stub };
    // The variant inherits the group's brand and the group is not emitted on its own.
    for (const graph of [[page, group, v1], [group, v1, page]]) {
      assert.deepEqual(run({ '@graph': graph }).map((x) => [x.name, x.offers.length, x.brand]), [['V1', 1, 'Acme']]);
    }
  });
}

test('priceType: null still marks a priceSpecification entry as skipped', () => {
  const specs = [{ priceType: null, price: '99', priceCurrency: 'EUR' }, { price: '59.00', priceCurrency: 'EUR' }];
  assert.deepEqual(priced(run(prod({ offers: { '@type': 'Offer', priceSpecification: specs } }))), ['59.00 EUR']);
});

test('mainEntity depth limit: 64 levels found, 65 not', () => {
  const nest = (n: number): unknown => {
    let node: unknown = prod({});
    for (let i = 0; i < n; i++) node = { '@type': 'WebPage', mainEntity: node };
    return node;
  };
  assert.equal(run(nest(64)).length, 1);
  assert.equal(run(nest(65)).length, 0);
});
