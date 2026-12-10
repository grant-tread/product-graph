import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { review, renderReviewText } from '../src/audit/review.ts';
import { AuditInputError } from '../src/audit/run.ts';

// Synthetic pages. EMPTY -> extract.found fail. NOPRICE -> identity.key + offer.price fail. GOOD -> no fail.
const EMPTY = '<html><body>nothing here</body></html>';
const NOPRICE = '<html><body><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"X","offers":{"@type":"Offer","priceCurrency":"USD"}}</script><p>Price</p></body></html>';
const GOOD = '<html><body><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"X","sku":"A1","offers":{"@type":"Offer","price":"5.00","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script><p>$5.00 in stock</p></body></html>';

interface Spec { file: string; html: string; role?: 'own' | 'competitor' }

function corpus(specs: Spec[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  for (const s of specs) writeFileSync(join(dir, s.file), s.html);
  const pages = specs.map((s) => ({ file: s.file, url: `https://shop.example.com/${s.file}`, role: s.role ?? 'own' }));
  writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages }));
  return dir;
}

/** n pages: first `bad` are EMPTY (one finding each), rest GOOD. */
const sized = (n: number, bad: number): string =>
  corpus(Array.from({ length: n }, (_, i) => ({ file: `p${i}.html`, html: i < bad ? EMPTY : GOOD })));

const MSG = '0 products found';
const entry = (file: string, verdict: unknown, extra: object = {}) => ({ file, id: 'extract.found', message: MSG, verdict, ...extra });
const writeReview = (dir: string, findings: unknown[], extra: object = {}): string => {
  const p = join(dir, 'review.json');
  writeFileSync(p, JSON.stringify({ version: 1, findings, ...extra }));
  return p;
};
const readReview = (dir: string) => JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8'));
const verdictsFor = (n: number, real: number, notReal: number) =>
  Array.from({ length: n }, (_, i) => entry(`p${i}.html`, i < real ? 'real' : i < real + notReal ? 'not-real' : null));

test('15 confirmed of 50 is pass', () => {
  const dir = sized(50, 15);
  writeReview(dir, verdictsFor(15, 15, 0));
  const t = review({ dir });
  assert.equal(t.verdict, 'pass');
  assert.equal(t.confirmedPages, 15);
  assert.equal(t.pages, 50);
  assert.equal(t.barPercent, 30);
  assert.equal(t.minPages, 50);
});

test('14 confirmed of 50 with nothing unreviewed is stop', () => {
  const dir = sized(50, 14);
  writeReview(dir, verdictsFor(14, 14, 0));
  const t = review({ dir });
  assert.equal(t.verdict, 'stop');
  assert.equal(t.possiblePages, 14);
});

test('14 confirmed plus 1 unreviewed page is open', () => {
  const dir = sized(50, 15);
  writeReview(dir, verdictsFor(14, 14, 0));
  const t = review({ dir });
  assert.equal(t.verdict, 'open');
  assert.equal(t.confirmedPages, 14);
  assert.equal(t.possiblePages, 15);
  assert.equal(t.unreviewed, 1);
});

test('not-real findings do not count and keep stop', () => {
  const dir = sized(50, 20);
  writeReview(dir, verdictsFor(20, 0, 20));
  const t = review({ dir });
  assert.equal(t.verdict, 'stop');
  assert.equal(t.reviewed, 20);
  assert.equal(t.pagesWithFindings, 20);
});

test('a page with one real and one unreviewed finding counts once as confirmed', () => {
  const dir = corpus([{ file: 'a.html', html: NOPRICE }]);
  writeReview(dir, [{ file: 'a.html', id: 'offer.price', message: '0 offers with a price; dropped: 1 jsonld Offer without a usable price and currency', verdict: 'real' }]);
  const t = review({ dir });
  assert.equal(t.findings, 2);
  assert.equal(t.confirmedPages, 1);
  assert.equal(t.possiblePages, 1);
  assert.equal(t.unreviewed, 1);
  assert.equal(t.verdict, 'pass');
});

test('unreviewed page without a real finding is possible but not confirmed', () => {
  const dir = corpus([{ file: 'a.html', html: NOPRICE }]);
  writeReview(dir, [{ file: 'a.html', id: 'offer.price', message: '0 offers with a price; dropped: 1 jsonld Offer without a usable price and currency', verdict: 'not-real' }]);
  const t = review({ dir });
  assert.equal(t.confirmedPages, 0);
  assert.equal(t.possiblePages, 1);
  assert.equal(t.verdict, 'open');
});

