import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { estTokens, visibleText } from '../src/bench/tokens.ts';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp-dir.ts';
import { CHECKS } from '../src/bench/types.ts';
import { AuditInputError, runAudit } from '../src/audit/run.ts';
import { renderJson, renderText } from '../src/audit/report.ts';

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
/** In-process twin of audit(): same shape, same error mapping as src/cli.ts (AuditInputError -> status 2). Usage errors stay on the CLI. */
function auditIn(dir: string, ...args: string[]): { status: number; stdout: string; stderr: string } {
  const opt = (flag: string): string | undefined => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
  const ms = opt('--min-score');
  try {
    const { report, exitCode } = runAudit({ dir, manifest: opt('--manifest'), baseline: opt('--baseline'), minScore: ms === undefined ? undefined : Number(ms) });
    return { status: exitCode, stdout: opt('--format') === 'json' ? renderJson(report) : renderText(report), stderr: '' };
  } catch (e) {
    if (!(e instanceof AuditInputError)) throw e;
    return { status: 2, stdout: '', stderr: `error: audit: ${e.message}\n` };
  }
}
const good = (): string => setup({ 'a.html': PRODUCT }, { pages: [entry('a.html')] });
// stderr may also carry Node's SQLite ExperimentalWarning lines; the error is one line starting "error:".
const errorLine = (r: ReturnType<typeof auditIn>): string => r.stderr.split('\n').find((l) => l.startsWith('error:')) ?? '';
const rejects = (r: ReturnType<typeof auditIn>, pattern?: RegExp): void => {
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
  assert.equal(auditIn(dir).status, 0);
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
    ['missing page file', p([entry('gone.html')])],
  ];
  for (const [name, manifest] of cases) {
    const dir = setup({ 'a.html': PRODUCT, 'a.txt': 'x' }, manifest);
    const r = auditIn(dir);
    assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    assert.equal(r.stdout, '', name);
    assert.match(errorLine(r), /^error: audit: /, name);
  }
});

test('manifest of 1 MiB + 1 byte is rejected before parsing; 10,001 entries rejected', () => {
  rejects(auditIn(setup({}, `{"pages":[],"pad":"${'x'.repeat(MIB)}"}`)), /manifest is larger/);
  const many = Array.from({ length: 10_001 }, (_, i) => entry(`p${i}.html`));
  rejects(auditIn(setup({}, { pages: many })), /1-10000/);
});

test('--manifest overrides the default location', () => {
  const dir = setup({ 'a.html': PRODUCT }, null);
  const m = join(tempDir('pg-audit-m-'), 'm.json');
  writeFileSync(m, JSON.stringify({ pages: [entry('a.html')] }));
  assert.equal(auditIn(dir, '--manifest', m).status, 0);
  rejects(auditIn(dir));
});

test('escape attempts are rejected: .., absolute, symlink out, sibling-prefix dir', () => {
  const outer = tempDir('pg-audit-out-');
  writeFileSync(join(outer, 'x.html'), PRODUCT);
  const dir = setup({ 'a.html': PRODUCT }, null);
  symlinkSync(join(outer, 'x.html'), join(dir, 'link.html'));
  const m = (file: string) => writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [entry('a.html'), entry(file)] }));
  for (const file of [`../${outer.split('/').pop()}/x.html`, join(outer, 'x.html'), 'link.html']) {
    m(file);
    rejects(auditIn(dir));
  }
  // dir /t/a-b must not accept a symlink resolving into /t/a-bc/
  const base = tempDir('pg-audit-pfx-');
  mkdirSync(join(base, 'a-b'));
  mkdirSync(join(base, 'a-bc'));
  writeFileSync(join(base, 'a-bc', 'x.html'), PRODUCT);
  writeFileSync(join(base, 'a-b', 'a.html'), PRODUCT);
  symlinkSync(join(base, 'a-bc', 'x.html'), join(base, 'a-b', 'sib.html'));
  writeFileSync(join(base, 'a-b', 'audit.json'), JSON.stringify({ pages: [entry('a.html'), entry('sib.html')] }));
  rejects(auditIn(join(base, 'a-b')), /outside the directory/);
});

