import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp-dir.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const MIB = 1024 * 1024;

const PRODUCT = `<!doctype html><title>Lamp</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Aurora Lamp","sku":"A1","gtin13":"4006381333931","mpn":"ATL-100","brand":{"@type":"Brand","name":"Lumina"},"offers":{"@type":"Offer","price":"49.99","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script>
<body><h1>Aurora Lamp</h1><p>49.99 USD In stock</p></body>`;
const NO_PRODUCT = '<!doctype html><body><h1>Nothing here</h1></body>';

const entry = (file: string, extra: object = {}) =>
  ({ file, url: 'https://shop.example.com/p/x', role: 'own', ...extra });

/** A temp dir holding the given pages and an audit.json (unless manifest is null). */
function setup(pages: Record<string, string>, manifest: unknown): string {
  const dir = tempDir('pg-audit-');
  for (const [f, body] of Object.entries(pages)) writeFileSync(join(dir, f), body);
  if (manifest !== null) writeFileSync(join(dir, 'audit.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  return dir;
}
const audit = (...args: string[]) => spawnSync('node', [CLI, 'audit', ...args], { encoding: 'utf8', timeout: 30000 });
const good = (): string => setup({ 'a.html': PRODUCT }, { pages: [entry('a.html')] });
// stderr may also carry Node's SQLite ExperimentalWarning lines; the error is one line starting "error:".
const errorLine = (r: ReturnType<typeof audit>): string => r.stderr.split('\n').find((l) => l.startsWith('error:')) ?? '';
const rejects = (r: ReturnType<typeof audit>, pattern?: RegExp): void => {
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '', 'no partial report on stdout');
  assert.match(errorLine(r), /^error: audit: .+/);
  if (pattern) assert.match(errorLine(r), pattern);
};

test('a clean own page exits 0 with a text report', () => {
  const r = audit(good());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^product-graph audit: score 100\/100 /);
  assert.match(r.stdout, /a\.html \[own\]/);
});

test('--format json prints the report; two runs are byte-identical', () => {
  const dir = good();
  const a = audit(dir, '--format', 'json');
  const b = audit(dir, '--format', 'json');
  assert.equal(a.status, 0);
  assert.equal(JSON.parse(a.stdout).version, 1);
  assert.ok(a.stdout.endsWith('}\n'));
  assert.equal(a.stdout, b.stdout);
  assert.equal(audit(dir).stdout, audit(dir).stdout);
});

test('an own page with a failing check exits 1', () => {
  const dir = setup({ 'a.html': NO_PRODUCT }, { pages: [entry('a.html')] });
  const r = audit(dir);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL {2}extract\.found/);
});

test('a failing competitor page does not fail the run', () => {
  const dir = setup({ 'a.html': PRODUCT, 'c.html': NO_PRODUCT }, { pages: [entry('a.html'), entry('c.html', { role: 'competitor' })] });
  assert.equal(audit(dir).status, 0);
});

test('--min-score: below the score exits 1, at it exits 0', () => {
  const dir = setup({ 'a.html': PRODUCT }, { pages: [entry('a.html', { expected: { brand: 'Other' } })] }); // truth.match warn
  const score = JSON.parse(audit(dir, '--format', 'json').stdout).score as number;
  assert.ok(score < 100 && score > 0);
  assert.equal(audit(dir, '--min-score', String(score)).status, 0);
  assert.equal(audit(dir, '--min-score', String(score + 1)).status, 1);
});

test('bad usage exits 2: min-score, format, flag, missing dir argument', () => {
  const dir = good();
  for (const bad of ['101', '-1', '1.5', 'abc', '']) rejects(audit(dir, `--min-score=${bad}`), /--min-score/);
  assert.equal(audit(dir, '--min-score', '-1').status, 2); // parseArgs refuses a value starting with "-"
  rejects(audit(dir, '--format', 'xml'), /--format/);
  assert.equal(audit(dir, '--nope').status, 2);
  assert.equal(audit().status, 2);
  assert.equal(audit(dir, dir).status, 2);
});

