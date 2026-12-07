import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { microdataExtractor } from '../src/extract/microdata.ts';

const base: CaptureInput = { url: 'https://shop.example.com/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body: '' };
const run = (body: string, over: Partial<CaptureInput> = {}) => microdataExtractor.extract({ ...base, ...over, body });
const fixture = (f: string): string => readFileSync(new URL(`../fixtures/${f}`, import.meta.url), 'utf8');
const PRODUCT = '<div itemscope itemtype="https://schema.org/Product">';

test('realistic page: nested Offer and Brand, decoys ignored', () => {
  const r = run(fixture('microdata-lamp.html'));
  assert.equal(r.length, 1);
  const p = r[0]!;
  assert.equal(p.name, 'Nimbus & Co Desk Lamp');
  assert.equal(p.description, 'A dimmable lamp with a clamp.');
  assert.equal(p.sku, 'NIM-01');
  assert.equal(p.mpn, 'NM-100');
  assert.equal(p.gtin, '04006381333931');
  assert.equal(p.brand, 'Lumina');
  assert.deepEqual(p.category, ['Lighting', 'Desk Lamps']);
  assert.deepEqual(p.images, ['https://shop.example.com/img/nimbus-1.jpg', 'https://cdn.example.com/nimbus-2.jpg']);
  assert.deepEqual(p.offers.map((o) => ({ ...o })), [
    { price: '39.90', priceCurrency: 'USD', availability: 'InStock', seller: 'Example Store', url: 'https://shop.example.com/buy/nimbus' },
  ]);
  assert.equal(p.source.extractor, 'microdata');
});

test('two products on one page', () => {
  const r = run(fixture('microdata-two.html'));
  assert.deepEqual(r.map((p) => p.name), ['One', 'Two']);
  assert.equal(r[0]!.offers[0]!.priceCurrency, 'EUR');
});

test('AggregateOffer uses lowPrice', () => {
  const r = run(fixture('microdata-aggregate.html'));
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['12.50']);
});

test('AggregateOffer with nested Offers uses those', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><div itemprop="offers" itemscope itemtype="https://schema.org/AggregateOffer"><meta itemprop="lowPrice" content="1"><meta itemprop="priceCurrency" content="USD">
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="5"><meta itemprop="priceCurrency" content="USD"></div></div></div>`);
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['5']);
});

test('itemprop with several names', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><img itemprop="image thumbnailUrl" src="a.jpg"></div>`);
  assert.deepEqual(r[0]!.images, ['https://shop.example.com/p/a.jpg']);
});

test('unquoted, single-quoted, mixed-case attributes', () => {
  const r = run(`<DIV ITEMSCOPE ITEMTYPE='https://schema.org/Product'><META ITEMPROP=name CONTENT=Bare></DIV>`);
  assert.equal(r[0]!.name, 'Bare');
});

test('non-Product item ignored; nameless Product dropped', () => {
  assert.deepEqual(run('<div itemscope itemtype="https://schema.org/Person"><b itemprop="name">Pat</b></div>'), []);
  assert.deepEqual(run(`${PRODUCT}<b itemprop="sku">x</b></div>`), []);
});

test('unclosed and mis-nested tags', () => {
  const r = run(`${PRODUCT}<span itemprop="name">Open<div><p>`);
  assert.equal(r[0]!.name, 'Open');
});

test('non-html content type', () => {
  assert.deepEqual(run(`${PRODUCT}<b itemprop="name">A</b></div>`, { contentType: 'application/json' }), []);
});

test('JSON-LD still wins on lamp fixtures', () => {
  for (const f of ['lamp-2026-11-01.html', 'lamp-2026-11-15.html']) {
    const r = extractProducts({ ...base, body: fixture(f) });
    assert.equal(r[0]!.source.extractor, 'jsonld');
  }
});

const P = `${PRODUCT}<span itemprop="name">A</span></div>`;

test('flat sibling lists are not nesting', () => {
  for (const pre of [
    '<select>' + '<option>x'.repeat(80) + '</select>',
    '<ul>' + '<li>x'.repeat(70) + '</ul>',
    '<div>' + '<p>x'.repeat(70) + '</div>',
  ]) assert.equal(run(pre + P).length, 1);
});

test('Offer after an 80-option select inside a Product', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><select>${'<option>x'.repeat(80)}</select>
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="3"><meta itemprop="priceCurrency" content="USD"></div></div>`);
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['3']);
});

test('end tag recovers after depth overflow', () => {
  assert.equal(run('<div>'.repeat(100) + '</div>'.repeat(100) + P).length, 1);
});

test('empty comments <!--> and <!--->', () => {
  assert.equal(run('<!-->' + P + '<!-- c -->').length, 1);
  assert.equal(run('<!--->' + P + '<!-- c -->').length, 1);
});

test('entities decoded exactly once in URLs', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><img itemprop="image" src="/i?a=1&amp;amp;b=2">
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="3"><meta itemprop="priceCurrency" content="USD">
    <a itemprop="url" href="/b?q=a&amp;amp;x=1">b</a></div></div>`);
  assert.equal(r[0]!.offers[0]!.url, 'https://shop.example.com/b?q=a&amp;x=1');
  assert.equal(r[0]!.images[0], 'https://shop.example.com/i?a=1&amp;b=2');
});

test('attribute values are capped at 10000 chars', () => {
  const r = run(`${PRODUCT}<meta itemprop="name" content="${'n'.repeat(1_000_000)}"></div>`);
  assert.equal(r[0]!.name.length, 10000);
});

test('nested Brand name before Product name does not leak', () => {
  const r = run(`${PRODUCT}<div itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">Lumina</span></div><span itemprop="name">Lamp</span></div>`);
  assert.equal(r[0]!.name, 'Lamp');
  assert.equal(r[0]!.brand, 'Lumina');
});

test('extractProducts falls through to microdata without JSON-LD', () => {
  const r = extractProducts({ ...base, body: fixture('microdata-lamp.html') });
  assert.equal(r[0]!.source.extractor, 'microdata');
});

const named = `${PRODUCT}<b itemprop="name">A</b>`;
const hostile: Array<[string, () => string, (r: readonly unknown[]) => void]> = [
  ['100k unclosed products', () => PRODUCT.repeat(100_000), () => {}],
  ['200k nested divs', () => named + '<div>'.repeat(200_000), (r) => assert.equal(r.length, 1)],
  ['5M lt', () => '<'.repeat(5_000_000), (r) => assert.equal(r.length, 0)],
  ['3MB unterminated attr', () => `${named}<a href="` + 'x'.repeat(3_000_000), (r) => assert.equal(r.length, 1)],
  ['unterminated comment', () => `${named}<!-- ` + 'x'.repeat(1_000_000), (r) => assert.equal(r.length, 1)],
  ['100k images', () => named + '<img itemprop="image" src="/i/1.jpg">'.repeat(100_000), (r) => {
    assert.ok((r[0] as { images: unknown[] }).images.length <= 50);
  }],
  ['100k distinct images', () => named + Array.from({ length: 100_000 }, (_, i) => `<img itemprop="image" src="/i/${i}.jpg">`).join(''), (r) => {
    assert.equal((r[0] as { images: unknown[] }).images.length, 50);
  }],
  ['many closed products', () => `${named}</div>`.repeat(100_000), (r) => assert.equal(r.length, 50)],
];
for (const [name, make, check] of hostile) {
  test(`hostile: ${name}`, () => {
    const body = make();
    const t = Date.now();
    const r = run(body);
    assert.ok(Date.now() - t < 1000, `took ${Date.now() - t}ms`);
    check(r);
  });
}
