import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { openGraphExtractor } from '../src/extract/opengraph.ts';
import { cpuMs } from './cpu-time.ts';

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
    const ms = cpuMs(() => assert.doesNotThrow(() => run(body), name));
    assert.ok(ms < 1500, `${name} took ${ms.toFixed(0)} ms of CPU`);
  }
});

test('JSON-LD still wins on lamp fixtures', () => {
  for (const f of ['lamp-2026-11-01.html', 'lamp-2026-11-15.html']) {
    const out = extractProducts({ ...base, body: fixture(f) });
    assert.equal(out[0]?.source.extractor, 'jsonld');
  }
});

const og = m('og:type', 'product') + m('og:title', 'T');

test('quoted attribute values are opaque', () => {
  for (const t of ['<script>', '<style>', '<template>', '<!--']) {
    assert.equal(run(`<div title="${t}"></div>` + og).length, 1, t);
  }
  assert.deepEqual(run(`<div data-x='` + og + `'></div>`), []);
});

test('empty comments <!--> and <!---> are complete', () => {
  assert.equal(run('<!-->' + og + '<!-- c -->').length, 1);
  assert.equal(run('<!--->' + og + '<!-- c -->').length, 1);
});

test('unterminated comment keeps earlier records', () => {
  assert.equal(run(og + '<!-- never closed').length, 1);
});

test('500 meta cap counts every meta tag', () => {
  assert.deepEqual(run('<meta charset="utf-8">'.repeat(600) + og), []);
  assert.equal(run('<meta charset="utf-8">'.repeat(498) + og).length, 1);
});

test('empty property falls back to name', () => {
  assert.equal(run('<meta property="" name="og:type" content="product">' + m('og:title', 'T')).length, 1);
});

test('attribute syntax, key case, product types', () => {
  const r = run(`<meta content=product property=OG:Type><meta content='T' NAME='og:title'>`);
  assert.equal(r[0]?.name, 'T');
  for (const t of ['og:product', 'product.item']) assert.equal(run(m('og:type', t) + m('og:title', 'T')).length, 1, t);
});

test('images: order across keys and de-dup', () => {
  const r = run(og + m('og:image:url', '/b.jpg') + m('og:image', '/a.jpg') + m('og:image:secure_url', 'https://shop.example.org/b.jpg'));
  assert.deepEqual(r[0]?.images, ['https://shop.example.org/b.jpg', 'https://shop.example.org/a.jpg']);
});

test('template contents are skipped', () => {
  assert.equal(run('<template>' + og + '</template>').length, 0);
  assert.equal(run('<template>' + m('og:title', 'X') + '</template>' + og)[0]?.name, 'T');
});

test('gtin falls back product:gtin -> ean -> upc', () => {
  const g = (k: string, v: string) => run(og + m(k, v))[0]?.gtin;
  assert.equal(g('product:gtin', '4006381333931'), '04006381333931');
  assert.equal(g('product:ean', '4006381333931'), '04006381333931');
  assert.equal(g('product:upc', '036000291452'), '00036000291452');
});

