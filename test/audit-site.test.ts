import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditSite } from '../src/audit/site.ts';
import { gtinCheckDigitValid } from '../src/audit/checks.ts';
import type { CheckResult, SitePage } from '../src/bench/types.ts';
import type { ProductRecord } from '../src/types.ts';
import { cpuMs } from './cpu-time.ts';

interface Opts { gtin?: string | null; brand?: string | null; mpn?: string | null; price?: string; cur?: string; noOffer?: boolean }
const rec = (o: Opts = {}): ProductRecord => ({
  name: 'Kettle', description: null, sku: null,
  gtin: o.gtin === undefined ? null : o.gtin, mpn: o.mpn === undefined ? null : o.mpn, brand: o.brand === undefined ? null : o.brand,
  category: [], images: [],
  offers: o.noOffer ? [] : [{ price: o.price ?? '10.00', priceCurrency: o.cur ?? 'USD', availability: null, seller: null, url: null }],
  source: { url: 'https://a.example.com/p', capturedAt: '2000-01-01T00:00:00.000Z', extractor: 'jsonld' },
});
const page = (file: string, role: 'own' | 'competitor', r?: Opts): SitePage => ({ file, role, records: r === undefined ? [] : [rec(r)] });

/** A 14-digit GTIN with a valid check digit, distinct for each n >= 1. */
function gt(n: number): string {
  const body = String(n).padStart(13, '0');
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(body[12 - i]) * (i % 2 === 0 ? 3 : 1);
  const g = body + String((10 - (sum % 10)) % 10);
  assert.ok(gtinCheckDigitValid(g));
  return g;
}
const G1 = gt(1), G2 = gt(2), G3 = gt(3), G4 = gt(4);
const identity = (p: SitePage[]) => auditSite(p)[0]!;
const position = (p: SitePage[]) => auditSite(p)[1]!;
const clean = { conflicts: [], ownWithoutKey: [] };

test('returns identity then pricePosition', () => {
  assert.deepEqual(auditSite([]).map((r) => r.id), ['site.identity', 'site.pricePosition']);
});

test('skip values: identity null, pricePosition []', () => {
  const r = auditSite([page('a.html', 'own'), page('c.html', 'competitor', { gtin: G1 })]);
  assert.equal(r[0]!.status, 'skip');
  assert.equal(r[0]!.value, null);
  assert.equal(r[1]!.status, 'skip');
  assert.deepEqual(r[1]!.value, []);
});

test('gtin conflict fails, in either page order', () => {
  const own = page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-100' });
  const comp = page('c.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-200' });
  for (const pages of [[own, comp], [comp, own]]) {
    const r = identity(pages);
    assert.equal(r.status, 'fail');
    assert.deepEqual(r.value, { conflicts: [{ key: 'gtin', value: G1, files: ['a.html', 'c.html'] }], ownWithoutKey: [] });
  }
});

test('mpn-only conflict warns, in either page order', () => {
  const own = page('z.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-100' });
  const comp = page('c.html', 'competitor', { gtin: G2, brand: 'ACME', mpn: 'k 100' });
  for (const pages of [[own, comp], [comp, own]]) {
    const r = identity(pages);
    assert.equal(r.status, 'warn');
    assert.deepEqual(r.value, { conflicts: [{ key: 'mpn', value: 'acme:k-100', files: ['c.html', 'z.html'] }], ownWithoutKey: [] });
  }
});

test('conflict between two competitors only is not reported', () => {
  const r = identity([
    page('a.html', 'own', { gtin: G3, brand: 'Other', mpn: 'X-999' }),
    page('c1.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-100' }),
    page('c2.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-200' }),
  ]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
});

test('junk mpn is ignored as a key', () => {
  const r = identity([page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'N/A' }), page('c.html', 'competitor', { gtin: G2, brand: 'Acme', mpn: 'N/A' })]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
});

test('own page with gtin but no brand has no mk and does not throw', () => {
  const r = identity([page('a.html', 'own', { gtin: G1, brand: null, mpn: 'K-100' }), page('c.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-100' })]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
});

