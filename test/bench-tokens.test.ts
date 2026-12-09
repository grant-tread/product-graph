import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  ARM_IDS, AUDIT_DEFAULT_CAPTURED_AT, AVAILABILITY_TEXT, CHECKS, PROFILES, STATUS_SCORE, TASK_FAMILIES,
  TOKEN_THRESHOLDS,
} from '../src/bench/types.ts';
import { auditPage } from '../src/audit/checks.ts';
import { CURRENCY_CODES, estTokens, jsonLdText, priceIndex, productFile, visibleText } from '../src/bench/tokens.ts';
import type { ProductRecord } from '../src/types.ts';
import { cpuMs } from './cpu-time.ts';

const FIVE_MB = 5 * 1024 * 1024;
const MAX_MS = 1500;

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
  assert.equal(visibleText('<p>x</p>&lt;script&gt;y'), 'x <script>y');
});

test('visibleText: block tags become a space, including upper case, doctype and processing instructions', () => {
  assert.equal(visibleText('<!DOCTYPE html><P>a</P><?xml version="1.0"?>b'), 'a b');
  assert.equal(visibleText('<DIV>a</DIV><LI>b'), 'a b');
});

test('visibleText: inline tags are removed with nothing, any case', () => {
  assert.equal(visibleText('<span>59</span><sup>.99</sup>'), '59.99');
  assert.equal(visibleText('<A href="/x">5</A><B>9</B><Em>.</Em><small>00</small>'), '59.00');
});

test('visibleText: a bare < is text', () => {
  assert.equal(visibleText('a < b and 1 <2'), 'a < b and 1 <2');
  assert.equal(visibleText('<p>x</p> <- back'), 'x <- back');
});

test('visibleText: a > inside a quoted attribute value does not end the tag', () => {
  assert.equal(visibleText(`<div x-show="qty > 0" data-p='price > 59'>In stock</div>`), 'In stock');
  // A quote in an unquoted value is not a quote.
  assert.equal(visibleText("<p title=don't>x</p>y"), 'x y');
});

test('visibleText: an unclosed tag or quote runs to the end of the input', () => {
  assert.equal(visibleText('a <div class=x b c'), 'a');
  assert.equal(visibleText('<p>a</p><div title="x>b</div>c'), 'a');
});

test('visibleText: an unclosed comment, script, style, template or svg removes to the end of the input', () => {
  assert.equal(visibleText('<p>kept</p><!-- open <p>gone</p>'), 'kept');
  assert.equal(visibleText('<p>kept</p><script>var x = 1; <p>gone</p>'), 'kept');
  assert.equal(visibleText('<p>kept</p><script'), 'kept');
  assert.equal(visibleText('<p>kept</p><style>p{}<p>gone</p>'), 'kept');
  assert.equal(visibleText('<p>kept</p><template><p>gone</p>'), 'kept');
  assert.equal(visibleText('<p>kept</p><svg><text>gone</text>'), 'kept');
});

test('visibleText: a self-closing svg removes only the tag', () => {
  assert.equal(visibleText('<svg class="i"/><p>Price 59.00</p>'), 'Price 59.00');
  assert.equal(visibleText('<SVG viewBox="0 0 1 1" /><p>Price 59.00</p>'), 'Price 59.00');
});