test('a symlink that stays inside the dir is fine', () => {
  const dir = good();
  symlinkSync(join(dir, 'a.html'), join(dir, 'b.html'));
  writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [entry('b.html')] }));
  assert.equal(auditIn(dir).status, 0);
  writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [entry('a.html'), entry('b.html')] }));
  rejects(auditIn(dir), /twice/); // same real file under two names
});

test('page size: exactly 10 MiB accepted, 10 MiB + 1 rejected, even when a later page is bad', () => {
  const pad = (n: number): string => PRODUCT + ' '.repeat(n - Buffer.byteLength(PRODUCT));
  const ok = setup({ 'a.html': pad(10 * MIB) }, { pages: [entry('a.html')] });
  assert.equal(auditIn(ok).status, 0);
  const big = setup({ 'a.html': PRODUCT, 'b.html': pad(10 * MIB + 1) }, { pages: [entry('a.html'), entry('b.html')] });
  rejects(auditIn(big), /larger than/);
  assert.equal(errorLine(auditIn(big)), `error: audit: page is larger than ${10 * MIB} bytes: "b.html"`);
});

test('a directory named like a page, and a missing dir, exit 2', () => {
  const dir = setup({}, { pages: [entry('d.html')] });
  mkdirSync(join(dir, 'd.html'));
  rejects(auditIn(dir), /not a regular file/);
  assert.equal(errorLine(auditIn(dir)), 'error: audit: page is not a regular file: "d.html"');
  rejects(auditIn(join(dir, 'nope')));
});

function baselineFor(dir: string, mutate: (r: any) => void): string {
  const r = JSON.parse(auditIn(dir, '--format', 'json').stdout);
  mutate(r);
  const path = join(tempDir('pg-audit-b-'), 'base.json');
  writeFileSync(path, JSON.stringify(r));
  return path;
}

test('a baseline regression exits 1 and is listed; an equal baseline exits 0', () => {
  const dir = good();
  assert.equal(auditIn(dir, '--baseline', baselineFor(dir, () => {})).status, 0);
  // pretend the page used to be much smaller: visible tokens regress
  const r = auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.pages[0].visibleTokens = 1; }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /regressions\n {2}a\.html {2}tokens\.visible/);
  // a worse truth.match status than baseline
  const dir2 = setup({ 'a.html': PRODUCT }, { pages: [entry('a.html', { expected: { brand: 'Other' } })] });
  const r2 = auditIn(dir2, '--baseline', baselineFor(dir2, (b) => {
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
  for (const [name, mutate] of cases) rejects(auditIn(dir, '--baseline', baselineFor(dir, mutate)), /baseline/);
  rejects(auditIn(dir, '--baseline', join(dir, 'missing.json')), /baseline/);
  writeFileSync(join(dir, 'bad.json'), 'not json {');
  rejects(auditIn(dir, '--baseline', join(dir, 'bad.json')), /baseline is not valid JSON/);
});

test('error messages do not echo file contents', () => {
  const r = auditIn(setup({ 'a.html': PRODUCT }, '{"pages": Q7}'));
  rejects(r, /not valid JSON/);
  assert.ok(!r.stderr.includes('Q7'));
  const dir = good();
  writeFileSync(join(dir, 'bad.json'), '{"version": Q7}');
  const r3 = auditIn(dir, '--baseline', join(dir, 'bad.json'));
  rejects(r3, /not valid JSON/);
  assert.ok(!r3.stderr.includes('Q7'));
});

test('file names with control, bidi or line-separator characters are rejected (real files)', () => {
  for (const name of ['a\n  PASS  x.html', 'a\u007f.html', 'a‮.html', 'a .html', 'a\u0085.html', 'a​.html']) {
    const dir = setup({ [name]: PRODUCT }, { pages: [entry(name)] });
    rejects(auditIn(dir), /control characters/);
  }
});

test('absolute path, empty pages, null capturedAt, exact limits', () => {
  rejects(auditIn(setup({ 'a.html': PRODUCT }, { pages: [entry('/a.html')] })), /must be relative/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, { pages: [] })), /1-10000/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, { pages: [entry('a.html', { capturedAt: null })] })), /capturedAt/);
  const base = JSON.stringify({ pages: [entry('a.html')] });
  const padded = base.slice(0, -1) + ' '.repeat(MIB - base.length) + '}';
  assert.equal(padded.length, MIB);
  assert.equal(auditIn(setup({ 'a.html': PRODUCT }, padded)).status, 0);
  const many = Array.from({ length: 10_000 }, (_, i) => entry(`p${i}.html`));
  rejects(auditIn(setup({}, { pages: many })), /page file not found/);
  assert.equal(auditIn(good(), '--min-score', '100').status, 0);
});