test('the mk uses the brand: same mpn, different brand and gtin is no conflict', () => {
  const r = identity([page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-100' }), page('c.html', 'competitor', { gtin: G2, brand: 'Other', mpn: 'K-100' })]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
});

test('null gtins never match', () => {
  const r = identity([page('a.html', 'own', { brand: 'Acme', mpn: 'K-100' }), page('c.html', 'competitor', { brand: 'Acme', mpn: 'K-200' })]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
});

test('identical keys are not a conflict', () => {
  const r = identity([page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-100' }), page('c.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-100' })]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
});

test('all-zero and bad-check-digit gtins are not keys', () => {
  const bad = G1.slice(0, 13) + String((Number(G1[13]) + 1) % 10);
  for (const g of ['00000000000000', bad]) {
    const r = identity([page('a.html', 'own', { gtin: g, brand: 'Acme', mpn: 'K-100' }), page('c.html', 'competitor', { gtin: g, brand: 'Acme', mpn: 'K-200' })]);
    assert.equal(r.status, 'pass');
    assert.deepEqual(r.value, clean);
    // a bad gtin with no mk leaves the own page without a key
    const w = identity([page('a.html', 'own', { gtin: g })]);
    assert.equal(w.status, 'warn');
    assert.deepEqual(w.value, { conflicts: [], ownWithoutKey: ['a.html'] });
    // and it is no pricePosition key either
    assert.equal(position([page('a.html', 'own', { gtin: g }), page('c.html', 'competitor', { gtin: g })]).status, 'skip');
  }
});

test('own page without key warns; gtin-only own page is fine; pages without records ignored', () => {
  const r = identity([page('b.html', 'own', {}), page('a.html', 'own', {}), page('g.html', 'own', { gtin: G1 }), page('n.html', 'own')]);
  assert.equal(r.status, 'warn');
  assert.deepEqual(r.value, { conflicts: [], ownWithoutKey: ['a.html', 'b.html'] });
});

test('a group of 3 pages is one entry with three sorted files', () => {
  const r = identity([
    page('c2.html', 'competitor', { gtin: G1, brand: 'Beta', mpn: 'K-3' }),
    page('a.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-1' }),
    page('c1.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-2' }),
  ]);
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.value, { conflicts: [{ key: 'gtin', value: G1, files: ['a.html', 'c1.html', 'c2.html'] }], ownWithoutKey: [] });
});

test('conflicts sorted by key then value; gtin conflict beats mpn conflict and the warning', () => {
  const r = identity([
    page('a2.html', 'own', { gtin: G4, brand: 'Acme', mpn: 'K-1' }),
    page('b2.html', 'competitor', { gtin: G4, brand: 'Acme', mpn: 'K-2' }),
    page('a1.html', 'own', { gtin: G3, brand: 'Acme', mpn: 'K-3' }),
    page('b1.html', 'competitor', { gtin: G3, brand: 'Acme', mpn: 'K-4' }),
    page('m1.html', 'own', { gtin: gt(10), brand: 'Zed', mpn: 'Z-1' }),
    page('m2.html', 'competitor', { gtin: gt(11), brand: 'Zed', mpn: 'Z-1' }),
    page('k.html', 'own', {}),
  ]);
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.value, {
    conflicts: [
      { key: 'gtin', value: G3, files: ['a1.html', 'b1.html'] },
      { key: 'gtin', value: G4, files: ['a2.html', 'b2.html'] },
      { key: 'mpn', value: 'zed:z-1', files: ['m1.html', 'm2.html'] },
    ],
    ownWithoutKey: ['k.html'],
  });
});

test('mpn conflicts are sorted by value, not page order', () => {
  const r = identity([
    page('z.html', 'own', { gtin: G1, brand: 'Acme', mpn: 'K-9' }),
    page('y.html', 'competitor', { gtin: G2, brand: 'Acme', mpn: 'K-9' }),
    page('a.html', 'own', { gtin: G3, brand: 'Acme', mpn: 'K-1' }),
    page('b.html', 'competitor', { gtin: G4, brand: 'Acme', mpn: 'K-1' }),
  ]);
  assert.equal(r.status, 'warn');
  assert.deepEqual(r.value, {
    conflicts: [
      { key: 'mpn', value: 'acme:k-1', files: ['a.html', 'b.html'] },
      { key: 'mpn', value: 'acme:k-9', files: ['y.html', 'z.html'] },
    ],
    ownWithoutKey: [],
  });
});

test('records[0] only', () => {
  const own: SitePage = { file: 'a.html', role: 'own', records: [rec({ gtin: G1, brand: 'Acme', mpn: 'K-100' }), rec({ gtin: G2, brand: 'Acme', mpn: 'K-200' })] };
  const r = identity([own, page('c.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-200' })]);
  assert.equal(r.status, 'fail');
  assert.deepEqual(r.value, { conflicts: [{ key: 'gtin', value: G1, files: ['a.html', 'c.html'] }], ownWithoutKey: [] });
});

