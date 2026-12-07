import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditSite } from '../src/audit/site.ts';
import type { SitePage } from '../src/bench/types.ts';
import type { ProductRecord } from '../src/types.ts';

interface Opts { gtin?: string | null; brand?: string | null; mpn?: string | null; price?: string; cur?: string; noOffer?: boolean }
const rec = (o: Opts = {}): ProductRecord => ({
  name: 'Kettle', description: null, sku: null,
  gtin: o.gtin === undefined ? null : o.gtin, mpn: o.mpn === undefined ? null : o.mpn, brand: o.brand === undefined ? null : o.brand,
  category: [], images: [],
  offers: o.noOffer ? [] : [{ price: o.price ?? '10.00', priceCurrency: o.cur ?? 'USD', availability: null, seller: null, url: null }],
  source: { url: 'https://a.example.com/p', capturedAt: '2000-01-01T00:00:00.000Z', extractor: 'jsonld' },
});
const page = (file: string, role: 'own' | 'competitor', r?: Opts): SitePage => ({ file, role, records: r === undefined ? [] : [rec(r)] });
const G1 = '04006381333931', G2 = '04006381333948';
const identity = (p: SitePage[]) => auditSite(p)[0]!;
const position = (p: SitePage[]) => auditSite(p)[1]!;

test('returns identity then pricePosition', () => {
  assert.deepEqual(auditSite([]).map((r) => r.id), ['site.identity', 'site.pricePosition']);
});

test('identity skips with no own record', () => {
  assert.equal(identity([page('a.html', 'own'), page('c.html', 'competitor', { gtin: G1 })]).status, 'skip');
});

test('identity conflict by gtin: same gtin, different brand+mpn', () => {
  const r = identity([page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-100' }), page('c.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-200' })]);
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.value, { conflicts: [{ a: 'a.html', b: 'c.html', key: 'gtin' }], ownWithoutKey: [] });
});

test('identity conflict by mpn: same brand+mpn, different gtin', () => {
  const r = identity([page('z.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-100' }), page('c.html', 'competitor', { gtin: G2, brand: 'ACME', mpn: 'k 100' })]);
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.value, { conflicts: [{ a: 'c.html', b: 'z.html', key: 'mpn' }], ownWithoutKey: [] });
});

test('conflict between two competitors only is not reported', () => {
  const r = identity([
    page('a.html', 'own', { gtin: '04006381333900', brand: 'Other', mpn: 'X-999' }),
    page('c1.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-100' }),
    page('c2.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-200' }),
  ]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, { conflicts: [], ownWithoutKey: [] });
});

test('junk mpn is ignored as a key', () => {
  const r = identity([page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'N/A' }), page('c.html', 'competitor', { gtin: G2, brand: 'Acme', mpn: 'N/A' })]);
  assert.equal(r.status, 'pass');
});

test('conflict needs both sides to have the other key', () => {
  const r = identity([page('a.html', 'own', { gtin: G1 }), page('c.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-100' })]);
  assert.equal(r.status, 'pass');
});

test('own page without key warns; page with only gtin is fine; pages without records ignored', () => {
  const r = identity([page('b.html', 'own', {}), page('a.html', 'own', {}), page('g.html', 'own', { gtin: G1 }), page('n.html', 'own')]);
  assert.equal(r.status, 'warn');
  assert.deepEqual(r.value, { conflicts: [], ownWithoutKey: ['a.html', 'b.html'] });
});

test('conflicts are sorted, deduped per pair and key, and beat the warning', () => {
  const r = identity([
    page('m.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-300' }),
    page('b.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-100' }),
    page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-200' }),
    page('k.html', 'own', {}),
  ]);
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.value, {
    conflicts: [
      { a: 'a.html', b: 'b.html', key: 'gtin' },
      { a: 'a.html', b: 'm.html', key: 'gtin' },
      { a: 'b.html', b: 'm.html', key: 'gtin' },
    ],
    ownWithoutKey: ['k.html'],
  });
});

test('pricePosition: min/max by comparePrice, sorted by file, currency mismatch excluded', () => {
  const r = position([
    page('b.html', 'own', { gtin: G2, price: '5.00' }),
    page('a.html', 'own', { gtin: G1, price: '12.00' }),
    page('c1.html', 'competitor', { gtin: G1, price: '10.00' }),
    page('c2.html', 'competitor', { gtin: G1, price: '9.50' }),
    page('c3.html', 'competitor', { gtin: G1, price: '100.00' }),
    page('c4.html', 'competitor', { gtin: G1, price: '1.00', cur: 'EUR' }),
    page('c5.html', 'competitor', { gtin: G1, price: '1.00', noOffer: true }),
    page('c6.html', 'own', { gtin: G1, price: '1.00' }),
  ]);
  assert.equal(r.status, 'info');
  // c6 is an own page: never counted as a competitor, but it gets its own row
  assert.deepEqual(r.value, [
    { file: 'a.html', price: '12.00', currency: 'USD', min: '9.50', max: '100.00', competitors: 3 },
    { file: 'c6.html', price: '1.00', currency: 'USD', min: '9.50', max: '100.00', competitors: 3 },
  ]);
});

test('pricePosition skips when no own page qualifies', () => {
  for (const pages of [
    [page('a.html', 'own', { gtin: G1 }), page('c.html', 'competitor', { gtin: G2 })],
    [page('a.html', 'own', { gtin: G1 }), page('c.html', 'competitor', { gtin: G1, cur: 'EUR' })],
    [page('a.html', 'own', { gtin: null }), page('c.html', 'competitor', { gtin: G1 })],
    [page('a.html', 'own', { gtin: G1, noOffer: true }), page('c.html', 'competitor', { gtin: G1 })],
    [page('a.html', 'own', { gtin: G1 })],
  ]) {
    const r = position(pages);
    assert.equal(r.status, 'skip');
    assert.deepEqual(r.value, []);
  }
});