test('hostile body carrying og tags still yields a record fast', () => {
  let r: ReturnType<typeof run> = [];
  const ms = cpuMs(() => { r = run(og + '<div a="' + '<'.repeat(2_000_000) + '">' + '<meta'.repeat(500_000)); });
  assert.equal(r.length, 1);
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms of CPU`);
});

const pt = (open: string) => open + m('og:title', 'T');

test('any of tab, LF, CR, FF separates attributes', () => {
  for (const ws of ['\t', '\n', '\r', '\f', ' ']) {
    const r = run(`<meta${ws}property="og:type"${ws}content="product">` + `<meta${ws}property="og:title"${ws}content="T"${ws}/>`);
    assert.equal(r[0]?.name, 'T', JSON.stringify(ws));
  }
});

test('script skipping: end tags inside strings and look-alikes', () => {
  assert.equal(run(`<script>var a="</b>"; var s='${m('og:title', 'S')}'</script>` + og)[0]?.name, 'T');
  assert.equal(run(`<script></scriptx>${m('og:title', 'S')}</script>` + og)[0]?.name, 'T');
  assert.equal(run(`<script></abcdef >${m('og:title', 'S')}</script>` + og)[0]?.name, 'T');
  assert.equal(run(`<script></scrip>${m('og:title', 'S')}</script>` + og)[0]?.name, 'T');
  for (const end of ['</script>', '</script >', '</script/', '</SCRIPT>', '</script\n>']) {
    assert.equal(run(`<script>x${end}` + og).length, 1, JSON.stringify(end));
  }
  assert.deepEqual(run('<script>x'), []);
  assert.deepEqual(run('<script>x</scriptx>' + og), []);
});

test('attribute spacing and boolean attributes', () => {
  assert.equal(run('<meta property = "og:type" content = "product">' + '<meta property = "og:title" content = "T">').length, 1);
  assert.equal(run('<meta itemscope property="og:type" content="product">' + '<meta itemscope property="og:title" content="T">').length, 1);
  assert.equal(run('<div hidden>' + og).length, 1);
  assert.equal(run('<meta = property="og:type" content="product"><meta property="og:title" = content="T">').length, 1);
  assert.equal(run('<meta property="og:type" content="product"><meta property="og:title" content="A" content="B">')[0]?.name, 'A');
  assert.equal(run('<meta property="og:type" content="product"><meta property="og:title" property="og:x" content="A">')[0]?.name, 'A');
});

test('attribute values are capped at 10000 characters', () => {
  assert.equal(run(m('og:type', 'product') + m('og:title', 'a'.repeat(10_001)))[0]?.name, 'a'.repeat(10_000));
});

test('unterminated tag or quote after complete metas keeps them', () => {
  assert.equal(run(og + '<meta property="og:title"').length, 1);
  assert.equal(run(og + '<meta property="og:title" content="x').length, 1);
  assert.equal(run(og + '<div class=').length, 1);
});

test('text that is not a tag is never read as one', () => {
  const x = 'xmeta property="og:type" content="product">';
  assert.deepEqual(run(x + m('og:title', 'T')), []);
  assert.deepEqual(run('<!-- c -->' + x + m('og:title', 'T')), []);
  assert.deepEqual(run('<b>' + x + m('og:title', 'T')), []);
  assert.deepEqual(run('< meta property="og:type" content="product">' + m('og:title', 'T')), []);
});

test('500 meta cap is exact', () => {
  assert.deepEqual(run('<meta charset="utf-8">'.repeat(499) + og), []);
  assert.equal(run('<meta charset="utf-8">'.repeat(498) + og).length, 1);
});

test('commented-out og tags are not read', () => {
  assert.deepEqual(run(`<!-- x ${m('og:type', 'product')} -->` + m('og:title', 'T')), []);
  assert.deepEqual(run(`<!-- x ${m('og:type', 'product')}-->` + m('og:title', 'T')), []);
  assert.equal(run('<!-- a --><!-- b -->' + og).length, 1);
  assert.equal(run('x --> <!-- a --> ' + og).length, 1);
  assert.deepEqual(run(`x --> <!-- ${m('og:type', 'product')} -->` + m('og:title', 'T')), []);
});

test('what starts a tag', () => {
  assert.equal(run(`a <3 x='${og}'>`).length, 1);
  assert.equal(run(`a <{ x='${og}'>`).length, 1);
  assert.equal(run(`a <@ x='${og}'>`).length, 1);
  assert.equal(run("a <` x='" + og + "'>").length, 1);
  assert.deepEqual(run(`<a title='${og}'>`), []);
  assert.deepEqual(run(`<z title='${og}'>`), []);
  assert.deepEqual(run(`<A title='${og}'>`), []);
});

test('property and name are trimmed', () => {
  assert.equal(run('<meta property=" og:type " content="product">' + m('og:title', 'T')).length, 1);
  assert.equal(run(m('og:type', 'product') + '<meta name=" og:title " content="T">')[0]?.name, 'T');
});

test('empty values fall through to later ones', () => {
  assert.equal(run(m('og:type', 'product') + m('og:title', '') + m('og:title', 'T'))[0]?.name, 'T');
  const r = run(og + m('product:price:amount', '') + m('og:price:amount', '5') + m('og:price:currency', 'USD'));
  assert.equal(r[0]?.offers[0]?.price, '5');
});

test('51 distinct images give 50', () => {
  const imgs = Array.from({ length: 51 }, (_, i) => m('og:image', `/i${i}.jpg`)).join('');
  const r = run(og + imgs);
  assert.equal(r[0]?.images.length, 50);
  assert.equal(r[0]?.images[49], 'https://shop.example.org/i49.jpg');
});

test('currency without a price keeps the record without offers', () => {
  const r = run(og + m('product:price:currency', 'USD'));
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]?.offers, []);
});

test('og:availability is used when product:availability is absent', () => {
  const r = run(og + m('product:price:amount', '5') + m('product:price:currency', 'USD') + m('og:availability', 'out of stock'));
  assert.equal(r[0]?.offers[0]?.availability, 'OutOfStock');
});

test('data: image URL is dropped, record kept', () => {
  const r = run(og + m('og:image', 'data:image/png;base64,AAAA'));
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]?.images, []);
});

test('extractor name', () => {
  assert.equal(openGraphExtractor.name, 'opengraph');
});

test('empty comment <!----> is complete and hides nothing after it', () => {
  assert.equal(run('<!---->' + og).length, 1);
});

test('only an end tag closes a script, not a start tag with the same name', () => {
  assert.deepEqual(run('<script><xscript>' + og + '</script>'), []);
});

test('og:type is matched case-insensitively', () => {
  assert.equal(run(m('og:type', 'PRODUCT') + m('og:title', 'T')).length, 1);
});