test('competitors that conflict with each other, plus a clean own page, pass', () => {
  const r = identity([
    page('c1.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-1' }),
    page('c2.html', 'competitor', { gtin: G1, brand: 'Acme', mpn: 'K-2' }),
    page('a.html', 'own', { gtin: G3, brand: 'Own', mpn: 'O-1' }),
  ]);
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.value, clean);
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
  // c6 is an own page: never a competitor, but it gets its own row
  assert.deepEqual(r.value, [
    { file: 'a.html', price: '12.00', currency: 'USD', min: '9.50', max: '100.00', competitors: 3 },
    { file: 'c6.html', price: '1.00', currency: 'USD', min: '9.50', max: '100.00', competitors: 3 },
  ]);
});

test('pricePosition rows are sorted by file regardless of input order', () => {
  const r = position([
    page('z.html', 'own', { gtin: G1, price: '5.00' }),
    page('a.html', 'own', { gtin: G2, price: '6.00' }),
    page('c1.html', 'competitor', { gtin: G1, price: '4.00' }),
    page('c2.html', 'competitor', { gtin: G2, price: '7.00' }),
  ]);
  assert.deepEqual(r.value, [
    { file: 'a.html', price: '6.00', currency: 'USD', min: '7.00', max: '7.00', competitors: 1 },
    { file: 'z.html', price: '5.00', currency: 'USD', min: '4.00', max: '4.00', competitors: 1 },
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

test('every message is one non-empty line', () => {
  const sets: SitePage[][] = [
    [],
    [page('a.html', 'own', { gtin: G1, brand: 'A', mpn: 'K-1' }), page('c.html', 'competitor', { gtin: G1, brand: 'A', mpn: 'K-2' })],
    [page('a.html', 'own', { gtin: G1, brand: 'A', mpn: 'K-1' }), page('c.html', 'competitor', { gtin: G2, brand: 'A', mpn: 'K-1' })],
    [page('a.html', 'own', {})],
    [page('a.html', 'own', { gtin: G1 }), page('c.html', 'competitor', { gtin: G1 })],
    [page('a.html', 'own', { gtin: G1, brand: 'A', mpn: 'K-1' })],
  ];
  for (const s of sets) for (const r of auditSite(s) as readonly CheckResult[]) assert.match(r.message, /^[^\n\r]+$/);
});

test('10,000 pages stay fast and serialisable for every key layout', () => {
  const layouts: { name: string; make: (i: number) => Opts; role: (i: number) => 'own' | 'competitor' }[] = [
    { name: 'one gtin, distinct mk', make: (i) => ({ gtin: G1, brand: 'Acme', mpn: `K-${i}` }), role: (i) => (i % 2 ? 'own' : 'competitor') },
    { name: 'all distinct', make: (i) => ({ gtin: gt(i + 100), brand: 'Acme', mpn: `K-${i}` }), role: () => 'own' },
    { name: 'half own half competitor, same keys', make: () => ({ gtin: G1, brand: 'Acme', mpn: 'K-1' }), role: (i) => (i < 5000 ? 'own' : 'competitor') },
  ];
  for (const l of layouts) {
    const pages = Array.from({ length: 10_000 }, (_, i) => page(`p${i}.html`, l.role(i), l.make(i)));
    let out: unknown;
    const ms = cpuMs(() => { out = auditSite(pages); });
    assert.ok(ms < 1000, `${l.name}: ${ms}ms`);
    assert.doesNotThrow(() => JSON.stringify(out), l.name);
  }
});