test('missing dir with an explicit manifest exits 2 with the directory message', () => {
  const m = join(tempDir('pg-audit-m-'), 'm.json');
  writeFileSync(m, JSON.stringify({ pages: [entry('a.html')] }));
  rejects(auditIn('/nonexistent-pg-dir', '--manifest', m), /directory not found/);
});

test('visibleTokens counts visible text, not the raw body', () => {
  const body = PRODUCT + `<script>${'x'.repeat(40_000)}</script>`;
  const r = JSON.parse(auditIn(setup({ 'a.html': body }, { pages: [entry('a.html')] }), '--format', 'json').stdout);
  assert.equal(r.pages[0].visibleTokens, estTokens(visibleText(body)));
  assert.ok(r.pages[0].visibleTokens < 1000);
});

const PRODUCT_B = PRODUCT.replace('"Lumina"', '"Other"').replace('ATL-100', 'ZZZ-9').replace('Aurora Lamp', 'Other Lamp');

test('site checks are wired: gtin conflict fails and exits 1; price position is info', () => {
  const dir = setup({ 'a.html': PRODUCT, 'b.html': PRODUCT_B }, { pages: [entry('a.html'), entry('b.html')] });
  const r = auditIn(dir);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL {2}site\.identity/);
  const dir2 = setup({ 'a.html': PRODUCT, 'c.html': PRODUCT }, { pages: [entry('a.html'), entry('c.html', { role: 'competitor' })] });
  const r2 = auditIn(dir2);
  assert.equal(r2.status, 0, r2.stdout);
  assert.match(r2.stdout, /INFO {2}site\.pricePosition/);
});

test('output with several pages and site checks is byte-identical across runs', () => {
  const dir = setup({ 'a.html': PRODUCT, 'b.html': PRODUCT_B, 'c.html': PRODUCT }, { pages: [entry('a.html'), entry('b.html'), entry('c.html', { role: 'competitor' })] });
  for (const f of ['text', 'json']) assert.equal(auditIn(dir, '--format', f).stdout, auditIn(dir, '--format', f).stdout);
});

test('more bad baselines exit 2', () => {
  const dir = good();
  const cases: Array<(b: any) => void> = [
    (b) => { delete b.pages[0].checks; },
    (b) => { b.pages = [null]; },
    (b) => { b.pages[0].checks = [null]; },
    (b) => { b.pages[0].checks = Array(15).fill({ id: 'extract.found', status: 'pass' }); },
    (b) => { b.site = Array(15).fill({ id: 'site.identity', status: 'pass' }); },
    (b) => { b.pages = Array(10_001).fill(b.pages[0]); },
  ];
  for (const mutate of cases) rejects(auditIn(dir, '--baseline', baselineFor(dir, mutate)), /baseline/);
  assert.equal(auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.pages = Array(10_000).fill(b.pages[0]); })).status, 0);
});

const HANG = { encoding: 'utf8', timeout: 10_000 } as const;
const auditT = (...args: string[]) => {
  const r = spawnSync('node', [CLI, 'audit', ...args], HANG);
  assert.equal(r.error, undefined, 'timed out');
  return r;
};

test('special files never hang: /dev/zero manifest and baseline, FIFO manifest and page', (t) => {
  const dir = setup({ 'a.html': PRODUCT }, null);
  symlinkSync('/dev/zero', join(dir, 'audit.json'));
  rejects(auditT(dir));
  const dir2 = setup({ 'a.html': PRODUCT }, { pages: [entry('a.html')] });
  rejects(auditT(dir2, '--baseline', '/dev/zero'), /baseline/);
  rejects(auditT(dir2, '--manifest', '/dev/zero'), /manifest/);
  const dir3 = setup({}, null);
  if (spawnSync('mkfifo', [join(dir3, 'audit.json')]).status !== 0) return t.skip('mkfifo unavailable');
  rejects(auditT(dir3));
  const dir4 = setup({}, { pages: [entry('p.html')] });
  spawnSync('mkfifo', [join(dir4, 'p.html')]);
  rejects(auditT(dir4), /not a regular file/);
});