test('manifest problems exit 2', () => {
  const p = (pages: unknown) => ({ pages });
  const cases: Array<[string, unknown, Record<string, string>?]> = [
    ['missing manifest', null],
    ['not json', '{nope'],
    ['array', '[]'],
    ['extra top-level key', { pages: [entry('a.html')], extra: 1 }],
    ['zero entries', p([])],
    ['unknown entry key', p([entry('a.html', { color: 'red' })])],
    ['unknown expected key', p([entry('a.html', { expected: { colour: 'red' } })])],
    ['bad expected price', p([entry('a.html', { expected: { price: '1,5' } })])],
    ['bad expected variants', p([entry('a.html', { expected: { variants: 0 } })])],
    ['empty expected string', p([entry('a.html', { expected: { brand: '' } })])],
    ['non-html file', p([entry('a.txt')])],
    ['duplicate files', p([entry('a.html'), entry('a.html')])],
    ['bad url', p([entry('a.html', { url: 'ftp://x/y' })])],
    ['bad capturedAt', p([entry('a.html', { capturedAt: '2026-01-01' })])],
    ['bad role', p([entry('a.html', { role: 'boss' })])],
    ['no own page', p([entry('a.html', { role: 'competitor' })])],
    ['newline in file name', p([entry('a\n  PASS  x.html')])],
    ['control char in file name', p([entry('a\u007f.html')])],
    ['missing page file', p([entry('gone.html')])],
  ];
  for (const [name, manifest] of cases) {
    const dir = setup({ 'a.html': PRODUCT, 'a.txt': 'x' }, manifest);
    const r = audit(dir);
    assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    assert.equal(r.stdout, '', name);
    assert.match(errorLine(r), /^error: audit: /, name);
  }
});

test('manifest of 1 MiB + 1 byte is rejected before parsing; 10,001 entries rejected', () => {
  rejects(audit(setup({}, `{"pages":[],"pad":"${'x'.repeat(MIB)}"}`)), /manifest is larger/);
  const many = Array.from({ length: 10_001 }, (_, i) => entry(`p${i}.html`));
  rejects(audit(setup({}, { pages: many })), /1-10000/);
});

test('--manifest overrides the default location', () => {
  const dir = setup({ 'a.html': PRODUCT }, null);
  const m = join(tempDir('pg-audit-m-'), 'm.json');
  writeFileSync(m, JSON.stringify({ pages: [entry('a.html')] }));
  assert.equal(audit(dir, '--manifest', m).status, 0);
  rejects(audit(dir));
});

test('escape attempts are rejected: .., absolute, symlink out, sibling-prefix dir', () => {
  const outer = tempDir('pg-audit-out-');
  writeFileSync(join(outer, 'x.html'), PRODUCT);
  const dir = setup({ 'a.html': PRODUCT }, null);
  symlinkSync(join(outer, 'x.html'), join(dir, 'link.html'));
  const m = (file: string) => writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [entry('a.html'), entry(file)] }));
  for (const file of [`../${outer.split('/').pop()}/x.html`, join(outer, 'x.html'), 'link.html']) {
    m(file);
    rejects(audit(dir));
  }
  // dir /t/a-b must not accept a symlink resolving into /t/a-bc/
  const base = tempDir('pg-audit-pfx-');
  mkdirSync(join(base, 'a-b'));
  mkdirSync(join(base, 'a-bc'));
  writeFileSync(join(base, 'a-bc', 'x.html'), PRODUCT);
  writeFileSync(join(base, 'a-b', 'a.html'), PRODUCT);
  symlinkSync(join(base, 'a-bc', 'x.html'), join(base, 'a-b', 'sib.html'));
  writeFileSync(join(base, 'a-b', 'audit.json'), JSON.stringify({ pages: [entry('a.html'), entry('sib.html')] }));
  rejects(audit(join(base, 'a-b')), /outside the directory/);
});

