import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput } from '../src/types.ts';
import { microdataExtractor } from '../src/extract/microdata.ts';
import { extractProducts } from '../src/extract/index.ts';
import { cpuMs } from './cpu-time.ts';

const base: CaptureInput = { url: 'https://shop.example.com/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body: '' };
const run = (body: string) => microdataExtractor.extract({ ...base, body });
const prod = (type: string, inner: string): string => `<div itemscope itemtype="${type}"><span itemprop="name">A</span>${inner}</div>`;
const offer = (inner: string, type = 'https://schema.org/Offer'): string =>
  `<div itemprop="offers" itemscope itemtype="${type}">${inner}</div>`;
const meta = (k: string, v: string): string => `<meta itemprop="${k}" content="${v}">`;
const spec = (inner: string, attrs = 'itemscope itemtype="schema.org/PriceSpecification"'): string =>
  `<div itemprop="priceSpecification" ${attrs}>${inner}</div>`;
const prices = (body: string): string[] => run(body)[0]!.offers.map((o) => `${o.price} ${o.priceCurrency}`);

const SFCC = `<div itemscope itemtype="//schema.org/Product"><span itemprop="name">Hike Socks</span><div itemprop="offers" itemscope itemtype="schema.org/Offer"><meta itemprop="itemCondition" content="https://schema.org/NewCondition"><div itemprop="seller" itemscope itemtype="https://schema.org/Organization"><meta itemprop="name" content="Acme"></div><div itemprop="priceSpecification" itemscope itemtype="schema.org/PriceSpecification"><span itemprop="priceCurrency">USD</span><span itemprop="price">14.00</span><span itemprop="priceincents">1400</span></div><span itemprop="availability">InStock</span></div></div>`;

test('SFCC shape: bare and protocol-relative types, price in priceSpecification', () => {
  const r = run(SFCC);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.name, 'Hike Socks');
  assert.deepEqual(r[0]!.offers.map((o) => ({ ...o })), [{ price: '14.00', priceCurrency: 'USD', availability: 'InStock', seller: 'Acme', url: null }]);
});

test('BigCommerce shape: http offer with url and priceSpecification', () => {
  const html = prod('http://schema.org/Product', offer(
    `${meta('priceCurrency', 'USD')}${meta('url', '/socks')}` +
    spec(`${meta('price', '1795')}${meta('priceCurrency', 'USD')}${meta('valueAddedTaxIncluded', 'false')}`, 'itemscope itemtype="http://schema.org/PriceSpecification"'),
    'http://schema.org/Offer'));
  const r = run(html);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.offers.map((o) => ({ price: o.price, c: o.priceCurrency, url: o.url })), [{ price: '1795', c: 'USD', url: 'https://shop.example.com/socks' }]);
});

const FORMS = ['http://schema.org/', 'https://schema.org/', '//schema.org/', 'schema.org/',
  'http://www.schema.org/', 'https://www.schema.org/', '//www.schema.org/', 'www.schema.org/'];

test('every accepted itemtype form works for Product and Offer, any case', () => {
  for (const f of [...FORMS, 'HTTP://SCHEMA.ORG/']) {
    const html = prod(`${f}${f.startsWith('HTTP') ? 'PRODUCT' : 'Product'}`, offer(meta('price', '5') + meta('priceCurrency', 'EUR'), `${f}Offer`));
    assert.deepEqual(prices(html), ['5 EUR'], f);
  }
});

test('rejected itemtype forms are not products', () => {
  for (const t of ['https://notschema.org/Product', 'https://evil.example/schema.org/Product', 'http:schema.org/Product',
    'ftp://schema.org/Product', 'http://schema.org/Product/', 'http://schema.org/Product/x', 'schema.org/Products', 'Product', 'xschema.org/Product',
    'Pschema.org/roduct', 'Producthttps://schema.org/', 'https://schemaxorg/Product', 'https://www-schema.org/Product']) {
    assert.deepEqual(run(prod(t, '')), [], t);
  }
});

test('a rejected form on the Offer only gives a record without offers', () => {
  const r = run(prod('https://schema.org/Product', offer(meta('price', '5') + meta('priceCurrency', 'EUR'), 'https://notschema.org/Offer')));
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.offers, []);
});

test('nested product test accepts the new forms', () => {
  const html = prod('//schema.org/Product', `<div itemprop="isRelatedTo" itemscope itemtype="schema.org/Product">${meta('name', 'Inner')}</div>`);
  assert.deepEqual(run(html).map((p) => p.name), ['A']);
});

test('own price wins over priceSpecification', () => {
  assert.deepEqual(prices(prod('schema.org/Product', offer(meta('price', '2') + meta('priceCurrency', 'EUR') + spec(meta('price', '1') + meta('priceCurrency', 'EUR'))))), ['2 EUR']);
});