test('a default manifest that is a symlink out of the dir is rejected; an explicit one is allowed', () => {
  const outer = tempDir('pg-audit-out-');
  writeFileSync(join(outer, 'm.json'), JSON.stringify({ pages: [entry('a.html')] }));
  const dir = setup({ 'a.html': PRODUCT }, null);
  symlinkSync(join(outer, 'm.json'), join(dir, 'audit.json'));
  rejects(auditIn(dir), /outside the directory/);
  assert.equal(auditIn(dir, '--manifest', join(outer, 'm.json')).status, 0);
});

test('duplicates by path and a symlinked dir', () => {
  rejects(auditIn(setup({ 'a.html': PRODUCT }, { pages: [entry('a.html'), entry('./a.html')] })), /twice/);
  const link = join(tempDir('pg-audit-l-'), 'link');
  symlinkSync(good(), link);
  assert.equal(auditIn(link).status, 0);
});

test('flags belong to their command', () => {
  for (const args of [['get', 'x', '--min-score', '5'], ['search', 'x', '--format', 'json'], ['search', 'x', '--manifest', 'm'],
    ['search', 'x', '--baseline', 'b'], ['search', 'x', '--format', 'json', '--min-score', '5']]) {
    const r = spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /only for/);
  }
});

// ---- T46b: pin the reason, key by key, guard by guard ----

const withManifest = (manifest: unknown) => auditIn(setup({ 'a.html': PRODUCT }, manifest));
const onlyEntry = (extra: object) => ({ pages: [entry('a.html', extra)] });

test('manifest validation gives the specific message', () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['manifest not an object', [], /manifest must be an object with only the key "pages"/],
    ['pages not an array', { pages: {} }, /manifest\.pages must be an array of 1-10000 entries/],
    ['entry not an object', { pages: [5] }, /manifest\.pages\[0\] must be an object/],
    ['entry is an array', { pages: [[]] }, /manifest\.pages\[0\] must be an object/],
    ['unknown entry key', onlyEntry({ color: 'red' }), /manifest\.pages\[0\] has unknown key "color"/],
    ['file empty', { pages: [entry('')] }, /manifest\.pages\[0\]\.file must be a non-empty string/],
    ['file not a string', { pages: [entry(1 as unknown as string)] }, /manifest\.pages\[0\]\.file must be a non-empty string/],
    ['file not html', { pages: [entry('a.txt')] }, /\.file must end in \.html/],
    ['role invalid', onlyEntry({ role: 'boss' }), /\.role must be "own" or "competitor"/],
    ['role missing', { pages: [{ file: 'a.html', url: 'https://shop.example.com/p/x' }] }, /\.role must be "own" or "competitor"/],
    ['bad url', onlyEntry({ url: 'ftp://x/y' }), /^error: audit: manifest\.pages\[0\]: .*url/i],
    ['capturedAt invalid', onlyEntry({ capturedAt: 'yesterday' }), /^error: audit: manifest\.pages\[0\]: .*capturedAt/],
    ['no own page', { pages: [entry('a.html', { role: 'competitor' })] }, /manifest needs at least one page with role "own"/],
    ['expected not an object', onlyEntry({ expected: 5 }), /manifest\.pages\[0\]\.expected must be an object/],
    ['expected is an array', onlyEntry({ expected: [] }), /manifest\.pages\[0\]\.expected must be an object/],
    ['expected is null', onlyEntry({ expected: null }), /manifest\.pages\[0\]\.expected must be an object/],
    ['expected unknown key', onlyEntry({ expected: { colour: 'red' } }), /\.expected has unknown key "colour"/],
    ['price bad', onlyEntry({ expected: { price: '1,5' } }), /\.expected\.price must be a decimal price/],
    ['price number', onlyEntry({ expected: { price: 5 } }), /\.expected\.price must be a decimal price/],
    ['variants 0', onlyEntry({ expected: { variants: 0 } }), /\.expected\.variants must be a positive integer/],
    ['variants 1.5', onlyEntry({ expected: { variants: 1.5 } }), /\.expected\.variants must be a positive integer/],
    ['variants string', onlyEntry({ expected: { variants: '2' } }), /\.expected\.variants must be a positive integer/],
  ];
  for (const [name, manifest, pattern] of cases) {
    const r = withManifest(manifest);
    rejects(r, pattern);
    assert.equal(r.status, 2, name);
  }
});

