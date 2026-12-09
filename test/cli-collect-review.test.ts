import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { run } from '../src/cli.ts';
import { tempDir } from './temp-dir.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
// Never set FIRECRAWL_*: no test may fetch.
const cli = (...args: string[]) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 30000 });
const errorLine = (stderr: string): string => stderr.split('\n').find((l) => l.startsWith('error:')) ?? '';

const FIXTURES = ['jsonld-aggregate.html', 'microdata-lamp.html', 'no-product.html'];

test('collect, audit and review work end to end on local files', () => {
  const dir = tempDir('pg-cr-');
  for (const f of FIXTURES) copyFileSync(join(ROOT, 'fixtures', f), join(dir, f));
  const list = join(dir, 'list.txt');
  writeFileSync(list, FIXTURES.map((f, i) => `https://shop${i}.example.com/p\t${f}`).join('\n') + '\nnot a url\n');

  const c = cli('collect', dir, '--list', list);
  assert.equal(c.status, 1, c.stderr);
  const result = JSON.parse(c.stdout);
  assert.equal(result.added, 3);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].line, 4);

  const a = cli('audit', dir, '--format', 'json');
  assert.ok(a.status === 0 || a.status === 1, a.stderr);

  const w = cli('review', dir, '--write', '--format', 'json');
  assert.equal(w.status, 0, w.stderr);
  const tally = JSON.parse(w.stdout);
  assert.equal(tally.pages, 3);
  assert.ok(tally.findings > 0, 'the no-product page fails extract.found');
  assert.equal(tally.unreviewed, tally.findings);

  const file = join(dir, 'review.json');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  for (const e of doc.findings) e.verdict = 'real';
  writeFileSync(file, JSON.stringify(doc));
  const r = cli('review', dir, '--format', 'json');
  assert.equal(r.status, 0, r.stderr);
  const after = JSON.parse(r.stdout);
  assert.equal(after.unreviewed, 0);
  assert.ok(after.confirmedPages >= 1);
  assert.equal(after.verdict, 'pass');

  const text = cli('review', dir);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^3 pages, /);
});

test('collect exits 0 when nothing is skipped', () => {
  const dir = tempDir('pg-cr-');
  copyFileSync(join(ROOT, 'fixtures/jsonld-aggregate.html'), join(dir, 'a.html'));
  const list = join(dir, 'list.txt');
  writeFileSync(list, 'https://shop.example.com/p\ta.html\n');
  const c = cli('collect', dir, '--list', list);
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(JSON.parse(c.stdout), { added: 1, kept: 0, skipped: [] });
  assert.ok(existsSync(join(dir, 'audit.json')));
});

/** A folder whose audit.json is valid and whose page audits, so only the argument under test can fail. */
function validDir(): string {
  const dir = tempDir('pg-cr-');
  copyFileSync(join(ROOT, 'fixtures/no-product.html'), join(dir, 'a.html'));
  writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [{ file: 'a.html', url: 'https://s.example.com/p', role: 'own' }] }));
  return dir;
}
const usage = (args: string[], message: RegExp): void => assert.throws(() => run(args), message, args.join(' '));

test('the usage text lists collect and review', () => {
  const r = cli('collect', validDir());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^ {2}collect <dir> --list <file> \[--fetch plain\|firecrawl\]$/m);
  assert.match(r.stderr, /^ {2}capture-url <url> \[--out <dir>\] \[--fetch plain\|firecrawl\]$/m);
  assert.match(r.stderr, /^ {2}review <dir> \[--review <file>\] \[--write\] \[--format text\|json\]$/m);
});

test('usage errors name the problem', () => {
  const dir = validDir();
  usage(['collect', dir], /^Error: collect: --list is required$/);
  usage(['collect', dir, 'other', '--list', 'x'], /^Error: collect: expected one directory$/);
  usage(['review'], /^Error: review: expected one directory$/);
  usage(['review', dir, '--format', 'xml'], /^Error: review: --format must be text or json$/);
  usage(['collect', dir, '--list', 'x', '--db', 'x'], /^Error: collect: --db is not accepted$/);
  usage(['review', dir, '--db', 'x'], /^Error: review: --db is not accepted$/);
  usage(['collect', dir, '--list', 'x', '--format', 'json'], /^Error: collect: --format is only for audit, bench and review$/);
  usage(['collect', dir, '--list', 'x', '--write'], /^Error: collect: --write is only for review$/);
  usage(['collect', dir, '--list', 'x', '--review', 'x'], /^Error: collect: --review is only for review$/);
  usage(['review', dir, '--list', 'x'], /^Error: review: --list is only for collect$/);
  usage(['audit', dir, '--list', 'x'], /^Error: audit: --list is only for collect$/);
  usage(['audit', dir, '--review', 'x'], /^Error: audit: --review is only for review$/);
  usage(['bench', '--write'], /^Error: bench: --write is only for review$/);
});

