import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProductRecord } from '../src/types.ts';
import { identityLinks, isJunkMpn, productId } from '../src/graph/ids.ts';

const rec = (over: Partial<ProductRecord>): ProductRecord => ({
  name: 'Thing', description: null, sku: null, gtin: null, mpn: null, brand: null,
  category: [], images: [], offers: [],
  source: { url: 'https://Shop.Example.com/x/thing/?utm_source=a', capturedAt: '2026-11-01T10:00:00.000Z', extractor: 'jsonld' },
  ...over,
});
const G = '04006381333931';
const g = `product:gtin:${G}`;
const m = 'product:mpn:lumina:atl-100';
const s = 'product:sku:shop.example.com:aur-1';
const full = { gtin: G, brand: 'Lumina', mpn: 'ATL-100', sku: 'AUR-1' };
const pick = (keys: ('gtin' | 'm' | 's')[]) =>
  rec({ ...(keys.includes('gtin') ? { gtin: G } : {}), ...(keys.includes('m') ? { brand: 'Lumina', mpn: 'ATL-100' } : {}),
    ...(keys.includes('s') ? { sku: 'AUR-1' } : {}) });

test('all 8 key combinations', () => {
  assert.deepEqual(identityLinks(pick(['gtin', 'm', 's'])), [{ alias: m, target: g }, { alias: s, target: g }]);
  assert.deepEqual(identityLinks(pick(['gtin', 'm'])), [{ alias: m, target: g }]);
  assert.deepEqual(identityLinks(pick(['gtin', 's'])), [{ alias: s, target: g }]);
  assert.deepEqual(identityLinks(pick(['m', 's'])), [{ alias: s, target: m }]);
  assert.deepEqual(identityLinks(pick(['gtin'])), []);
  assert.deepEqual(identityLinks(pick(['m'])), []);
  assert.deepEqual(identityLinks(pick(['s'])), []);
  assert.deepEqual(identityLinks(pick([])), []);
});

test('brand alone or mpn alone gives no m key', () => {
  assert.deepEqual(identityLinks(rec({ ...full, brand: null })), [{ alias: s, target: g }]);
  assert.deepEqual(identityLinks(rec({ ...full, mpn: null })), [{ alias: s, target: g }]);
  assert.deepEqual(identityLinks(rec({ brand: 'Lumina', sku: 'AUR-1' })), []);
});

test('non-ASCII brand uses slug; sku host from canonical url', () => {
  assert.deepEqual(identityLinks(rec({ gtin: G, brand: 'Müller Ünï', mpn: 'ATL-100', sku: 'A B' })), [
    { alias: 'product:mpn:müller-ünï:atl-100', target: g },
    { alias: 'product:sku:shop.example.com:a-b', target: g },
  ]);
});

test('lamp and chair fixtures', () => {
  const lamp = rec({ sku: 'AUR-TL-01', gtin: G, mpn: 'ATL-100', brand: 'Lumina' });
  assert.deepEqual(identityLinks(lamp), [
    { alias: 'product:mpn:lumina:atl-100', target: 'product:gtin:04006381333931' },
    { alias: 'product:sku:shop.example.com:aur-tl-01', target: 'product:gtin:04006381333931' },
  ]);
  const chair = rec({ sku: 'FJ-900', mpn: 'FJ900-BLK', brand: 'Nordsit',
    source: { url: 'https://chairs.example.org/products/fjord', capturedAt: '2026-11-20T09:00:00.000Z', extractor: 'jsonld' } });
  assert.deepEqual(identityLinks(chair), [{ alias: 'product:sku:chairs.example.org:fj-900', target: 'product:mpn:nordsit:fj900-blk' }]);
});

test('isJunkMpn', () => {
  for (const j of ['n-a', 'na', 'none', 'null', 'unknown', 'tbd', 'tba', 'not-applicable', 'does-not-apply', '0', '000', 'N/A', 'n.a.', 'NONE', 'ab', 'x'])
    assert.equal(isJunkMpn(j), true, j);
  for (const ok of ['abc', 'A1B', 'ATL-100', '001']) assert.equal(isJunkMpn(ok), false, ok);
});

test('punctuation-only mpn is junk', () => {
  for (const j of ['---', '?', '–']) assert.equal(isJunkMpn(j), true, j);
  const r = rec({ gtin: G, sku: 'AUR-1', brand: 'Lumina', mpn: '---' });
  assert.deepEqual(identityLinks(r), [{ alias: s, target: g }]);
  assert.equal(productId(r), g);
  assert.match(productId(rec({ brand: 'Lumina', mpn: '---' })), /^product:url:/);
});

test('brand slugging to a hash still keys m the same as productId', () => {
  const r = rec({ gtin: G, brand: '!!!', mpn: 'ATL-100' });
  const mKey = productId(rec({ brand: '!!!', mpn: 'ATL-100' }));
  assert.match(mKey, /^product:mpn:h[0-9a-f]{16}:atl-100$/);
  assert.deepEqual(identityLinks(r), [{ alias: mKey, target: g }]);
});

test('junk mpn behaves as if there were no m key', () => {
  const junk = { brand: 'Lumina', mpn: 'N/A' };
  assert.deepEqual(identityLinks(rec({ gtin: G, sku: 'AUR-1', ...junk })), [{ alias: s, target: g }]);
  assert.deepEqual(identityLinks(rec({ sku: 'AUR-1', ...junk })), []);
  assert.deepEqual(identityLinks(rec({ gtin: G, ...junk })), []);
  assert.match(productId(rec(junk)), /^product:url:/);
  assert.deepEqual(identityLinks(rec({ sku: 'AUR-1', brand: 'Lumina', mpn: 'AB' })), []);
  assert.equal(identityLinks(rec({ sku: 'AUR-1', brand: 'Lumina', mpn: 'ABC' })).length, 1);
});

test('a junk mpn does not form a product id', () => {
  const url = (u: string) => ({ source: { url: u, capturedAt: '2026-11-01T10:00:00.000Z', extractor: 'jsonld' as const } });
  for (const mpn of ['N/A', 'AB', '---']) {
    const a = productId(rec({ brand: 'Lumina', mpn, ...url('https://shop.example.com/a') }));
    const b = productId(rec({ brand: 'Lumina', mpn, ...url('https://shop.example.com/b') }));
    assert.notEqual(a, b, mpn);
    assert.match(a, /^product:url:/);
    assert.match(b, /^product:url:/);
    const sa = productId(rec({ brand: 'Lumina', mpn, sku: 'S1', ...url('https://shop.example.com/a') }));
    const sb = productId(rec({ brand: 'Lumina', mpn, sku: 'S2', ...url('https://shop.example.com/b') }));
    assert.equal(sa, 'product:sku:shop.example.com:s1');
    assert.equal(sb, 'product:sku:shop.example.com:s2');
    assert.equal(productId(rec({ gtin: G, brand: 'Lumina', mpn })), g);
  }
  assert.equal(productId(rec({ brand: 'Lumina', mpn: 'ATL-100' })), m);
});

test('junk mpn alone yields no links', () => {
  assert.deepEqual(identityLinks(rec({ brand: 'Lumina', mpn: 'N/A' })), []);
});

test('mpn without brand does not form an mpn id', () => {
  assert.equal(productId(rec({ mpn: 'ATL-100', sku: 'AUR-1' })), s);
});