// Hardcoded on purpose: an independent copy catches a key dropped from src, which importing it would not.
const EXPECTED_STRING_KEYS = ['name', 'brand', 'gtin', 'mpn', 'sku', 'priceCurrency', 'availability'];

test('every expected string key: a value is accepted, empty and wrong types give 2, with that key', () => {
  for (const k of EXPECTED_STRING_KEYS) {
    assert.notEqual(withManifest(onlyEntry({ expected: { [k]: 'x' } })).status, 2, `${k} accepted`);
    for (const bad of ['', 5, null, true]) {
      rejects(withManifest(onlyEntry({ expected: { [k]: bad } })), new RegExp(`\\.expected\\.${k} must be a non-empty string`));
    }
  }
  for (const [k, v] of [['price', '49.99'], ['variants', 1]] as const) {
    assert.notEqual(withManifest(onlyEntry({ expected: { [k]: v } })).status, 2, `${k} accepted`);
  }
});

test('every entry key is accepted; an extra key beside each is not', () => {
  const full = entry('a.html', { capturedAt: '2026-01-01T00:00:00.000Z', expected: { name: 'Aurora Lamp' } });
  assert.notEqual(withManifest({ pages: [full] }).status, 2);
  rejects(withManifest({ pages: [{ ...full, extra: 1 }] }), /has unknown key "extra"/);
  rejects(withManifest(onlyEntry({ expected: { price: '1', zzz: 1 } })), /unknown key "zzz"/);
});

test('an unknown key longer than 80 characters is quoted truncated', () => {
  rejects(withManifest(onlyEntry({ ['k'.repeat(200)]: 1 })), /unknown key "k{80}\.\.\."/);
});

test('page-level failures give their messages', () => {
  rejects(auditIn(setup({}, { pages: [entry('gone.html')] })), /page file not found: "gone\.html"/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, { pages: [entry('a.html'), entry('./a.html')] })), /manifest lists the same page twice: "\.\/a\.html"/);
  rejects(auditIn(join(tempDir('pg-audit-n-'), 'nope')), /directory not found/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, null)), /manifest not found or unreadable/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, '[]')), /manifest must be an object/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, '{nope')), /manifest is not valid JSON/);
  rejects(auditIn(setup({ 'a.html': PRODUCT }, { pages: [entry('a.html')] }), '--manifest', '/nonexistent-pg-manifest.json'), /manifest not found or unreadable/);
});

// Hardcoded on purpose: an independent copy catches a status dropped from src, which importing it would not.
const STATUS_LIST = ['pass', 'warn', 'fail', 'skip', 'info'];

test('baseline: each status is accepted; an unknown one gives 2 with the check message', () => {
  const dir = good();
  for (const s of STATUS_LIST) {
    const r = auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.pages[0].checks[0].status = s; }));
    assert.notEqual(r.status, 2, `${s}: ${r.stderr}`);
    const rs = auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.site[0].status = s; }));
    assert.notEqual(rs.status, 2, `site ${s}: ${rs.stderr}`);
  }
  rejects(auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.pages[0].checks[0].status = 'great'; })), /baseline page checks has an invalid check/);
  rejects(auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.site[0].status = 'great'; })), /baseline site has an invalid check/);
});

