import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditPage, gtinCheckDigitValid } from '../src/audit/checks.ts';
import { CHECKS, TOKEN_THRESHOLDS } from '../src/bench/types.ts';
import type { CheckResult, CheckId } from '../src/bench/types.ts';
import { estTokens, productFile, visibleText } from '../src/bench/tokens.ts';
import { extractProducts } from '../src/extract/index.ts';
import type { CaptureInput } from '../src/types.ts';

const GTIN13 = '4006381333948';
const BASE = { name: 'Widget', gtin13: GTIN13, offers: { '@type': 'Offer', price: '59.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } };

const ld = (o: object): string => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', ...o })}</script>`;
const offer = (extra: object = {}) => ({ ...BASE.offers, ...extra });
const input = (body: string): CaptureInput => ({ url: 'https://shop.test/p/1', capturedAt: '2026-01-01T00:00:00.000Z', contentType: 'text/html', body });
const page = (body: string) => input(`<html><body>${body}</body></html>`);
const textual = (price = '59.00') => `<h1>Widget</h1><p>${price} EUR</p>`;
const ok = (o: object = {}, shown = textual()) => page(ld({ ...BASE, ...o }) + shown);
const get = (rs: readonly CheckResult[], id: CheckId): CheckResult => rs.find((r) => r.id === id)!;
const run = (i: CaptureInput, id: CheckId, e?: Parameters<typeof auditPage>[1]) => get(auditPage(i, e), id);
const pick = (r: CheckResult): [string, unknown] => [r.status, r.value];
const micro = (price: string, avail: string) =>
  `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Widget</span>` +
  `<div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="${price}"><meta itemprop="priceCurrency" content="EUR">` +
  `<link itemprop="availability" href="https://schema.org/${avail}"></div></div>`;
const ogMeta = `<meta property="og:type" content="product"><meta property="og:title" content="Widget"><meta property="product:price:amount" content="59.00"><meta property="product:price:currency" content="EUR">`;

test('returns the 12 page checks in CHECKS order', () => {
  const expected = CHECKS.filter((c) => c.scope === 'page').map((c) => c.id);
  assert.equal(expected.length, 12);
  assert.equal(expected.at(-1), 'jsonld.valid');
  for (const i of [ok(), page('nothing'), input('')]) assert.deepEqual(auditPage(i, undefined).map((r) => r.id), expected);
});

test('gtinCheckDigitValid', () => {
  assert.equal(gtinCheckDigitValid('0' + GTIN13), true);
  assert.equal(gtinCheckDigitValid('0' + '4006381333949'), false);
  assert.equal(gtinCheckDigitValid('0'.repeat(14)), false);
  assert.equal(gtinCheckDigitValid(GTIN13), false);
  assert.equal(gtinCheckDigitValid('0' + GTIN13 + '0'), false);
  assert.equal(gtinCheckDigitValid('0'.repeat(13) + 'x'), false);
});

test('extract.found', () => {
  assert.deepEqual(pick(run(ok(), 'extract.found')), ['pass', 1]);
  assert.deepEqual(pick(run(page(ld(BASE) + ld({ ...BASE, name: 'B' })), 'extract.found')), ['pass', 2]);
  assert.deepEqual(pick(run(page('nothing'), 'extract.found')), ['fail', 0]);
});

test('identity.key', () => {
  assert.deepEqual(pick(run(ok(), 'identity.key')), ['pass', 'gtin']);
  const noGtin = { gtin13: undefined };
  assert.deepEqual(pick(run(ok({ ...noGtin, brand: 'Acme', mpn: 'AB-1234' }), 'identity.key')), ['warn', 'mpn']);
  assert.deepEqual(pick(run(ok({ ...noGtin, sku: 'S1' }), 'identity.key')), ['warn', 'sku']);
  assert.deepEqual(pick(run(ok({ ...noGtin }), 'identity.key')), ['fail', 'url']);
  assert.equal(run(page('x'), 'identity.key').status, 'skip');
});

test('identity.gtin', () => {
  assert.deepEqual(pick(run(ok(), 'identity.gtin')), ['pass', '0' + GTIN13]);
  assert.deepEqual(pick(run(ok({ gtin13: '4006381333949' }), 'identity.gtin')), ['fail', '04006381333949']);
  assert.equal(run(ok({ gtin13: undefined }), 'identity.gtin').status, 'skip');
  assert.equal(run(page('x'), 'identity.gtin').status, 'skip');
});

test('offer.price', () => {
  assert.deepEqual(pick(run(ok(), 'offer.price')), ['pass', 1]);
  assert.deepEqual(pick(run(ok({ offers: undefined }), 'offer.price')), ['fail', 0]);
  assert.equal(run(page('x'), 'offer.price').status, 'skip');
});

test('offer.availability', () => {
  const two = (a: object, b: object) => ok({ offers: [offer(a), offer(b)] });
  assert.deepEqual(pick(run(ok(), 'offer.availability')), ['pass', 1]);
  assert.deepEqual(pick(run(two({}, { availability: undefined }), 'offer.availability')), ['warn', 1]);
  assert.deepEqual(pick(run(ok({ offers: offer({ availability: undefined }) }), 'offer.availability')), ['fail', 0]);
  assert.equal(run(ok({ offers: undefined }), 'offer.availability').status, 'skip');
  assert.equal(run(page('x'), 'offer.availability').status, 'skip');
});

test('sources.agree', () => {
  const both = (mp: string, ma: string) => page(ld(BASE) + micro(mp, ma) + textual());
  const S = ['jsonld', 'microdata'];
  assert.deepEqual(pick(run(both('59', 'InStock'), 'sources.agree')), ['pass', { sources: S, differs: [] }]);
  assert.deepEqual(pick(run(both('49.00', 'InStock'), 'sources.agree')), ['fail', { sources: S, differs: ['price'] }]);
  assert.deepEqual(pick(run(both('59.00', 'OutOfStock'), 'sources.agree')), ['warn', { sources: S, differs: ['availability'] }]);
  assert.deepEqual(pick(run(both('49.00', 'OutOfStock'), 'sources.agree')), ['fail', { sources: S, differs: ['price', 'availability'] }]);
  assert.deepEqual(pick(run(both('59.004', 'InStock'), 'sources.agree')), ['pass', { sources: S, differs: [] }]);
  assert.deepEqual(pick(run(both('59.014', 'InStock'), 'sources.agree')), ['fail', { sources: S, differs: ['price'] }]);
  assert.deepEqual(pick(run(ok(), 'sources.agree')), ['skip', null]);
  assert.equal(run(page('x'), 'sources.agree').status, 'skip');
  const cur = page(ld(BASE) + micro('59.00', 'InStock').replace('content="EUR"', 'content="USD"'));
  assert.deepEqual(pick(run(cur, 'sources.agree')), ['fail', { sources: S, differs: ['priceCurrency'] }]);
  const gt = page(ld(BASE) + micro('59.00', 'InStock').replace('<span', '<meta itemprop="gtin13" content="4006381333931"><span'));
  assert.deepEqual(pick(run(gt, 'sources.agree')), ['fail', { sources: S, differs: ['gtin'] }]);
  const three = run(page(ld(BASE) + micro('59.00', 'InStock') + ogMeta), 'sources.agree');
  assert.deepEqual((three.value as { sources: string[] }).sources.length, 3);
});

test('text.price', () => {
  assert.deepEqual(pick(run(ok(), 'text.price')), ['pass', '59.00']);
  assert.deepEqual(pick(run(ok({}, textual('149.00')), 'text.price')), ['fail', '59.00']);
  assert.equal(run(page('x'), 'text.price').status, 'skip');
});

test('truth.match', () => {
  const t = (e: Parameters<typeof auditPage>[1], i = ok()) => run(i, 'truth.match', e);
  assert.equal(t(undefined).status, 'skip');
  assert.equal(t({}).status, 'skip');
  assert.equal(t({ variants: 2 }).status, 'skip');
  assert.equal(t({ name: 'Widget' }, page('x')).status, 'fail');
  assert.deepEqual(pick(t({ price: '59', priceCurrency: 'EUR', name: ' Widget ' })), ['pass', { mismatches: [] }]);
  assert.equal(t({ availability: 'https://schema.org/InStock' }).status, 'pass');
  assert.equal(t({ availability: 'InStock' }).status, 'pass');
  assert.equal(t({ gtin: GTIN13 }).status, 'pass');
  assert.equal(t({ gtin: GTIN13, availability: 'http://SCHEMA.org/InStock' }).status, 'pass');
  assert.deepEqual(pick(t({ brand: 'Acme' })), ['warn', { mismatches: [{ field: 'brand', expected: 'Acme', actual: null }] }]);
  assert.equal(t({ brand: 'Acme' }, ok({ brand: 'Other' })).status, 'warn');
  assert.deepEqual(pick(t({ price: '60.00' })), ['fail', { mismatches: [{ field: 'price', expected: '60.00', actual: '59.00' }] }]);
  assert.equal(t({ priceCurrency: 'USD' }).status, 'fail');
  assert.equal(t({ availability: 'OutOfStock' }).status, 'fail');
  assert.equal(t({ gtin: '4006381333931' }).status, 'fail');
  assert.equal(t({ gtin: 'bad' }).status, 'fail');
  assert.equal(t({ mpn: 'X' }).status, 'warn');
  assert.equal(t({ sku: 'X' }).status, 'warn');
  assert.equal(t({ name: 'Other' }).status, 'warn');
  assert.equal(t({ price: '59.00' }, ok({ offers: undefined })).status, 'fail');
  const multi = t({ name: 'Other', price: '1.00' });
  assert.equal(multi.status, 'fail');
  assert.deepEqual((multi.value as { mismatches: { field: string }[] }).mismatches.map((m) => m.field), ['name', 'price']);
});

test('variants.count', () => {
  assert.equal(run(ok(), 'variants.count').status, 'skip');
  assert.deepEqual(pick(run(ok(), 'variants.count', { variants: 1 })), ['pass', { expected: 1, actual: 1 }]);
  assert.deepEqual(pick(run(ok(), 'variants.count', { variants: 2 })), ['fail', { expected: 2, actual: 1 }]);
  assert.deepEqual(pick(run(page('x'), 'variants.count', { variants: 0 })), ['pass', { expected: 0, actual: 0 }]);
});

// Pad the page with filler until `measure` of the result equals `target` exactly.
function tuned(build: (n: number) => CaptureInput, measure: (i: CaptureInput) => number, target: number): CaptureInput {
  let n = target * 4;
  for (let step = 0; step < 1000; step++) {
    const i = build(n);
    const m = measure(i);
    if (m === target) return i;
    n += m < target ? 1 : -1;
  }
  throw new Error(`cannot tune page to ${target}`);
}

test('tokens.ratio thresholds at the exact boundaries', () => {
  const { pass, warn } = TOKEN_THRESHOLDS.ratio;
  const build = (n: number) => ok({}, textual() + `<p>${'x'.repeat(n)}</p>`);
  const file = estTokens(productFile(extractProducts(build(0))));
  const tokens = (i: CaptureInput) => estTokens(visibleText(i.body));
  const r2 = (t: number) => Math.round((t / file) * 100) / 100;
  for (const [t, status] of [[pass * file, 'pass'], [pass * file + 1, 'warn'], [warn * file, 'warn'], [warn * file + 1, 'fail']] as const) {
    assert.deepEqual(pick(run(tuned(build, tokens, t), 'tokens.ratio')), [status, r2(t)]);
  }
  assert.equal(run(page('x'), 'tokens.ratio').status, 'skip');
});

test('tokens.answerAt thresholds at the exact boundaries', () => {
  const { pass, warn } = TOKEN_THRESHOLDS.answerAt;
  const build = (n: number) => page(ld(BASE) + `<p>${'x'.repeat(n)}</p><p>59.00 EUR</p>`);
  const at = (i: CaptureInput) => run(i, 'tokens.answerAt').value as number;
  for (const [t, status] of [[pass, 'pass'], [pass + 1, 'warn'], [warn, 'warn'], [warn + 1, 'fail']] as const) {
    assert.deepEqual(pick(run(tuned(build, at, t), 'tokens.answerAt')), [status, t]);
  }
  assert.deepEqual(pick(run(ok({}, textual('149.00')), 'tokens.answerAt')), ['fail', null]);
  assert.equal(run(page('x'), 'tokens.answerAt').status, 'skip');
});

// ---- fix round 1 ----
const og = (price: string, avail?: string) =>
  `<meta property="og:type" content="product"><meta property="og:title" content="Widget"><meta property="product:price:amount" content="${price}"><meta property="product:price:currency" content="EUR">` +
  (avail ? `<meta property="product:availability" content="${avail}">` : '');
const microNoAvail = micro('59.00', 'InStock').replace(/<link[^>]*>/, '');
const diff = (r: CheckResult) => (r.value as { differs: string[] }).differs;

test('gtinCheckDigitValid: check digit 0 and non-zero leading digits', () => {
  for (const g of ['04006381333900', '00000000000130', '10012345678902']) assert.equal(gtinCheckDigitValid(g), true, g);
  assert.equal(gtinCheckDigitValid('20012345678902'), false);
});

test('every skip result has value null', () => {
  const none = page('nothing');
  for (const id of ['identity.key', 'identity.gtin', 'offer.price', 'offer.availability', 'sources.agree', 'text.price', 'variants.count', 'tokens.ratio', 'tokens.answerAt'] as const) {
    assert.deepEqual(pick(run(none, id)), ['skip', null], id);
  }
  assert.deepEqual(pick(run(ok(), 'truth.match', undefined)), ['skip', null]);
  assert.deepEqual(pick(run(ok(), 'variants.count')), ['skip', null]);
  assert.deepEqual(pick(run(none, 'truth.match', { name: 'W' })), ['fail', { mismatches: [] }]);
});

test('every message is non-empty and single-line', () => {
  const pages = [ok(), page('nothing'), input(''), page(ld(BASE) + micro('49.00', 'OutOfStock')), ok({ gtin13: undefined, offers: undefined })];
  for (const p of pages) {
    for (const e of [undefined, { name: 'Other', price: '1.00', variants: 3 }]) {
      for (const r of auditPage(p, e)) assert.ok(r.message.length > 0 && !/[\r\n]/.test(r.message), `${r.id}: ${r.message}`);
    }
  }
});

test('truth.match normalises currency and availability', () => {
  const t = (e: Parameters<typeof auditPage>[1]) => run(ok(), 'truth.match', e);
  assert.equal(t({ priceCurrency: 'eur' }).status, 'pass');
  assert.equal(t({ priceCurrency: 'EUR ' }).status, 'pass');
  assert.deepEqual(pick(t({ priceCurrency: 'xx' })), ['fail', { mismatches: [{ field: 'priceCurrency', expected: 'xx', actual: 'EUR' }] }]);
  assert.equal(t({ availability: 'in stock' }).status, 'pass');
  assert.equal(t({ availability: 'in_stock' }).status, 'pass');
  assert.equal(t({ availability: 'https://schema.org/InStock' }).status, 'pass');
  assert.deepEqual(pick(t({ availability: 'in_stock_x' })), ['fail', { mismatches: [{ field: 'availability', expected: 'in_stock_x', actual: 'InStock' }] }]);
});

test('truth.match edge cases', () => {
  const t = (e: Parameters<typeof auditPage>[1], i = ok()) => run(i, 'truth.match', e);
  for (const price of ['59,00', 'abc']) {
    assert.deepEqual(pick(t({ price })), ['fail', { mismatches: [{ field: 'price', expected: price, actual: '59.00' }] }]);
  }
  assert.deepEqual(pick(t({ price: '59.00' }, ok({ offers: undefined }))), ['fail', { mismatches: [{ field: 'price', expected: '59.00', actual: null }] }]);
  const full = ok({ mpn: 'AB-1', sku: 'S1' });
  const wrong = t({ name: 'X', gtin: '4006381333931', mpn: 'X', sku: 'X' }, full);
  assert.equal(wrong.status, 'fail');
  assert.deepEqual((wrong.value as { mismatches: { field: string }[] }).mismatches.map((m) => m.field), ['name', 'gtin', 'mpn', 'sku']);
  assert.equal(t({ name: '' }, ok({ name: 'W' })).status, 'warn');
  assert.equal(t({ mpn: ' AB-1 ' }, full).status, 'pass');
});

test('sources.agree compares to the first source, in fixed order, per extractor', () => {
  const warn = run(page(ld(BASE) + microNoAvail + og('59.00', 'OutOfStock')), 'sources.agree');
  assert.deepEqual(pick(warn), ['warn', { sources: ['jsonld', 'microdata', 'opengraph'], differs: ['availability'] }]);
  const order = run(page(ld(BASE) + micro('59.00', 'OutOfStock') + og('49.00')), 'sources.agree');
  assert.equal(order.status, 'fail');
  assert.deepEqual(diff(order), ['price', 'availability']);
  assert.deepEqual((run(page(ld(BASE) + og('59.00')), 'sources.agree').value as { sources: string[] }).sources, ['jsonld', 'opengraph']);
});

test('sources.agree: variant pages are not a price difference', () => {
  const v = (price: string) => ld({ ...BASE, offers: offer({ price }) });
  assert.equal(run(page(v('20.00') + v('22.00') + og('22.00')), 'sources.agree').status, 'pass');
  assert.deepEqual(diff(run(page(v('20.00') + v('22.00') + og('21.00')), 'sources.agree')), ['price']);
});

test('variants.count with several records and offers', () => {
  assert.deepEqual(pick(run(page(ld(BASE) + ld({ ...BASE, name: 'B' })), 'variants.count', { variants: 1 })), ['fail', { expected: 1, actual: 2 }]);
  assert.equal(run(ok({ offers: [offer(), offer({ price: '60.00' })] }), 'variants.count', { variants: 1 }).status, 'pass');
});

test('tokens.ratio value is rounded and uses every record', () => {
  const D = { description: 'd'.repeat(70) }; // makes the product file size not divide 100
  const one = ok(D, textual() + `<p>${'x'.repeat(400)}</p>`);
  const two = page(ld({ ...BASE, ...D }) + ld({ ...BASE, ...D, name: 'Second widget' }) + textual() + `<p>${'x'.repeat(400)}</p>`);
  const ratio = (i: CaptureInput) => estTokens(visibleText(i.body)) / estTokens(productFile(extractProducts(i)));
  assert.ok(100 % estTokens(productFile(extractProducts(one))) !== 0);
  assert.equal(run(one, 'tokens.ratio').value, Math.round(ratio(one) * 100) / 100);
  assert.equal(run(two, 'tokens.ratio').value, Math.round(ratio(two) * 100) / 100);
  assert.ok((run(two, 'tokens.ratio').value as number) < (run(one, 'tokens.ratio').value as number));
});

test('tokens.answerAt with an exact count of visible characters', () => {
  const { pass, warn } = TOKEN_THRESHOLDS.answerAt;
  // the filler plus the separating space put the price at index `chars`
  const before = (chars: number) => page(ld(BASE) + `<p>${'x'.repeat(chars - 1)}</p><p>59.00 EUR</p>`);
  for (const [chars, status, t] of [[4 * pass, 'pass', pass], [4 * pass + 1, 'warn', pass + 1], [4 * warn, 'warn', warn], [4 * warn + 1, 'fail', warn + 1]] as const) {
    assert.deepEqual(pick(run(before(chars), 'tokens.answerAt')), [status, t]);
  }
  assert.deepEqual(pick(run(page(ld(BASE) + '<p>abcdefg 59.00</p>'), 'tokens.answerAt')), ['pass', 2]);
  const first = page(ld(BASE) + '<p>59.00 EUR</p>');
  assert.equal(run(first, 'text.price').status, 'pass');
  assert.deepEqual(pick(run(first, 'tokens.answerAt')), ['pass', 0]);
});

test('offer.availability counts offers with availability', () => {
  const a = offer();
  const none = offer({ availability: undefined });
  assert.deepEqual(pick(run(ok({ offers: [a, a] }), 'offer.availability')), ['pass', 2]);
  assert.deepEqual(pick(run(ok({ offers: [none, a, a] }), 'offer.availability')), ['warn', 2]);
});

test('offer.price says where a borrowed offer was taken from, and nothing on a normal page', () => {
  const md = '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Shirt</span><meta itemprop="sku" content="S1"></div>';
  assert.equal(run(page(md + ogMeta), 'offer.price').message, '1 offer with a price, taken from opengraph');
  assert.equal(run(ok(), 'offer.price').message, '1 offer with a price');
});

test('offer.price pluralises with 2 offers, borrowed or not', () => {
  assert.equal(run(ok({ offers: [offer(), offer({ price: '60.00' })] }), 'offer.price').message, '2 offers with a price');
  const off = (p: string) => `<div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="${p}"><meta itemprop="priceCurrency" content="EUR"></div>`;
  const md = `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Widget</span>${off('59.00')}${off('60.00')}</div>`;
  const bare = ld({ name: 'Widget' });
  assert.equal(run(page(bare + md), 'offer.price').message, '2 offers with a price, taken from microdata');
});

test('sources.agree: an unrounded price is the same price', () => {
  const S = ['jsonld', 'opengraph'];
  const p = (price: string) => ld({ ...BASE, offers: offer({ price: '38.71' }) }) + og(price, 'https://schema.org/InStock');
  assert.deepEqual(pick(run(page(p('38.707901')), 'sources.agree')), ['pass', { sources: S, differs: [] }]);
  assert.deepEqual(pick(run(page(p('38.704')), 'sources.agree')), ['fail', { sources: S, differs: ['price'] }]);
});
