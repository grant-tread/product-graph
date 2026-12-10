import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditPage } from '../src/audit/checks.ts';
import type { CheckId, CheckResult } from '../src/bench/types.ts';
import type { CaptureInput } from '../src/types.ts';

const U = 'https://shop.example.org/p/x';
const pg = (body: string): CaptureInput => ({ url: U, capturedAt: '2026-01-01T00:00:00.000Z', contentType: 'text/html', body });
const ld = (o: object): string => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const off = (price: string, extra: object = {}) => ({ '@type': 'Offer', price, priceCurrency: 'GBP', ...extra });
const grp = (u2: string): string => ld({
  '@type': 'ProductGroup', name: 'Serum',
  hasVariant: [
    { '@type': 'Product', sku: 'A', offers: off('92', { url: 'https://shop.example.org/p/a' }) },
    { '@type': 'Product', sku: 'X', offers: off('118', { url: u2 }) },
  ],
});
const get = (rs: readonly CheckResult[], id: CheckId): CheckResult => rs.find((r) => r.id === id)!;
const both = (body: string): [CheckResult, CheckResult] => {
  const rs = auditPage(pg(body), undefined);
  return [get(rs, 'text.price'), get(rs, 'tokens.answerAt')];
};

test('1: offer whose url names the page (tracking params, fragment) is the one checked', () => {
  const body = grp(U + '/?utm_source=a#top') + '<p>Now 118.00</p>';
  const [p, a] = both(body);
  assert.deepEqual([p.status, p.value, a.status, a.value], ['pass', '118', 'pass', 1]);
  const rs = auditPage(pg(body), undefined);
  assert.equal(get(rs, 'offer.price').message, '1 offer with a price');
});

test('2: no offer names the page, fall back to the first offer', () => {
  const [p, a] = both(grp('https://shop.example.org/p/b') + '<p>Now 118.00</p>');
  assert.deepEqual([p.status, p.value, a.status, a.value], ['fail', '92', 'fail', null]);
});

test('3: page names the 118 offer, text shows only 92: fail', () => {
  const [p, a] = both(grp(U) + '<p>Now 92.00</p>');
  assert.deepEqual([p.status, p.value, a.status, a.value], ['fail', '118', 'fail', null]);
});

test('4: offer on another host is not the page', () => {
  const [p, a] = both(grp('https://other.example.org/p/x') + '<p>Now 118.00</p>');
  assert.deepEqual([p.status, p.value, a.status, a.value], ['fail', '92', 'fail', null]);
});

test('5: offer without url behaves as before', () => {
  const [p, a] = both(ld({ '@type': 'Product', name: 'W', offers: off('92') }) + '<p>Now 92.00</p>');
  assert.deepEqual([p.status, p.value, a.status], ['pass', '92', 'pass']);
});

test('6: first record has no offer, later record names the page: checks run on it', () => {
  const body = ld({ '@type': 'Product', name: 'A', sku: 'A' })
    + ld({ '@type': 'Product', name: 'B', sku: 'B', offers: off('7.00', { priceCurrency: 'EUR', url: U }) })
    + '<p>7.00</p>';
  const [p, a] = both(body);
  assert.deepEqual([p.status, p.value, a.status], ['pass', '7.00', 'pass']);
});

test('7: hostile fast linear: 20,000 offers none at the page URL', () => {
  const offers = Array.from({ length: 20000 }, (_, i) => off('5.00', { url: `https://shop.example.org/o/${i}` }));
  const body = ld({ '@type': 'Product', name: 'W', offers }) + '<p>5.00</p>';
  const t = performance.now();
  both(body);
  assert.ok(performance.now() - t < 2000);
});
