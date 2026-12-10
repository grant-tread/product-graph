import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditPage } from '../src/audit/checks.ts';
import { jsonLdBlockCounts, jsonLdExtractor } from '../src/extract/jsonld.ts';
import type { CaptureInput } from '../src/types.ts';

const U = 'https://shop.example.org/p/x';
const pg = (body: string): CaptureInput => ({ url: U, capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body });
const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const product = (name: string) => ({ '@type': 'Product', name, sku: 'L1', offers: { '@type': 'Offer', price: '5.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } });
const live = ld(product('Live'));
const names = (html: string) => (jsonLdExtractor.extract(pg(html)) ?? []).map((p) => p.name);
const expectPage = (html: string, counts: { blocks: number; invalid: number }, expected: readonly string[]) => {
  assert.deepEqual(jsonLdBlockCounts(html), counts);
  assert.deepEqual(names(html), expected);
};

const C1 = '<!--<script type="application/ld+json">-->\n<!-- {"@type": "Product", -->\n<!--</script>-->\n' + live;

test('c1 a commented-out block is neither counted nor extracted', () => expectPage(C1, { blocks: 1, invalid: 0 }, ['Live']));
test('c2 a block wrapped in a comment is ignored', () => expectPage('<!-- ' + ld(product('Old')) + ' -->', { blocks: 0, invalid: 0 }, []));
test('c3 an opener-looking <!-- inside a script body does not start a comment', () =>
  expectPage('<script>var s = "<!--";</script>' + live, { blocks: 1, invalid: 0 }, ['Live']));
test('c4 an ld+json opener inside another script body is not a block', () =>
  expectPage(`<script>document.write('<script type="application/ld+json">{"@type":"Product","name":"JS"}<\\/script>')</script>`, { blocks: 0, invalid: 0 }, []));
test('c5 a never-closed comment hides what follows', () =>
  expectPage(live + '<!-- ' + ld(product('Old')), { blocks: 1, invalid: 0 }, ['Live']));
test('c6 <!--> and <!---> are complete empty comments', () => {
  expectPage('<!-->' + live + '<!-- x -->', { blocks: 1, invalid: 0 }, ['Live']);
  expectPage('<!--->' + live + '<!-- x -->', { blocks: 1, invalid: 0 }, ['Live']);
});
test('c7 <!-- inside a live block string is kept', () =>
  expectPage(ld(product('a <!-- b')) + live, { blocks: 2, invalid: 0 }, ['a <!-- b', 'Live']));
test('c8 a script opener inside an unclosed script body is not a block', () =>
  expectPage('<script>var x = 1; <script type="application/ld+json">{}</script>', { blocks: 0, invalid: 0 }, []));
test('c9 an opener of exactly 1000 chars still counts', () => {
  const pad = 'x'.repeat(1000 - '<script type="application/ld+json" data-x="">'.length);
  const opener = `<script type="application/ld+json" data-x="${pad}">`;
  assert.equal(opener.length, 1000);
  expectPage(opener + JSON.stringify(product('Long')) + '</script>' + live, { blocks: 2, invalid: 0 }, ['Long', 'Live']);
});
test('c10 an ordinary comment between live blocks changes nothing', () =>
  expectPage(live + '<!-- note -->' + live, { blocks: 2, invalid: 0 }, ['Live', 'Live']));
test('c11 <!-- inside a live body does not end it early', () =>
  expectPage('<script type="application/ld+json">{"@type":"Product","name":"A"}<!-- </script> -->', { blocks: 1, invalid: 1 }, []));
test('c12 known limit: --!> does not end a comment, so the block after it is hidden', () =>
  expectPage('<!-- x --!>' + live + '<!-- y -->', { blocks: 0, invalid: 0 }, []));

test('f1 a vertical tab is not an HTML delimiter, so it does not hide the next block', () =>
  expectPage('<script\u000b>x' + live, { blocks: 1, invalid: 0 }, ['Live']));
test('f2 </scripts> inside a script body does not end it', () =>
  expectPage('<script>var a = "</scripts>"; /* <!-- */</script>' + live + '<!-- y -->', { blocks: 1, invalid: 0 }, ['Live']));
test('u1 uppercase SCRIPT tags are matched', () => {
  expectPage('<SCRIPT>var s="<!--";</SCRIPT>' + live, { blocks: 1, invalid: 0 }, ['Live']);
  expectPage(`<SCRIPT TYPE="application/ld+json">${JSON.stringify(product('Up'))}</SCRIPT>`, { blocks: 1, invalid: 0 }, ['Up']);
});
test('u2 an opener with no > ends the scan without hanging', () => assert.deepEqual(jsonLdBlockCounts('</script><script x'), { blocks: 0, invalid: 0 }));
test('u3 <script/> is an opener', () => expectPage('<script/>var s="<!--";</script>' + live, { blocks: 1, invalid: 0 }, ['Live']));
test('u4 </script inside an opener attribute is not searched for the close', () =>
  expectPage('<script data-x="a</script>">var s="<!--";</script>' + live, { blocks: 1, invalid: 0 }, ['Live']));

const fast = (html: string, blocks: number) => {
  const t = performance.now();
  const r = jsonLdBlockCounts(html);
  assert.ok(performance.now() - t < 1000);
  assert.equal(r.blocks, blocks);
};
test('h1 hostile fast linear: 500k unterminated comment openers', () => fast('<!--'.repeat(500_000), 0));
test('h2 hostile fast linear: 300k empty comments then a live block', () => fast('<!---->'.repeat(300_000) + live, 1));
test('h3 hostile fast linear: 300k unterminated script openers', () => fast('<script>'.repeat(300_000), 0));
test('h4 hostile fast linear: 300k script openers with a space', () => fast('<script '.repeat(300_000), 0));
test('h5 hostile fast linear: one comment opener then 300k script openers', () => fast('<!-- ' + '<script>'.repeat(300_000), 0));
test('h6 hostile fast linear: 100k comment-then-empty-script pairs then a live block', () =>
  fast('<!-- --><script></script>'.repeat(100_000) + live, 1));

test('a1 audit passes jsonld.valid on a page whose only broken block is commented out', () => {
  const r = auditPage(pg(C1), undefined).find((c) => c.id === 'jsonld.valid')!;
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, { blocks: 1, invalid: 0 });
  assert.equal(r.message, '1 JSON-LD block parses');
});