test('baseline problems give their specific messages', () => {
  const dir = good();
  const cases: Array<[(b: any) => void, RegExp]> = [
    [(b) => { b.version = 2; }, /baseline must have version 1 and a pages array/],
    [(b) => { b.pages = {}; }, /baseline must have version 1 and a pages array/],
    [(b) => { b.pages = [null]; }, /baseline page needs a string file/],
    [(b) => { b.pages[0].file = 1; }, /baseline page needs a string file/],
    [(b) => { b.pages[0].visibleTokens = '5'; }, /baseline page visibleTokens must be a non-negative integer/],
    [(b) => { b.pages[0].visibleTokens = 1.5; }, /baseline page visibleTokens must be a non-negative integer/],
    [(b) => { b.pages[0].visibleTokens = -1; }, /baseline page visibleTokens must be a non-negative integer/],
    [(b) => { delete b.pages[0].visibleTokens; }, /baseline page visibleTokens must be a non-negative integer/],
    [(b) => { b.pages[0].checks = [null]; }, /baseline page checks has an invalid check/],
    [(b) => { b.pages[0].checks[0].id = 'made.up'; }, /baseline page checks has an invalid check/],
    [(b) => { delete b.pages[0].checks; }, /baseline page checks must be an array of at most \d+ checks/],
    [(b) => { b.pages[0].checks = Array(99).fill({ id: 'extract.found', status: 'pass' }); }, /baseline page checks must be an array of at most \d+ checks/],
    [(b) => { b.site = null; }, /baseline site must be an array of at most \d+ checks/],
    [(b) => { b.site = Array(99).fill({ id: 'site.identity', status: 'pass' }); }, /baseline site must be an array of at most \d+ checks/],
    [(b) => { b.pages = Array(10_001).fill(b.pages[0]); }, /baseline has more than 10000 pages/],
  ];
  for (const [mutate, pattern] of cases) rejects(auditIn(dir, '--baseline', baselineFor(dir, mutate)), pattern);
  assert.notEqual(auditIn(dir, '--baseline', baselineFor(dir, (b) => { b.pages[0].visibleTokens = 0; })).status, 2);
  rejects(auditIn(dir, '--baseline', join(dir, 'missing.json')), /baseline not found or unreadable/);
});

test('baseline site list exactly as long as the checks is accepted, one longer is not', () => {
  const dir = good();
  const n = CHECKS.length;
  const fill = (len: number) => (b: any) => { b.site = Array(len).fill({ id: 'site.identity', status: 'pass' }); };
  assert.notEqual(auditIn(dir, '--baseline', baselineFor(dir, fill(n))).status, 2);
  rejects(auditIn(dir, '--baseline', baselineFor(dir, fill(n + 1))), /at most/);
});

test('a failing competitor page alone never fails the run; own pages stay clean', () => {
  const dir = setup({ 'a.html': PRODUCT, 'c.html': NO_PRODUCT }, { pages: [entry('a.html'), entry('c.html', { role: 'competitor' })] });
  const run = auditIn(dir, '--format', 'json');
  assert.equal(run.status, 0, run.stderr);
  const j = JSON.parse(run.stdout);
  assert.ok(j.pages[1].checks.some((c: any) => c.status === 'fail'), 'competitor has a failing check');
  assert.ok(!j.site.some((c: any) => c.status === 'fail'), 'no site fail');
  // Only own pages are scored (S3/S4): the own page passes every scored check, so weighted == total and the score is 100.
  assert.equal(j.score, 100);
  // A baseline equal to the current report: nothing may regress.
  const same = auditIn(dir, '--format', 'json', '--baseline', baselineFor(dir, () => {}));
  assert.equal(same.status, 0);
  assert.deepEqual(JSON.parse(same.stdout).regressions, []);
  // --min-score 100 passes only if the competitor's fail did not lower the score; without a minimum the score cannot fail the run.
  assert.equal(auditIn(dir, '--min-score', '100').status, 0);
});

test('two own pages: one failing check fails the run even though the other passes', () => {
  const dir = setup({ 'a.html': PRODUCT, 'b.html': NO_PRODUCT }, { pages: [entry('a.html'), entry('b.html', { url: 'https://shop.example.com/p/y' })] });
  const j = JSON.parse(auditIn(dir, '--format', 'json').stdout);
  assert.ok(!j.pages[0].checks.some((c: any) => c.status === 'fail'), 'first own page passes');
  assert.ok(j.pages[1].checks.some((c: any) => c.status === 'fail'), 'second own page fails');
  assert.ok(!j.site.some((c: any) => c.status === 'fail'), 'no site fail');
  assert.deepEqual(j.regressions, []);
  assert.ok(j.score > 1, `score ${j.score} stays above --min-score`);
  assert.equal(auditIn(dir, '--min-score', '1').status, 1); // only the own-page fail can cause this
});