test('a symlink that stays inside the dir is fine', () => {
  const dir = good();
  symlinkSync(join(dir, 'a.html'), join(dir, 'b.html'));
  writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [entry('a.html'), entry('b.html')] }));
  assert.equal(audit(dir).status, 0);
});

test('page size: exactly 10 MiB accepted, 10 MiB + 1 rejected, even when a later page is bad', () => {
  const pad = (n: number): string => PRODUCT + ' '.repeat(n - Buffer.byteLength(PRODUCT));
  const ok = setup({ 'a.html': pad(10 * MIB) }, { pages: [entry('a.html')] });
  assert.equal(audit(ok).status, 0);
  const big = setup({ 'a.html': PRODUCT, 'b.html': pad(10 * MIB + 1) }, { pages: [entry('a.html'), entry('b.html')] });
  rejects(audit(big), /larger than/);
});

test('a directory named like a page, and a missing dir, exit 2', () => {
  const dir = setup({}, { pages: [entry('d.html')] });
  mkdirSync(join(dir, 'd.html'));
  rejects(audit(dir), /not a regular file/);
  rejects(audit(join(dir, 'nope')));
});

function baselineFor(dir: string, mutate: (r: any) => void): string {
  const r = JSON.parse(audit(dir, '--format', 'json').stdout);
  mutate(r);
  const path = join(tempDir('pg-audit-b-'), 'base.json');
  writeFileSync(path, JSON.stringify(r));
  return path;
}

test('a baseline regression exits 1 and is listed; an equal baseline exits 0', () => {
  const dir = good();
  assert.equal(audit(dir, '--baseline', baselineFor(dir, () => {})).status, 0);
  // pretend the page used to be much smaller: visible tokens regress
  const r = audit(dir, '--baseline', baselineFor(dir, (b) => { b.pages[0].visibleTokens = 1; }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /regressions\n {2}a\.html {2}tokens\.visible/);
  // a worse truth.match status than baseline
  const dir2 = setup({ 'a.html': PRODUCT }, { pages: [entry('a.html', { expected: { brand: 'Other' } })] });
  const r2 = audit(dir2, '--baseline', baselineFor(dir2, (b) => {
    b.pages[0].checks.find((c: any) => c.id === 'truth.match').status = 'pass';
  }));
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /a\.html {2}truth\.match {2}pass -> warn/);
});

test('bad baselines exit 2', () => {
  const dir = good();
  const cases: Array<[string, (b: any) => void]> = [
    ['version', (b) => { b.version = 2; }],
    ['pages not array', (b) => { b.pages = {}; }],
    ['file not string', (b) => { b.pages[0].file = 1; }],
    ['negative tokens', (b) => { b.pages[0].visibleTokens = -1; }],
    ['fractional tokens', (b) => { b.pages[0].visibleTokens = 1.5; }],
    ['bad status', (b) => { b.pages[0].checks[0].status = 'great'; }],
    ['bad id', (b) => { b.pages[0].checks[0].id = 'made.up'; }],
    ['site not array', (b) => { b.site = null; }],
    ['bad site status', (b) => { b.site[0].status = 'ok'; }],
  ];
  for (const [name, mutate] of cases) rejects(audit(dir, '--baseline', baselineFor(dir, mutate)), /baseline/);
  rejects(audit(dir, '--baseline', join(dir, 'missing.json')), /baseline/);
  writeFileSync(join(dir, 'bad.json'), 'not json {');
  rejects(audit(dir, '--baseline', join(dir, 'bad.json')), /baseline is not valid JSON/);
});

test('error messages are one line and do not echo file contents', () => {
  const secret = 'TOPSECRETCONTENT';
  const dir = setup({ 'a.html': PRODUCT }, `{"pages": [ ${secret} `);
  const r = audit(dir);
  rejects(r);
  assert.ok(!r.stderr.includes(secret));
  const dir2 = setup({ 'a.html': PRODUCT }, { pages: [entry('a.html', { url: `ftp://${secret}` })] });
  const r2 = audit(dir2);
  assert.equal(r2.status, 2);
  assert.match(errorLine(r2), /^error: audit: /);
});