test('visibleText: </name followed by whitespace, / or > closes, up to the next >', () => {
  assert.equal(visibleText('a<script>x</script >b<script>y</script foo>c<style>z</style/>d'), 'abcd');
  assert.equal(visibleText('a<script>x</scripts>y'), 'a');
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

test('jsonLdText: only a real type attribute of a real script counts', () => {
  assert.equal(jsonLdText('<script type=application/ld+jsonx>{}</script>'), '');
  assert.equal(jsonLdText('<script data-type="application/ld+json">{}</script>'), '');
  assert.equal(jsonLdText('<scripts type="application/ld+json">{}</scripts>'), '');
  assert.equal(jsonLdText('<!-- <script type="application/ld+json">{}</script> -->'), '');
});

test('jsonLdText: </script > and </script foo> close, so two blocks stay apart', () => {
  const html = '<script type="application/ld+json">{"a":1}</script >'
    + '<script type="application/ld+json">{"b":2}</script foo>';
  assert.equal(jsonLdText(html), '{"a":1}\n{"b":2}');
});

test('jsonLdText: a quoted > in an attribute does not end the tag', () => {
  assert.equal(jsonLdText('<script data-x="a>b" type="application/ld+json">{"a":1}</script>'), '{"a":1}');
});

test('jsonLdText: an unclosed script ends the scan and its body is not included', () => {
  const ld = '<script type="application/ld+json">{"a":1}</script>';
  assert.equal(jsonLdText(`${ld}<script type="application/ld+json">{"b":2}`), '{"a":1}');
  assert.equal(jsonLdText(`<script>var x = 1;${ld}`), '');
  assert.equal(jsonLdText(`${ld}<script type="application/ld+json"`), '{"a":1}');
});

for (const unit of ['<a x ', '<script x', '<script>x']) {
  test(`linear time: 5 MB of ${JSON.stringify(unit)} is linear in both functions`, () => {
    const html = unit.repeat(Math.ceil(FIVE_MB / unit.length));
    const ms = cpuMs(() => {
      assert.equal(visibleText(html), '');
      assert.equal(jsonLdText(html), '');
    });
    assert.ok(ms < MAX_MS, `took ${ms.toFixed(0)} ms`);
  });
}

// A synchronous infinite loop blocks the event loop, so node:test's own timeout cannot fire; run in a child.
function runsWithin(ms: number, expr: string): string {
  const tokensUrl = new URL('../src/bench/tokens.ts', import.meta.url).href;
  const code = `import { visibleText } from ${JSON.stringify(tokensUrl)}; process.stdout.write(JSON.stringify(${expr}));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: ms, encoding: 'utf8' });
  assert.equal(r.signal, null, `timed out after ${ms} ms: ${expr}`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as string;
}

test('visibleText: a close tag with no > ends the scan instead of looping', { timeout: 10000 }, () => {
  assert.equal(runsWithin(2000, `visibleText('a<script>x</script')`), 'a');
  assert.equal(runsWithin(2000, `visibleText('a<script>x</script ')`), 'a');
});

test('visibleText: tag edge cases', () => {
  assert.equal(visibleText('<div\nclass="a>b">c</div>'), 'c');
  assert.equal(visibleText('<div a= "x>y">z</div>'), 'z');
  // After a closing quote, a quote not preceded by = is part of an attribute name (as in the HTML tokenizer).
  assert.equal(visibleText('<p title="x" "y>z">w'), 'z">w');
  assert.equal(visibleText('a<<p>b'), 'a< b');
  assert.equal(visibleText('a</svg>b'), 'a b');
  assert.equal(visibleText('a</script>b'), 'a b');
});

test('visibleText: script is never self-closing, and / ends a tag name', () => {
  assert.equal(visibleText('<script src="a.js"/>hidden</script>ok'), 'ok');
  assert.equal(visibleText('<script/>x</script>y'), 'y');
});

test('visibleText: close-tag lookahead', () => {
  assert.equal(visibleText('<style>a</styles>b'), '');
  assert.equal(visibleText('a<script>x</script/>b'), 'ab');
});

test('visibleText: every inline tag is removed with nothing; a block tag gives a space', () => {
  const inline = [
    'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd',
    'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var',
  ];
  assert.equal(inline.length, 27);
  for (const name of inline) assert.equal(visibleText(`x<${name}>1</${name}>2`), 'x12', name);
  assert.equal(visibleText('x<p>1</p>2'), 'x 1 2');
});

test('jsonLdText ignores non-script raw elements', () => {
  assert.equal(jsonLdText('<template type="application/ld+json">{}</template>'), '');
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
  assert.equal(priceIndex('Price 5900', '5900'), 6);
  assert.equal(priceIndex('Price 159.00', '59.00'), -1);
  assert.equal(priceIndex('Price 5900', '59.00'), -1);
  assert.equal(priceIndex('Price 59.001', '59.00'), -1);
  assert.equal(priceIndex('1234,567', '1234567'), -1);
  assert.equal(priceIndex('Price 59.00', 'abc'), -1);
  assert.equal(priceIndex('Price 59.00', '59,00'), -1);
  assert.equal(priceIndex('Price 59.00', ''), -1);
  assert.equal(priceIndex('No price here', '59.00'), -1);
});

test('priceIndex: a number glued to a word or part of a longer decimal does not count', () => {
  assert.equal(priceIndex('Model A59 costs 70', '59.00'), -1);
  assert.equal(priceIndex('Model A59 costs 70', '70'), 16);
  assert.equal(priceIndex('SKU123', '123'), -1);
  assert.equal(priceIndex('59,95 €', '59.00'), -1);
  assert.equal(priceIndex('59,95 €', '95'), -1);
  assert.equal(priceIndex('1.299,00 €', '1.299'), -1);
  assert.equal(priceIndex('1.299,00 €', '0'), -1);
  assert.equal(priceIndex('A59 or 59', '59'), 7);
  assert.equal(priceIndex('é59', '59'), -1);
  assert.equal(priceIndex('2026.11.24', '2026.11'), -1);
  assert.equal(priceIndex('1,2345', '1234'), -1);
  assert.equal(priceIndex('59,9999', '59999'), -1);
});

test('priceIndex: punctuation and units around a number are fine', () => {
  assert.equal(priceIndex('$59.00/mo', '59.00'), 1);
  assert.equal(priceIndex('59.00.', '59.00'), 0);
  assert.equal(priceIndex('59.99USD', '59.99'), 0);
  assert.equal(priceIndex('(59, 60)', '59'), 1);
  assert.equal(priceIndex('v.59', '59'), 2);
});

test('S1 constants equal the contract values; the CHECKS ids pin the CheckId union', () => {
  assert.deepEqual(CHECKS, [
    { id: 'extract.found', weight: 3, scope: 'page' },
    { id: 'identity.key', weight: 3, scope: 'page' },
    { id: 'identity.gtin', weight: 1, scope: 'page' },
    { id: 'offer.price', weight: 3, scope: 'page' },
    { id: 'offer.availability', weight: 2, scope: 'page' },
    { id: 'sources.agree', weight: 3, scope: 'page' },
    { id: 'text.price', weight: 2, scope: 'page' },
    { id: 'truth.match', weight: 4, scope: 'page' },
    { id: 'variants.count', weight: 2, scope: 'page' },
    { id: 'tokens.ratio', weight: 1, scope: 'page' },
    { id: 'tokens.answerAt', weight: 1, scope: 'page' },
    { id: 'jsonld.valid', weight: 1, scope: 'page' },
    { id: 'site.identity', weight: 3, scope: 'site' },
    { id: 'site.pricePosition', weight: 0, scope: 'site' },
  ]);
  assert.equal(CHECKS.reduce((sum, c) => sum + c.weight, 0), 29);
  assert.deepEqual(STATUS_SCORE, { pass: 1, warn: 0.5, fail: 0 });
  assert.deepEqual(TOKEN_THRESHOLDS, { ratio: { pass: 10, warn: 40 }, answerAt: { pass: 2000, warn: 8000 } });
  assert.deepEqual(ARM_IDS, ['A', 'B', 'C', 'R', 'P', 'D']);
  assert.deepEqual(TASK_FAMILIES, ['price', 'availability', 'gtin', 'compare']);
  assert.deepEqual(PROFILES, ['jsonld', 'microdata', 'og', 'bloated', 'broken']);
  assert.deepEqual(AVAILABILITY_TEXT, { InStock: 'In stock', OutOfStock: 'Out of stock', PreOrder: 'Pre-order' });
  assert.equal(AUDIT_DEFAULT_CAPTURED_AT, '2000-01-01T00:00:00.000Z');
});

test('priceIndex: a price glued to an ISO currency code in capitals is found', () => {
  for (const t of ['USD59.00', '(EUR59.00)', '-CHF59.00', 'Price:JPY59.00', 'TOP59.00', 'ALL59.00', 'TRY59.00']) {
    assert.equal(priceIndex(t, '59.00'), t.indexOf('59'), t);
  }
  assert.equal(priceIndex('USD1,299.00', '1299.00'), 3);
});

test('priceIndex: letters, digits or lowercase codes glued in front still disqualify', () => {
  const no = ['usd59.00', 'Usd59.00', 'XUSD59.00', 'éUSD59.00', '𝐀USD59.00', '1USD59.00', 'SKU59.00', 'EAN59.00',
    'MPN59.00', 'A59.00', 'US59.00', '𝐀59.00', 'USD59.001', 'USD59.00,5', 'USD159.00'];
  for (const t of no) assert.equal(priceIndex(t, '59.00'), -1, t);
  assert.equal(priceIndex('𝐀59', '59'), -1);
});

test('CURRENCY_CODES is the full ISO 4217 list the runtime knows', () => {
  assert.deepEqual(CURRENCY_CODES, new Set(Intl.supportedValuesOf('currency')));
  assert.equal(priceIndex('GBP59.00', '59.00'), 3);
});

test('priceIndex: a space does not split or join plain numbers', () => {
  assert.equal(priceIndex('1 59', '59'), 2);
  assert.equal(priceIndex('59 1', '59'), 0);
});

test('priceIndex: European price formats are found at the first digit', () => {
  const yes: [string, string][] = [
    ['59,00 €', '59.00'], ['EUR59,00', '59.00'], ['59,9 €', '59.90'], ['Preis 59,00 €', '59'],
    ['1.299,00 €', '1299.00'], ['1 299,00 €', '1299.00'], ['1.299 €', '1299'], ['1 299 €', '1299'],
    ['12.345.678,90', '12345678.90'],
  ];
  for (const [t, p] of yes) assert.equal(priceIndex(t, p), t.search(/\d/), t);
});

test('priceIndex: European look-alikes that are not that price stay not found', () => {
  const no: [string, string][] = [
    ['59,000', '59.00'], ['1.299,000', '1299'], ['59,95 €', '59.00'], ['59,95 €', '95'], ['1.299,00 €', '1.299'], ['1 299,00 €', '299'],
    ['A59,00', '59.00'], ['59,001', '59.00'], ['1.299,00 €', '1299.01'],
  ];
  for (const [t, p] of no) assert.equal(priceIndex(t, p), -1, t);
});

test('priceIndex: a letter after a European price is fine, as after 59.99USD', () => {
  assert.equal(priceIndex('59,00a', '59.00'), 0);
});

test('priceIndex: the earlier of the plain and European hit wins', () => {
  assert.equal(priceIndex('59,00 or 59.00', '59'), 0);
  assert.equal(priceIndex('59.00 or 59,00', '59'), 0);
});

test('priceIndex: linear time on 2 MB of European prices', () => {
  const text = '1.299,00 '.repeat(Math.ceil((2 * 1024 * 1024) / 9));
  const ms = cpuMs(() => assert.equal(priceIndex(text, '5.00'), -1));
  assert.ok(ms < MAX_MS, `took ${ms.toFixed(0)} ms of CPU`);
});

test('priceIndex: linear time on 2 MB of digits', () => {
  const ms = cpuMs(() => assert.equal(priceIndex('1'.repeat(2 * 1024 * 1024), '5'), -1));
  assert.ok(ms < MAX_MS, `took ${ms.toFixed(0)} ms of CPU`);
});

test('priceIndex: a rejected number does not swallow the price after it', () => {
  assert.equal(priceIndex('EAN 4006381333931 129,00 €', '129'), 18);
  assert.equal(priceIndex('Modelljahr 2024 129,00 €', '129'), 16);
  assert.equal(priceIndex('Art. 12345 129,00 €', '129'), 11);
});

test('priceIndex: European boundary rows', () => {
  assert.equal(priceIndex('1299,00 €', '1299'), 0);
  assert.equal(priceIndex('1.299,9 €', '1299.90'), 0);
  assert.equal(priceIndex('1234.567', '1234567'), -1);
  assert.equal(priceIndex('1.29,00', '129'), -1);
  assert.equal(priceIndex('1.2990,00', '12990'), -1);
});

test('priceIndex: a digit run glued to a word does not swallow the price', () => {
  assert.equal(priceIndex('Cod. PRTICR000 362,90 € Tasse', '362.9'), 15);
  assert.equal(priceIndex('Cod. PRTICR 362,90 €', '362.9'), 12);
  assert.equal(priceIndex('A1 299,00 €', '299'), 3);
  assert.equal(priceIndex('x9 59,95 €', '59.95'), 3);
  assert.equal(priceIndex('SKU9 1.299,00 €', '1299'), 5);
});

test('priceIndex: glued restart keeps grouped prices and code-prefixed numbers', () => {
  assert.equal(priceIndex('ab 1 299,00 €', '299'), -1);
  assert.equal(priceIndex('ab 1 299,00 €', '1299'), 3);
  assert.equal(priceIndex('USD1 299,00', '1299'), 3);
  assert.equal(priceIndex('USD1 299,00', '299'), -1);
  assert.equal(priceIndex('AB000 111 362,90', '362.9'), -1);
  assert.equal(priceIndex('AB000 111 362,90', '111362.9'), 6);
});

test('priceIndex: a dot is not a word boundary and Art.12 stays pinned', () => {
  assert.equal(priceIndex('X000.362,90 €', '362.9'), -1);
  assert.equal(priceIndex('X12,345.00', '345'), -1);
  assert.equal(priceIndex('Art.12 362,90', '362.9'), -1);
});

test('priceIndex keeps no state between calls', () => {
  assert.equal(priceIndex('A000 1 1 1 1 1 A7 362,90', '362.9'), 18);
  assert.equal(priceIndex('A7 362,90', '362.9'), 3);
});

test('auditPage: glued code before the price still passes text.price and tokens.answerAt', () => {
  const ld = JSON.stringify({ '@type': 'Product', name: 'Tasse', offers: { '@type': 'Offer', price: '362.90', priceCurrency: 'EUR' } });
  const results = auditPage({
    url: 'https://shop.test/p/1', capturedAt: '2026-01-01T00:00:00.000Z', contentType: 'text/html',
    body: `<html><body><script type="application/ld+json">${ld}</script><p>Cod. PRTICR000</p><p>362,90 €</p></body></html>`,
  }, undefined);
  for (const id of ['text.price', 'tokens.answerAt']) assert.equal(results.find((r) => r.id === id)!.status, 'pass', id);
});

test('priceIndex linear: 400,000 glued groups', () => {
  for (const text of ['A' + '000 '.repeat(400000) + 'x', 'A000 '.repeat(400000)]) {
    const ms = cpuMs(() => priceIndex(text, '362.9'));
    assert.ok(ms < 2000, `took ${ms} ms`);
  }
});

test('priceIndex: a glued decimal before a grouped price does not swallow it', () => {
  assert.equal(priceIndex('EU42,5 129,95 €', '129.95'), 7);
  assert.equal(priceIndex('Rohr Ø12,5 100,00 €', '100'), 11);
});

test('auditPage: glued decimal size before the price still passes text.price', () => {
  const ld = JSON.stringify({ '@type': 'Product', name: 'Schuh', offers: { '@type': 'Offer', price: '129.95', priceCurrency: 'EUR' } });
  const results = auditPage({
    url: 'https://shop.test/p/1', capturedAt: '2026-01-01T00:00:00.000Z', contentType: 'text/html',
    body: `<html><body><script type="application/ld+json">${ld}</script><p>Größe EU42,5</p><p>129,95 €</p></body></html>`,
  }, undefined);
  assert.equal(results.find((r) => r.id === 'text.price')!.status, 'pass');
});

test('priceIndex linear: a long glued digit run', () => {
  const texts = ['A' + '1'.repeat(200000) + ' 129,95 €', 'A1 ' + '111 '.repeat(100000) + '129,95 €', 'A' + '1'.repeat(200000) + ',5 129,95 €'];
  for (const text of texts) {
    const ms = cpuMs(() => priceIndex(text, '129.95'));
    assert.ok(ms < 1000, `took ${ms} ms`);
  }
});