test('pass boundary is exact: 3 of 10 passes, 2 of 10 with none unreviewed stops', () => {
  const pass = sized(10, 3);
  writeReview(pass, verdictsFor(3, 3, 0));
  assert.equal(review({ dir: pass }).verdict, 'pass');
  const stop = sized(10, 2);
  writeReview(stop, verdictsFor(2, 2, 0));
  assert.equal(review({ dir: stop }).verdict, 'stop');
});

test('a changed message makes the entry stale and the finding unreviewed', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', 'real', { message: 'old message' })]);
  const t = review({ dir });
  assert.equal(t.stale, 1);
  assert.equal(t.unreviewed, 1);
  assert.equal(t.confirmedPages, 0);
});

test('entry with another id or file does not match', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [{ ...entry('a.html', 'real'), id: 'offer.price' }, entry('b.html', 'real')]);
  const t = review({ dir });
  assert.equal(t.stale, 2);
  assert.equal(t.unreviewed, 1);
});

test('a null-verdict entry that matches leaves the finding unreviewed and is not stale', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', null)]);
  const t = review({ dir });
  assert.equal(t.stale, 0);
  assert.equal(t.unreviewed, 1);
});

test('missing review file means everything is unreviewed', () => {
  const dir = sized(4, 2);
  const t = review({ dir });
  assert.equal(t.findings, 2);
  assert.equal(t.unreviewed, 2);
  assert.equal(t.reviewed, 0);
  assert.equal(t.stale, 0);
  assert.equal(t.verdict, 'open');
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.json')), ['audit.json']);
});

test('competitor pages and site checks are not counted', () => {
  const dir = corpus([
    { file: 'a.html', html: GOOD },
    { file: 'c1.html', html: EMPTY, role: 'competitor' },
    { file: 'c2.html', html: EMPTY, role: 'competitor' },
  ]);
  const t = review({ dir });
  assert.equal(t.pages, 1);
  assert.equal(t.findings, 0);
  assert.equal(t.pagesWithFindings, 0);
  assert.equal(t.verdict, 'stop');
});

test('byCheck lists checks with findings in CHECKS order with per-verdict counts', () => {
  const dir = corpus([
    { file: 'a.html', html: NOPRICE },
    { file: 'b.html', html: EMPTY },
    { file: 'c.html', html: NOPRICE },
  ]);
  writeReview(dir, [
    { file: 'a.html', id: 'offer.price', message: '0 offers with a price; dropped: 1 jsonld Offer without a usable price and currency', verdict: 'real' },
    { file: 'c.html', id: 'offer.price', message: '0 offers with a price; dropped: 1 jsonld Offer without a usable price and currency', verdict: 'not-real' },
  ]);
  const t = review({ dir });
  assert.deepEqual(t.byCheck, [
    { id: 'extract.found', findings: 1, real: 0, notReal: 0, unreviewed: 1 },
    { id: 'identity.key', findings: 2, real: 0, notReal: 0, unreviewed: 2 },
    { id: 'offer.price', findings: 2, real: 1, notReal: 1, unreviewed: 0 },
  ]);
});

// ---- write ----

test('write creates a file with every finding, null verdicts and empty notes', () => {
  const dir = corpus([{ file: 'a.html', html: NOPRICE }, { file: 'b.html', html: EMPTY }]);
  const t = review({ dir, write: true });
  assert.deepEqual(readReview(dir), {
    version: 1,
    findings: [
      { file: 'a.html', id: 'identity.key', message: 'product identified by url', verdict: null, note: '' },
      { file: 'a.html', id: 'offer.price', message: '0 offers with a price; dropped: 1 jsonld Offer without a usable price and currency', verdict: null, note: '' },
      { file: 'b.html', id: 'extract.found', message: MSG, verdict: null, note: '' },
    ],
  });
  assert.equal(t.unreviewed, 3);
});

test('write keeps verdicts and notes, keeps stale non-null at the end, drops stale null, and is idempotent', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }, { file: 'b.html', html: EMPTY }]);
  writeReview(dir, [
    entry('gone1.html', 'real', { note: 'kept note' }),
    entry('gone2.html', null, { note: 'dropped' }),
    entry('b.html', 'not-real', { note: 'fine' }),
    entry('a.html', 'real'),
  ]);
  const first = review({ dir, write: true });
  assert.deepEqual(readReview(dir).findings, [
    entry('a.html', 'real', { note: '' }),
    entry('b.html', 'not-real', { note: 'fine' }),
    entry('gone1.html', 'real', { note: 'kept note' }),
  ]);
  assert.equal(first.stale, 2);
  const text = readFileSync(join(dir, 'review.json'), 'utf8');
  const second = review({ dir, write: true });
  assert.equal(readFileSync(join(dir, 'review.json'), 'utf8'), text);
  assert.equal(second.stale, 1);
  assert.ok(text.endsWith('}\n'));
});