test('in-process helper and CLI agree: status, stdout and error line', () => {
  const ok = good();
  const bad = setup({ 'a.html': PRODUCT }, '{nope');
  const fails = setup({ 'a.html': NO_PRODUCT }, { pages: [entry('a.html')] });
  const cases: string[][] = [[ok], [ok, '--format', 'json'], [fails], [ok, '--min-score', '100'], [bad], [join(tempDir('pg-audit-n-'), 'nope')]];
  for (const args of cases) {
    const cli = audit(...args);
    const inp = auditIn(args[0]!, ...args.slice(1));
    assert.equal(inp.status, cli.status, args.join(' '));
    assert.equal(inp.stdout, cli.stdout, args.join(' '));
    assert.equal(errorLine(inp), errorLine(cli), args.join(' '));
  }
});

test('an AuditInputError reaches the CLI as exit 2 with the audit: prefix', () => {
  rejects(audit(setup({ 'a.html': PRODUCT }, '[]')), /manifest must be an object/);
});

// ---- T59: manifest fetcher and the fetched count ----

test('fetcher plain and firecrawl are accepted', () => {
  for (const fetcher of ['plain', 'firecrawl']) {
    const r = withManifest(onlyEntry({ fetcher }));
    assert.equal(r.status, 0, r.stderr);
  }
  const json = JSON.parse(auditIn(setup({ 'a.html': PRODUCT }, onlyEntry({ fetcher: 'firecrawl' })), '--format', 'json').stdout);
  assert.equal(json.pages[0].fetcher, 'firecrawl');
});

test('fetcher with any other value is rejected with the exact message', () => {
  for (const fetcher of ['Plain', '', 1, null, 'firecrawl ', []]) {
    const r = withManifest(onlyEntry({ fetcher }));
    assert.equal(r.status, 2);
    assert.equal(errorLine(r), 'error: audit: manifest.pages[0].fetcher must be "plain" or "firecrawl"');
  }
  const at2 = withManifest({ pages: [entry('a.html'), entry('b.html'), entry('c.html', { fetcher: 'x' })] });
  assert.equal(errorLine(at2), 'error: audit: manifest.pages[2].fetcher must be "plain" or "firecrawl"');
});

test('a mixed corpus counts fetched pages per fetcher, competitors included', () => {
  const dir = setup({ 'p1.html': PRODUCT, 'p2.html': PRODUCT, 'p3.html': PRODUCT, 'n1.html': NO_PRODUCT, 'n2.html': NO_PRODUCT }, {
    pages: [
      entry('p1.html', { fetcher: 'plain' }), entry('p2.html', { fetcher: 'plain', role: 'competitor' }), entry('n1.html', { fetcher: 'plain' }),
      entry('p3.html', { fetcher: 'firecrawl' }), entry('n2.html'),
    ],
  });
  assert.equal(auditIn(dir).stdout.split('\n\n')[1], 'fetched pages with a product: plain 2 of 3, firecrawl 1 of 1');
  const json = JSON.parse(auditIn(dir, '--format', 'json').stdout);
  assert.deepEqual(json.fetched, [{ fetcher: 'plain', pages: 3, withProduct: 2 }, { fetcher: 'firecrawl', pages: 1, withProduct: 1 }]);
  assert.deepEqual(json.pages.map((p: any) => p.fetcher), ['plain', 'plain', 'plain', 'firecrawl', undefined]);
  assert.equal('fetcher' in json.pages[4], false);
});

test('a manifest without fetcher has no fetched key and no fetcher key', () => {
  const dir = good();
  const json = JSON.parse(auditIn(dir, '--format', 'json').stdout);
  assert.equal('fetched' in json, false);
  assert.deepEqual(Object.keys(json.pages[0]), ['file', 'url', 'role', 'visibleTokens', 'checks']);
  assert.doesNotMatch(auditIn(dir).stdout, /fetched/);
});

test('a baseline that carries fetched is still accepted', () => {
  const dir = setup({ 'a.html': PRODUCT }, { pages: [entry('a.html', { fetcher: 'plain' })] });
  const base = baselineFor(dir, () => {});
  assert.ok(JSON.parse(readFileSync(base, 'utf8')).fetched);
  assert.equal(auditIn(dir, '--baseline', base).status, 0);
});

test('an entry without fetcher gives a page object with no fetcher key in process', () => {
  const { report } = runAudit({ dir: good() });
  assert.equal(Object.hasOwn(report.pages[0]!, 'fetcher'), false);
});