test('offer currency wins, spec currency fills in, spec currency is normalised', () => {
  const o = (cur: string, sc: string): string => prod('schema.org/Product', offer(cur + spec(meta('price', '59.00') + sc)));
  assert.deepEqual(prices(o(meta('priceCurrency', 'USD'), meta('priceCurrency', 'EUR'))), ['59.00 USD']);
  assert.deepEqual(prices(o('', meta('priceCurrency', 'EUR'))), ['59.00 EUR']);
  assert.deepEqual(prices(o('', meta('priceCurrency', ' eur '))), ['59.00 EUR']);
});

test('own price without own currency does not consult the spec', () => {
  assert.deepEqual(run(prod('schema.org/Product', offer(meta('price', '5') + spec(meta('priceCurrency', 'EUR')))))[0]!.offers, []);
});

test('bad spec entries are skipped in order', () => {
  const html = prod('schema.org/Product', offer(
    spec(meta('priceType', 'ListPrice') + meta('price', '1') + meta('priceCurrency', 'EUR')) +
    meta('priceSpecification', 'x') +
    spec(meta('price', 'abc') + meta('priceCurrency', 'EUR')) +
    spec(meta('price', '59.00') + meta('priceCurrency', 'EUR'))));
  assert.deepEqual(prices(html), ['59.00 EUR']);
});

test('priceType with empty content still skips the entry', () => {
  const html = prod('schema.org/Product', offer(
    spec(meta('priceType', '') + meta('price', '1') + meta('priceCurrency', 'EUR')) + spec(meta('price', '7') + meta('priceCurrency', 'EUR'))));
  assert.deepEqual(prices(html), ['7 EUR']);
});

test('only the first 10 spec entries are looked at', () => {
  const bad = spec(meta('price', 'abc') + meta('priceCurrency', 'EUR'));
  const good = spec(meta('price', '3') + meta('priceCurrency', 'EUR'));
  assert.deepEqual(prices(prod('schema.org/Product', offer(bad.repeat(9) + good))), ['3 EUR']);
  assert.deepEqual(run(prod('schema.org/Product', offer(bad.repeat(10) + good)))[0]!.offers, []);
});

test('spec without a price gives no offer', () => {
  assert.deepEqual(run(prod('schema.org/Product', offer(meta('priceCurrency', 'EUR') + spec(meta('priceCurrency', 'EUR')))))[0]!.offers, []);
});

test('untyped spec entry counts', () => {
  const html = prod('schema.org/Product', offer(spec(meta('price', '4') + meta('priceCurrency', 'EUR'), 'itemscope')));
  assert.deepEqual(prices(html), ['4 EUR']);
});

test('AggregateOffer takes its price from a spec only without lowPrice', () => {
  const agg = (inner: string): string => prod('schema.org/Product', offer(inner, 'schema.org/AggregateOffer'));
  assert.deepEqual(prices(agg(spec(meta('price', '9') + meta('priceCurrency', 'EUR')))), ['9 EUR']);
  assert.deepEqual(prices(agg(meta('lowPrice', '5') + meta('priceCurrency', 'EUR') + spec(meta('price', '9') + meta('priceCurrency', 'EUR')))), ['5 EUR']);
});

test('extractProducts end to end on the SFCC shape', () => {
  const r = extractProducts({ ...base, body: `<meta property="og:title" content="Hike Socks">${SFCC}` });
  assert.equal(r.length, 1);
  assert.equal(r[0]!.source.extractor, 'microdata');
  assert.equal(r[0]!.offers.length, 1);
});

test('hostile: 2000 offers with 20 price specifications each', () => {
  const sp = spec(meta('priceCurrency', 'EUR')).repeat(20);
  const body = prod('schema.org/Product', offer(sp).repeat(2000));
  let r: ReturnType<typeof run> = [];
  const ms = cpuMs(() => { r = run(body); });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.offers, []);
  assert.ok(ms < 2000, `cpu ${ms} ms`);
});

test('spec price is normalised by priceOf', () => {
  assert.deepEqual(prices(prod('schema.org/Product', offer(spec(meta('price', '1,795.00') + meta('priceCurrency', 'USD'))))), ['1795.00 USD']);
});

test('hostile: repeated priceSpecification names on one big spec stay fast', () => {
  const rep = (n: string): string => Array(10).fill(n).join(' ');
  const junk = '<meta itemprop="a b c d e f g h i j" content="">'.repeat(200);
  const bigSpec = `<div itemprop="${rep('priceSpecification')}" itemscope>${junk}</div>`;
  const inner = `<div itemprop="${rep('offers')}" itemscope itemtype="schema.org/Offer">${bigSpec}</div>`;
  const agg = `<div itemprop="${rep('offers')}" itemscope itemtype="schema.org/AggregateOffer">${inner}</div>`;
  const body = prod('schema.org/Product', agg.repeat(200));
  let r: ReturnType<typeof run> = [];
  const ms = cpuMs(() => { r = run(body); });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.offers, []);
  assert.ok(ms < 1500, `cpu ${ms} ms`);
});