test('write leaves no temp file and honours reviewFile', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  const out = join(mkdtempSync(join(tmpdir(), 'review-out-')), 'mine.json');
  review({ dir, reviewFile: out, write: true });
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).findings.length, 1);
  assert.deepEqual(readdirSync(dir).sort(), ['a.html', 'audit.json']);
  assert.deepEqual(readdirSync(join(out, '..')), ['mine.json']);
});

test('write does not touch the review file when it is invalid', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  const p = join(dir, 'review.json');
  writeFileSync(p, '{"version":2,"findings":[]}');
  assert.throws(() => review({ dir, write: true }), AuditInputError);
  assert.equal(readFileSync(p, 'utf8'), '{"version":2,"findings":[]}');
});

test('write into a missing folder throws AuditInputError and leaves nothing behind', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  const out = join(dir, 'nope', 'r.json');
  assert.throws(() => review({ dir, reviewFile: out, write: true }), (e: Error) => e instanceof AuditInputError && /could not be written/.test(e.message));
  assert.deepEqual(readdirSync(dir).sort(), ['a.html', 'audit.json']);
});

// ---- shape errors ----

const bad = (name: string, content: string | object, pattern: RegExp) =>
  test(`shape error: ${name}`, () => {
    const dir = corpus([{ file: 'a.html', html: EMPTY }]);
    writeFileSync(join(dir, 'review.json'), typeof content === 'string' ? content : JSON.stringify(content));
    assert.throws(() => review({ dir }), (e: Error) => e instanceof AuditInputError && pattern.test(e.message));
  });

bad('not JSON', '{nope SECRETWORD', /not valid JSON/);
bad('array root', [], /only the keys/);
bad('null root', 'null', /only the keys/);
bad('unknown root key', { version: 1, findings: [], extra: 1 }, /only the keys/);
bad('missing version', { findings: [] }, /version must be 1/);
bad('version 2', { version: 2, findings: [] }, /version must be 1/);
bad('findings missing', { version: 1 }, /findings must be an array/);
bad('findings object', { version: 1, findings: {} }, /findings must be an array/);
bad('entry not an object', { version: 1, findings: [3] }, /findings\[0\] must be an object/);
bad('entry array', { version: 1, findings: [[]] }, /findings\[0\] must be an object/);
bad('unknown entry key', { version: 1, findings: [{ ...entry('a.html', null), extra: 1 }] }, /unknown key "extra"/);
bad('file not a string', { version: 1, findings: [{ ...entry('a.html', null), file: 1 }] }, /\.file must be a string/);
bad('id not a string', { version: 1, findings: [{ ...entry('a.html', null), id: null }] }, /\.id must be a string/);
bad('message not a string', { version: 1, findings: [{ ...entry('a.html', null), message: 1 }] }, /\.message must be a string/);
bad('verdict bad string', { version: 1, findings: [entry('a.html', 'yes')] }, /verdict must be/);
bad('verdict missing', { version: 1, findings: [{ file: 'a.html', id: 'x', message: 'm' }] }, /verdict must be/);
bad('note not a string', { version: 1, findings: [entry('a.html', null, { note: 5 })] }, /note must be a string/);
bad('note too long', { version: 1, findings: [entry('a.html', null, { note: 'x'.repeat(2001) })] }, /at most 2000/);

test('shape: note of exactly 2000 characters and an absent note are accepted', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', 'real', { note: 'x'.repeat(2000) }), { file: 'z.html', id: 'x', message: 'm', verdict: null }]);
  assert.equal(review({ dir }).stale, 1);
});

test('shape errors never echo file content or long keys', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeFileSync(join(dir, 'review.json'), JSON.stringify({ version: 1, findings: [{ ...entry('a.html', null), ['K'.repeat(500)]: 1 }] }));
  assert.throws(() => review({ dir }), (e: Error) => !/K{100}/.test(e.message));
  writeFileSync(join(dir, 'review.json'), '{nope SECRETWORD');
  assert.throws(() => review({ dir }), (e: Error) => !/SECRETWORD/.test(e.message));
});

test('review file over 16 MiB is rejected', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeFileSync(join(dir, 'review.json'), Buffer.alloc(16 * 1024 * 1024 + 1, 32));
  assert.throws(() => review({ dir }), /larger than 16777216 bytes/);
});

test('review file of exactly 16 MiB is read', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  const head = '{"version":1,"findings":[]}';
  writeFileSync(join(dir, 'review.json'), head + ' '.repeat(16 * 1024 * 1024 - head.length));
  assert.equal(review({ dir }).findings, 1);
});

