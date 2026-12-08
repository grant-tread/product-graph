import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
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

test('collect maps unusable input to exit 2 without a stack', () => {
  const dir = tempDir('pg-cr-');
  const r = cli('collect', dir, '--list', join(dir, 'missing.txt'));
  assert.equal(r.status, 2);
  assert.match(errorLine(r.stderr), /^error: collect: /);
  assert.equal(r.stdout, '');
});

test('review maps a bad review file to exit 2', () => {
  const dir = tempDir('pg-cr-');
  copyFileSync(join(ROOT, 'fixtures/jsonld-aggregate.html'), join(dir, 'a.html'));
  writeFileSync(join(dir, 'audit.json'), JSON.stringify({ pages: [{ file: 'a.html', url: 'https://s.example.com/p', role: 'own' }] }));
  writeFileSync(join(dir, 'mine.json'), '{not json');
  assert.equal(cli('review', dir).status, 0, 'the default review.json is absent, so --review is what is read below');
  const r = cli('review', dir, '--review', join(dir, 'mine.json'));
  assert.equal(r.status, 2);
  assert.match(errorLine(r.stderr), /^error: review: /);
});

test('usage errors exit 2', () => {
  const dir = tempDir('pg-cr-');
  for (const args of [
    ['collect', dir],
    ['collect', '--list', 'x'],
    ['collect', dir, '--list', 'x', '--format', 'json'],
    ['review'],
    ['review', dir, '--format', 'xml'],
    ['review', dir, '--list', 'x'],
    ['review', dir, '--db', 'x'],
    ['collect', dir, '--list', 'x', '--write'],
  ]) {
    const r = cli(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(errorLine(r.stderr), /^error: /, args.join(' '));
  }
});

test('new flags are refused on other commands', () => {
  const dir = tempDir('pg-cr-');
  for (const [args, flag] of [
    [['audit', dir, '--list', 'x'], '--list'],
    [['bench', '--write'], '--write'],
    [['audit', dir, '--review', 'x'], '--review'],
  ] as const) {
    const r = cli(...args);
    assert.equal(r.status, 2);
    assert.ok(errorLine(r.stderr).includes(flag), errorLine(r.stderr));
  }
});
