import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput } from '../src/types.ts';
import { jsonLdExtractor } from '../src/extract/jsonld.ts';
import { microdataExtractor } from '../src/extract/microdata.ts';
import { openGraphExtractor } from '../src/extract/opengraph.ts';

const at = '2026-11-20T09:00:00.000Z';
const url = 'https://shop.example.org/p/x';
type Pairs = ReadonlyArray<readonly [string, unknown]>;

const jsonld = (pairs: Pairs): string | null =>
  jsonLdExtractor.extract({
    url, capturedAt: at, contentType: 'application/json',
    body: JSON.stringify({ '@type': 'Product', name: 'A', ...Object.fromEntries(pairs) }),
  } as CaptureInput)[0]!.gtin;

const microdata = (pairs: Pairs): string | null =>
  microdataExtractor.extract({
    url, capturedAt: at, contentType: 'text/html',
    body: `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">A</span>${
      pairs.map(([k, v]) => `<meta itemprop="${k}" content="${String(v)}">`).join('')}</div>`,
  } as CaptureInput)[0]!.gtin;

const og = (pairs: Pairs): string | null =>
  openGraphExtractor.extract({
    url, capturedAt: at, contentType: 'text/html',
    body: `<meta property="og:type" content="product"><meta property="og:title" content="A">${
      pairs.map(([k, v]) => `<meta property="${k}" content="${String(v)}">`).join('')}`,
  } as CaptureInput)[0]!.gtin;

const GOOD = '4006381333948';
const GOOD_OUT = '04006381333948';
const OTHER_OUT = '04006381333931';

const suites: ReadonlyArray<readonly [string, (p: Pairs) => string | null, string, string]> = [
  ['jsonld', jsonld, 'gtin', 'gtin13'],
  ['microdata', microdata, 'gtin', 'gtin13'],
  ['opengraph', og, 'product:gtin', 'product:ean'],
];

for (const [name, run, first, later] of suites) {
  test(`${name}: empty first key falls through to later key`, () => {
    assert.equal(run([[first, ''], [later, GOOD]]), GOOD_OUT);
  });
  test(`${name}: whitespace-only first key falls through`, () => {
    assert.equal(run([[first, '   '], [later, GOOD]]), GOOD_OUT);
  });
  test(`${name}: too-few-digits first key falls through`, () => {
    assert.equal(run([[first, '12345'], [later, GOOD]]), GOOD_OUT);
  });
  test(`${name}: valid first key wins over valid later key`, () => {
    assert.equal(run([[first, '4006381333931'], [later, GOOD]]), OTHER_OUT);
  });
  test(`${name}: all keys unusable gives null`, () => {
    assert.equal(run([[first, ''], [later, '123']]), null);
  });
}

test('jsonld: object and null first keys fall through', () => {
  assert.equal(jsonld([['gtin', { value: GOOD }], ['gtin13', GOOD]]), GOOD_OUT);
  assert.equal(jsonld([['gtin', null], ['gtin14', GOOD]]), GOOD_OUT);
});

test('jsonld: first usable key is found past several unusable ones', () => {
  assert.equal(jsonld([['gtin', ''], ['gtin14', ' '], ['gtin13', 'x'], ['gtin12', '036000291452']]), '00036000291452');
});

test('opengraph: later keys in order, upc last', () => {
  assert.equal(og([['product:gtin', ''], ['product:ean', ''], ['product:upc', '036000291452']]), '00036000291452');
});