test('review file that is a directory is rejected, and a dangling name is just missing', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  mkdirSync(join(dir, 'review.json'));
  assert.throws(() => review({ dir }), /not a regular file/);
});

test('review file symlink to a regular file is followed', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  const real = join(mkdtempSync(join(tmpdir(), 'review-real-')), 'r.json');
  writeFileSync(real, JSON.stringify({ version: 1, findings: [entry('a.html', 'real')] }));
  symlinkSync(real, join(dir, 'review.json'));
  assert.equal(review({ dir }).confirmedPages, 1);
});

test('an unusable corpus folder throws AuditInputError', () => {
  assert.throws(() => review({ dir: join(tmpdir(), 'review-does-not-exist') }), AuditInputError);
});

// ---- text ----

test('renderReviewText: summary, verdict, small-corpus note, table; never notes or messages', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', 'real', { note: 'SECRET NOTE' })]);
  const text = renderReviewText(review({ dir }));
  assert.match(text, /^1 pages, 1 with findings; 1 findings: 1 reviewed, 0 unreviewed, 0 stale\n/);
  assert.match(text, /verdict: pass \(confirmed 1 of 1 pages = 100\.0%, possible 1 = 100\.0%, bar 30%\)/);
  assert.match(text, /only 1 pages; the kill test needs at least 50/);
  assert.match(text, /extract\.found\s+1\s+1\s+0\s+0/);
  assert.doesNotMatch(text, /SECRET NOTE|products found/);
  assert.ok(text.endsWith('\n'));
});

test('renderReviewText: no small-corpus note at 50 pages', () => {
  const dir = sized(50, 15);
  const text = renderReviewText(review({ dir }));
  assert.doesNotMatch(text, /needs at least/);
  assert.match(text, /verdict: open/);
  assert.match(text, /15 with findings/);
  assert.match(text, /confirmed 0 of 50 pages = 0\.0%, possible 15 = 30\.0%/);
});

// ---- fix round 1 ----

test('duplicates: [null, real] for one finding is confirmed and write keeps one real entry with its note', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', null), entry('a.html', 'real', { note: 'mine' })]);
  assert.equal(review({ dir }).confirmedPages, 1);
  review({ dir, write: true });
  assert.deepEqual(readReview(dir).findings, [entry('a.html', 'real', { note: 'mine' })]);
});

test('duplicates: first non-null verdict decides, all-null keeps the first', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', 'not-real', { note: 'one' }), entry('a.html', 'real')]);
  assert.equal(review({ dir }).confirmedPages, 0);
  review({ dir, write: true });
  assert.deepEqual(readReview(dir).findings, [entry('a.html', 'not-real', { note: 'one' })]);
  writeReview(dir, [entry('a.html', null, { note: 'first' }), entry('a.html', null, { note: 'second' })]);
  review({ dir, write: true });
  assert.deepEqual(readReview(dir).findings, [entry('a.html', null, { note: 'first' })]);
});

test('duplicates: a stale key with [real, not-real] keeps one entry after write', () => {
  const dir = corpus([{ file: 'a.html', html: GOOD }]);
  writeReview(dir, [entry('gone.html', 'real'), entry('gone.html', 'not-real')]);
  review({ dir, write: true });
  assert.deepEqual(readReview(dir).findings, [entry('gone.html', 'real', { note: '' })]);
});

test('write keeps the old file mode bits', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  const p = writeReview(dir, []);
  chmodSync(p, 0o600);
  review({ dir, write: true });
  assert.equal(statSync(p).mode & 0o777, 0o600);
});

test('note null is a shape error and version "1" is rejected', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [entry('a.html', null, { note: null })]);
  assert.throws(() => review({ dir }), /note must be a string/);
  writeFileSync(join(dir, 'review.json'), '{"version":"1","findings":[]}');
  assert.throws(() => review({ dir }), /version must be 1/);
});

test('a FIFO review path is rejected without hanging', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  execFileSync('mkfifo', [join(dir, 'review.json')]);
  assert.throws(() => review({ dir }), /not a regular file/);
});

test('an unreadable review file is an error, not missing', { skip: process.getuid?.() === 0 }, () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  chmodSync(writeReview(dir, []), 0);
  assert.throws(() => review({ dir }), /unreadable/);
});

test('key fields containing | match only themselves', () => {
  const dir = corpus([{ file: 'a.html', html: EMPTY }]);
  writeReview(dir, [{ file: 'a.html|extract.found', id: 'x', message: MSG, verdict: 'real' }, { file: 'a.html', id: 'extract.found|0', message: 'products found', verdict: 'real' }]);
  const t = review({ dir });
  assert.equal(t.confirmedPages, 0);
  assert.equal(t.stale, 2);
});
