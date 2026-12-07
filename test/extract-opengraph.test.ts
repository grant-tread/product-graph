import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { openGraphExtractor } from '../src/extract/opengraph.ts';

const base: CaptureInput = { url: 'https://shop.example.org/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body: '' };
const run = (body: string, contentType: CaptureInput['contentType'] = 'text/html') =>
  openGraphExtractor.extract({ ...base, body, contentType });
const m = (k: string, v: string) => `<meta property="${k}" content="${v}">`;
const fixture = (f: string): string => readFileSync(new URL(`../fixtures/${f}`, import.meta.url), 'utf8');

test('full product page', () => {
  const [r] = run(fixture('og-product.html'));
  assert.ok(r);
  assert.equal(r.name, 'Nimbus Kettle & Stand');
  assert.equal(r.description, 'A 1.7L kettle & stand. Quiet boil.');
  assert.deepEqual(r.images, ['https://shop.example.org/img/nimbus-1.jpg', 'https://shop.example.org/img/nimbus-2.jpg']);
  assert.equal(r.brand, 'Nimbus');
  assert.equal(r.sku, 'NK-100');
  assert.equal(r.mpn, 'MPN-77');
  assert.equal(r.gtin, '04006381333931');
  assert.deepEqual(r.category, ['Kitchen', 'Kettles']);
  assert.deepEqual(r.offers.map((o) => ({ ...o })), [{
    price: '1299.00', priceCurrency: 'USD', availability: 'InStock', seller: 'Example Kitchen', url: 'https://shop.example.org/p/nimbus',
  }]);
  assert.equal(r.source.extractor, 'opengraph');
});

test('og:type website -> []', () => {
  assert.deepEqual(run(m('og:type', 'website') + m('og:title', 'X')), []);
});

test('price amount without og:type applies (legacy og:price too)', () => {
  const r = run(m('og:title', 'X') + m('og:price:amount', '5') + m('og:price:currency', 'eur'));
  assert.equal(r[0]?.offers[0]?.priceCurrency, 'EUR');
});

test('missing og:title -> []', () => {
  assert.deepEqual(run(m('og:type', 'product')), []);
});

test('invalid currency -> record without offers', () => {
  const r = run(m('og:type', 'product') + m('og:title', 'X') + m('product:price:amount', '5') + m('product:price:currency', 'dollars'));
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.offers, []);
});

test('first value wins; script and comments ignored', () => {
  const r = run(`<!-- ${m('og:title', 'C')} --><script>${m('og:title', 'S')}</script>${m('og:type', 'product')}${m('og:title', 'A')}${m('og:title', 'B')}`);
  assert.equal(r[0]?.name, 'A');
});

test('application/json -> []', () => {
  assert.deepEqual(run(m('og:type', 'product') + m('og:title', 'X'), 'application/json'), []);
});

test('hostile inputs finish fast without throwing', () => {
  const cases: Record<string, string> = {
    manyMeta: '<meta property="og:image" content="/a">'.repeat(100_000),
    unterminatedContent: '<meta property="og:title" content="' + 'a'.repeat(3_000_000),
    noClose: '<meta'.repeat(1_000_000),
    lt: '<'.repeat(5_000_000),
    ltScript: '<script'.repeat(500_000),
  };
  for (const [name, body] of Object.entries(cases)) {
    const t = Date.now();
    assert.doesNotThrow(() => run(body), name);
    assert.ok(Date.now() - t < 1000, `${name} took ${Date.now() - t}ms`);
  }
});

test('JSON-LD still wins on lamp fixtures', () => {
  for (const f of ['lamp-2026-11-01.html', 'lamp-2026-11-15.html']) {
    const out = extractProducts({ ...base, body: fixture(f) });
    assert.equal(out[0]?.source.extractor, 'jsonld');
  }
});
