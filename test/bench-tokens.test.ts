import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHECKS } from '../src/bench/types.ts';
import type { CheckId } from '../src/bench/types.ts';
import { estTokens, jsonLdText, priceIndex, productFile, visibleText } from '../src/bench/tokens.ts';
import type { ProductRecord } from '../src/types.ts';

test('estTokens is ceil(length / 4)', () => {
  assert.equal(estTokens(''), 0);
  assert.equal(estTokens('abc'), 1);
  assert.equal(estTokens('abcd'), 1);
  assert.equal(estTokens('abcde'), 2);
});

test('visibleText drops script, style, template, svg and comments, with attributes and mixed case', () => {
  const html = [
    '<html><head><title>Lamp &amp; Shade</title>',
    '<SCRIPT type="text/javascript">var a = "<p>hidden</p>";</Script>',
    '<Style media="screen">p { color: red }</STYLE>',
    '</head><body>',
    '<!-- a comment with <b>tags</b> -->',
    '<p class="x">Visible</p>',
    '<template id="t"><p>tmpl</p></template>',
    '<svg viewBox="0 0 1 1"><text>svgtext</text></svg>',
    '<Svg><title>svgtitle</title></sVg>',
    '<div>after</div>',
    '</body></html>',
  ].join('\n');
  assert.equal(visibleText(html), 'Lamp & Shade Visible after');
});

test('visibleText keeps title, decodes &amp;, collapses whitespace', () => {
  assert.equal(visibleText('<title> A &amp; B </title>\n\n<p>one</p>\t<p>two\n  three</p>'), 'A & B one two three');
  assert.equal(visibleText('a<br>b'), 'a b');
  assert.equal(visibleText('<b>x</b>&lt;script&gt;y'), 'x <script>y');
});

test('visibleText: an unclosed script removes to the end of the input', () => {
  assert.equal(visibleText('<p>kept</p><script>var x = 1; <p>gone</p>'), 'kept');
  assert.equal(visibleText('<p>kept</p><script'), 'kept');
});

test('visibleText: <scripts> is an ordinary tag, not a script element', () => {
  assert.equal(visibleText('<scripts>shown</scripts>'), 'shown');
});

test('jsonLdText returns every LD block trimmed, in order, and ignores other scripts', () => {
  const html = [
    '<script type="application/ld+json">\n  {"a":1}\n</script>',
    '<script type="text/javascript">var s = 1;</script>',
    '<script src="x.js"></script>',
    '<SCRIPT id="b" TYPE=APPLICATION/LD+JSON data-x="1"> {"b":2} </SCRIPT>',
    "<script type='application/ld+json'>{\"c\":3}</script>",
  ].join('');
  assert.equal(jsonLdText(html), '{"a":1}\n{"b":2}\n{"c":3}');
});

test('jsonLdText gives an empty string when there is no LD block', () => {
  assert.equal(jsonLdText('<p>none</p><script>var a = 1;</script>'), '');
  assert.equal(jsonLdText(''), '');
});

const base: ProductRecord = {
  name: 'Lamp',
  description: null,
  sku: 'SKU-1',
  gtin: '04006381333931',
  mpn: null,
  brand: 'Acme',
  category: [],
  images: ['https://shop.example/a.jpg'],
  offers: [
    { price: '59.00', priceCurrency: 'EUR', availability: null, seller: 'Shop', url: null },
    { price: '61.00', priceCurrency: 'EUR', availability: 'InStock', seller: null, url: 'https://shop.example/p' },
  ],
  source: { url: 'https://shop.example/p', capturedAt: '2026-11-01T10:00:00.000Z', extractor: 'jsonld' },
};

