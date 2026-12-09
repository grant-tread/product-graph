import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp-dir.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const FIXTURES = join(ROOT, 'fixtures');
const MANIFEST = join(FIXTURES, 'audit-manifest.json');
const cli = (...args: string[]) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 60000, cwd: ROOT });
const audit = (manifest: string, format: 'json' | 'text') => cli('audit', FIXTURES, '--manifest', manifest, '--format', format);

type Status = 'pass' | 'warn' | 'fail' | 'skip' | 'info';
interface Check { id: string; status: Status; value: unknown }
const statuses = (checks: readonly Check[]): Record<string, Status> => Object.fromEntries(checks.map((c) => [c.id, c.status]));

// Hand-derived from the three fixtures. Each page's visible text is only
// "Brewline Kettle Brewline Electric Kettle" (the price lives only in JSON-LD, which is not visible).
const A: Record<string, Status> = {
  'extract.found': 'pass',
  'identity.key': 'pass',        // valid gtin13 4006381333948 gives a product:gtin: id
  'identity.gtin': 'pass',       // GS1 check digit: sum 92, (10 - 2) % 10 = 8
  'offer.price': 'pass',
  'offer.availability': 'pass',
  'sources.agree': 'skip',       // only the JSON-LD extractor finds a product
  'text.price': 'fail',          // 59.00 is not in the visible text
  'truth.match': 'pass',         // every expected field equals the JSON-LD
  'variants.count': 'pass',      // expected 1, one record
  'tokens.ratio': 'pass',        // 10 text tokens against a longer product file, ratio well under 10
  'tokens.answerAt': 'fail',     // price absent from the text, so the answer is never reached
  'jsonld.valid': 'pass',        // one JSON-LD block, it parses
};
const B: Record<string, Status> = {
  ...A,
  'identity.key': 'warn',        // no gtin; brand+mpn gives product:mpn:
  'identity.gtin': 'skip',       // no gtin to check
  'truth.match': 'skip',         // competitor, no expected values
  'variants.count': 'skip',      // no expected variant count
};
const C: Record<string, Status> = {
  ...A,
  'identity.gtin': 'pass',       // 4006381333955: sum 95, check digit 5
  'truth.match': 'skip',
  'variants.count': 'skip',
};

test('audit of the kettle fixtures matches the hand-derived statuses', () => {
  const r = audit(MANIFEST, 'json');
  assert.equal(r.status, 1, r.stderr); // own page has failing checks
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.pages.map((p: { file: string; role: string }) => [p.file, p.role]), [
    ['shop-a-kettle.html', 'own'], ['shop-b-kettle.html', 'competitor'], ['shop-c-kettle.html', 'competitor'],
  ]);
  assert.deepEqual(statuses(report.pages[0].checks), A);
  assert.deepEqual(statuses(report.pages[1].checks), B);
  assert.deepEqual(statuses(report.pages[2].checks), C);
  assert.equal(report.pages[1].checks.find((c: Check) => c.id === 'identity.key').value, 'mpn');
  assert.equal(report.pages[0].checks.find((c: Check) => c.id === 'tokens.answerAt').value, null);

  // Site: A and C share the brand+mpn key brewline:bk-200 but carry two different gtins, and A is own, so warn.
  // B has no gtin so it is not part of that group. A has both keys, so ownWithoutKey is empty.
  // site.pricePosition skips: no competitor shares A's gtin (C's differs, B has none).
  assert.deepEqual(statuses(report.site), { 'site.identity': 'warn', 'site.pricePosition': 'skip' });
  assert.deepEqual(report.site[0].value, {
    conflicts: [{ key: 'mpn', value: 'brewline:bk-200', files: ['shop-a-kettle.html', 'shop-c-kettle.html'] }],
    ownWithoutKey: [],
  });
  assert.deepEqual(report.site[1].value, []);

  // Score over own page A plus site checks. Scored page weights 3+3+1+3+2+2+4+2+1+1+1 = 23, earned 23-2-1 = 20;
  // site.identity weight 3 at warn = 1.5 of 3; 100 * 21.5 / 26 = 82.7, rounds to 83.
  assert.equal(report.score, 83);
  assert.deepEqual(report.counts, { pass: 9, warn: 1, fail: 2, skip: 2, info: 0 });
  assert.deepEqual(report.regressions, []);
});

test('repeat runs are byte-identical in text and JSON', () => {
  for (const format of ['text', 'json'] as const) {
    const a = audit(MANIFEST, format);
    const b = audit(MANIFEST, format);
    assert.equal(a.status, 1);
    assert.ok(a.stdout.length > 0);
    assert.equal(a.stdout, b.stdout);
  }
  const text = audit(MANIFEST, 'text').stdout;
  assert.match(text, /^product-graph audit: score 83\/100 \(pass 9, warn 1, fail 2, skip 2, info 0\)\n/);
  assert.match(text, /^ {2}FAIL {2}text\.price {2}/m);
  assert.match(text, /^ {2}FAIL {2}tokens\.answerAt {2}/m);
  assert.match(text, /^ {2}WARN {2}site\.identity {2}/m);
});

test('a gtin conflict between two pages fails site.identity and exits 1', () => {
  const dir = tempDir('pg-e2e-audit-');
  const read = (f: string) => readFileSync(join(FIXTURES, f), 'utf8');
  // C gets A's gtin but keeps a different mpn: one gtin, two brand+mpn keys, and A is own.
  const c = read('shop-c-kettle.html').replace('4006381333955', '4006381333948').replace('BK-200', 'BK-300');
  writeFileSync(join(dir, 'shop-a-kettle.html'), read('shop-a-kettle.html'));
  writeFileSync(join(dir, 'shop-b-kettle.html'), read('shop-b-kettle.html'));
  writeFileSync(join(dir, 'shop-c-kettle.html'), c);
  const r = cli('audit', dir, '--manifest', MANIFEST, '--format', 'json');
  assert.equal(r.status, 1, r.stderr);
  const site = JSON.parse(r.stdout).site.find((s: Check) => s.id === 'site.identity');
  assert.equal(site.status, 'fail');
  assert.deepEqual(site.value, {
    conflicts: [{ key: 'gtin', value: '04006381333948', files: ['shop-a-kettle.html', 'shop-c-kettle.html'] }],
    ownWithoutKey: [],
  });
});

test('changing the expected price gives exit 1 and a truth.match fail', () => {
  const dir = tempDir('pg-e2e-audit-');
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  manifest.pages[0].expected.price = '49.00';
  const path = join(dir, 'm.json');
  writeFileSync(path, JSON.stringify(manifest));
  for (const f of ['shop-a-kettle.html', 'shop-b-kettle.html', 'shop-c-kettle.html']) copyFileSync(join(FIXTURES, f), join(dir, f));
  const r = cli('audit', dir, '--manifest', path, '--format', 'json');
  assert.equal(r.status, 1, r.stderr);
  const truth = JSON.parse(r.stdout).pages[0].checks.find((c: Check) => c.id === 'truth.match');
  assert.equal(truth.status, 'fail');
  assert.deepEqual(truth.value, { mismatches: [{ field: 'price', expected: '49.00', actual: '59.00' }] });
});

test('bench runs, exits 0 and lists arm R', () => {
  const r = cli('bench');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^R +84 /m);
});
