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

test('returns the 11 page checks in CHECKS order', () => {
  const expected = CHECKS.filter((c) => c.scope === 'page').map((c) => c.id);
  assert.equal(expected.length, 11);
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