test('productFile: key order, null and empty omission inside offers, source without extractor', () => {
  const out = productFile([base]);
  assert.equal(out, JSON.stringify([{
    name: 'Lamp', sku: 'SKU-1', gtin: '04006381333931', brand: 'Acme',
    images: ['https://shop.example/a.jpg'],
    offers: [
      { price: '59.00', priceCurrency: 'EUR', seller: 'Shop' },
      { price: '61.00', priceCurrency: 'EUR', availability: 'InStock', url: 'https://shop.example/p' },
    ],
    source: { url: 'https://shop.example/p', capturedAt: '2026-11-01T10:00:00.000Z' },
  }]));
  assert.ok(!out.includes('null'));
  assert.ok(!out.includes('extractor'));
});

test('productFile: full key order and two records', () => {
  const full: ProductRecord = {
    ...base,
    description: 'd', mpn: 'M1', category: ['Lighting', 'Lamps'], offers: [],
    source: { ...base.source, extractor: 'microdata' },
  };
  const parsed = JSON.parse(productFile([full, base])) as Record<string, unknown>[];
  assert.equal(parsed.length, 2);
  assert.deepEqual(Object.keys(parsed[0]!), ['name', 'description', 'sku', 'gtin', 'mpn', 'brand', 'category', 'images', 'source']);
  assert.deepEqual(Object.keys(parsed[1]!), ['name', 'sku', 'gtin', 'brand', 'images', 'offers', 'source']);
  assert.deepEqual(Object.keys((parsed[1]!.offers as object[])[1]!), ['price', 'priceCurrency', 'availability', 'url']);
  assert.equal(productFile([]), '[]');
});

test('priceIndex finds the first number equal by value', () => {
  assert.equal(priceIndex('Was 1,299.00 now 59', '59.00'), 17);
  assert.equal(priceIndex('Was 1,299.00 now 59', '1299.00'), 4);
  assert.equal(priceIndex('Total 12,345,678.5 EUR', '12345678.50'), 6);
  assert.equal(priceIndex('Price 59', '59.00'), 6);
  assert.equal(priceIndex('Price 59.00', '59'), 6);
  assert.equal(priceIndex('Price 159.00', '59.00'), -1);
  assert.equal(priceIndex('Price 5900', '59.00'), -1);
  assert.equal(priceIndex('Price 59.001', '59.00'), -1);
  assert.equal(priceIndex('Price 59.00', 'abc'), -1);
  assert.equal(priceIndex('Price 59.00', '59,00'), -1);
  assert.equal(priceIndex('Price 59.00', ''), -1);
  assert.equal(priceIndex('No price here', '59.00'), -1);
});

test('CHECKS: report order and weight sum 28', () => {
  assert.deepEqual(CHECKS.map((c) => c.id), [
    'extract.found', 'identity.key', 'identity.gtin', 'offer.price', 'offer.availability',
    'sources.agree', 'text.price', 'truth.match', 'variants.count', 'tokens.ratio',
    'tokens.answerAt', 'site.identity', 'site.pricePosition',
  ]);
  assert.equal(CHECKS.reduce((sum, c) => sum + c.weight, 0), 28);
  assert.equal(CHECKS.filter((c) => c.scope === 'page').length, 11);
  assert.deepEqual(CHECKS.filter((c) => c.scope === 'site').map((c) => c.id), ['site.identity', 'site.pricePosition']);
});

test('CheckId union matches CHECKS ids', () => {
  // Record<CheckId, true> is exhaustive at type level (under a type checker); the runtime compare covers Node.
  const ALL: Record<CheckId, true> = {
    'extract.found': true, 'identity.key': true, 'identity.gtin': true, 'offer.price': true,
    'offer.availability': true, 'sources.agree': true, 'text.price': true, 'truth.match': true,
    'variants.count': true, 'tokens.ratio': true, 'tokens.answerAt': true, 'site.identity': true,
    'site.pricePosition': true,
  };
  assert.deepEqual(CHECKS.map((c) => c.id).sort(), Object.keys(ALL).sort());
  assert.equal(new Set(CHECKS.map((c) => c.id)).size, CHECKS.length);
});