test('review reads the file given with --review and only writes with --write', () => {
  const dir = validDir();
  const other = join(dir, 'mine.json');
  writeFileSync(other, '{"version":1,"findings":[]}');
  const out = run(['review', dir, '--review', other, '--format', 'json']) as { text: string };
  assert.equal(JSON.parse(out.text).stale, 0);
  assert.equal(existsSync(join(dir, 'review.json')), false, 'plain review writes nothing');
  run(['review', dir, '--write']);
  const before = readFileSync(join(dir, 'review.json'), 'utf8');
  writeFileSync(join(dir, 'review.json'), `${before}\n`);
  run(['review', dir]);
  assert.equal(readFileSync(join(dir, 'review.json'), 'utf8'), `${before}\n`, 'plain review leaves the file byte-identical');
  writeFileSync(other, '{not json');
  usage(['review', dir, '--review', other], /^Error: review: review file is not valid JSON$/);
});

test('an AuditInputError prints its own message', async () => {
  const dir = validDir();
  const big = join(dir, 'big.txt');
  writeFileSync(big, 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(run(['collect', dir, '--list', big]) as Promise<unknown>, /^Error: collect: list is larger than 1048576 bytes$/);
  await assert.rejects(run(['collect', dir, '--list', join(dir, 'nope.txt')]) as Promise<unknown>, /^Error: collect: list not found or unreadable$/);
  writeFileSync(join(dir, 'review.json'), '{"version":2,"findings":[]}');
  usage(['review', dir], /^Error: review: review file version must be 1$/);
});

/** One URL-only line each: the 2 s delay between fetches cannot be set from the CLI. */
test('--fetch: a bad value, a wrong command and the repeated form', () => {
  const dir = tempDir('pg-cr-');
  const list = join(dir, 'list.txt');
  writeFileSync(list, 'http://127.0.0.1:1/\n');
  assert.equal(errorLine(cli('collect', dir, '--list', list, '--fetch', 'bogus').stderr), 'error: collect: --fetch must be plain or firecrawl');
  assert.equal(errorLine(cli('capture-url', 'http://127.0.0.1:1/', '--fetch', 'Plain').stderr), 'error: capture-url: --fetch must be plain or firecrawl');
  assert.equal(errorLine(cli('audit', dir, '--fetch', 'plain').stderr), 'error: audit: --fetch is only for collect and capture-url');
  assert.equal(errorLine(cli('review', dir, '--fetch', 'plain').stderr), 'error: review: --fetch is only for collect and capture-url');
  assert.equal(errorLine(cli('merge', 'x.graph.json', '--fetch', 'plain').stderr), 'error: merge: --fetch is only for collect and capture-url');
  assert.equal(cli('collect', dir, '--list', list, '--fetch', 'firecrawl', '--fetch=bogus').status, 2); // the last one wins
});

test('collect refuses a loopback URL with --fetch plain, --fetch=plain and by default, and writes nothing', () => {
  for (const flag of [['--fetch', 'plain'], ['--fetch=plain'], []]) {
    const dir = join(tempDir('pg-cr-'), 'corpus');
    const list = join(tempDir('pg-cr-l-'), 'list.txt');
    writeFileSync(list, 'http://127.0.0.1:1/\n');
    const c = cli('collect', dir, '--list', list, ...flag);
    assert.equal(c.status, 1, c.stderr);
    assert.deepEqual(JSON.parse(c.stdout), { added: 0, kept: 0, skipped: [{ line: 1, reason: 'address not allowed' }] });
    assert.equal(existsSync(join(dir, 'audit.json')), false);
  }
});

test('capture-url --fetch plain refuses a loopback URL', () => {
  const c = cli('capture-url', 'http://127.0.0.1:1/', '--fetch', 'plain', '--out', tempDir('pg-cr-'));
  assert.equal(c.status, 1);
  assert.match(errorLine(c.stderr), /address not allowed/);
});

test('collect --fetch firecrawl reads the FIRECRAWL env (a bad one stops the run); plain does not', () => {
  const dir = join(tempDir('pg-cr-'), 'corpus');
  const list = join(tempDir('pg-cr-l-'), 'list.txt');
  writeFileSync(list, 'http://127.0.0.1:1/\n');
  const env = { ...process.env, FIRECRAWL_API_URL: 'ftp://nope' };
  const run1 = (...f: string[]) => spawnSync('node', [CLI, 'collect', dir, '--list', list, ...f], { encoding: 'utf8', timeout: 30000, env });
  const fc = run1('--fetch', 'firecrawl');
  assert.equal(fc.status, 2, fc.stderr);
  assert.match(errorLine(fc.stderr), /^error: collect: .*FIRECRAWL_API_URL/);
  assert.equal(run1('--fetch', 'plain').status, 1);
});

test('capture-url without --fetch still uses Firecrawl; with --fetch plain it does not', () => {
  const env = { ...process.env, FIRECRAWL_API_URL: 'notaurl' }; // child process only
  const go = (...f: string[]) => spawnSync('node', [CLI, 'capture-url', 'http://127.0.0.1:1/', ...f], { encoding: 'utf8', timeout: 30000, env });
  const fc = go();
  assert.equal(fc.status, 1, fc.stderr);
  assert.equal(errorLine(fc.stderr), 'error: FIRECRAWL_API_URL must be an http(s) URL without query or fragment');
  assert.match(errorLine(go('--fetch', 'plain').stderr), /address not allowed/);
});
