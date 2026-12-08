import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tempDir } from './temp-dir.ts';
import { collect } from '../src/audit/collect.ts';
import { AuditInputError, runAudit } from '../src/audit/run.ts';
import { CaptureError } from '../src/capture/firecrawl.ts';
import type { CaptureInput } from '../src/types.ts';

const PRODUCT = `<!doctype html><title>Lamp</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Aurora Lamp","sku":"A1","offers":{"@type":"Offer","price":"49.99","priceCurrency":"USD"}}</script>
<body><h1>Aurora Lamp</h1><p>49.99 USD</p></body>`;
const CAPTURED_AT = '2026-01-02T03:04:05.678Z';
const U1 = 'https://a.example.com/p/1';
const U2 = 'https://b.example.com/p/2';
const name = (url: string): string => `p-${createHash('sha256').update(url).digest('hex').slice(0, 12)}.html`;

function setup(list: string): { dir: string; listPath: string; fetched: string[]; fetchPage: (u: string) => Promise<CaptureInput> } {
  const dir = join(tempDir('pg-collect-'), 'corpus');
  const listPath = join(tempDir('pg-collect-l-'), 'list.txt');
  writeFileSync(listPath, list);
  const fetched: string[] = [];
  const fetchPage = async (url: string): Promise<CaptureInput> => {
    fetched.push(url);
    return { url, capturedAt: CAPTURED_AT, contentType: 'text/html', body: PRODUCT };
  };
  return { dir, listPath, fetched, fetchPage };
}
const run = (s: ReturnType<typeof setup>, fetchPage = s.fetchPage) => collect({ dir: s.dir, list: s.listPath, fetchPage, delayMs: 0 });
const manifest = (dir: string): any => JSON.parse(readFileSync(join(dir, 'audit.json'), 'utf8'));
const reasons = (r: { skipped: { line: number; reason: string }[] }) => r.skipped.map((s) => `${s.line}:${s.reason}`);

test('fetches URL-only lines into hashed files and writes an audit.json runAudit accepts', async () => {
  const s = setup(`# comment\n\n${U1}\n${U2}\r\n`);
  const r = await run(s);
  assert.deepEqual(r, { added: 2, kept: 0, skipped: [] });
  assert.deepEqual(s.fetched, [U1, U2]);
  assert.deepEqual(manifest(s.dir), { pages: [
    { file: name(U1), url: U1, role: 'own', capturedAt: CAPTURED_AT },
    { file: name(U2), url: U2, role: 'own', capturedAt: CAPTURED_AT },
  ] });
  assert.equal(readFileSync(join(s.dir, name(U1)), 'utf8'), PRODUCT);
  const { report, exitCode } = runAudit({ dir: s.dir });
  assert.equal(report.pages.length, 2);
  assert.ok(exitCode === 0 || exitCode === 1); // findings on the synthetic page are fine; the point is it loads
  assert.deepEqual(readdirSync(s.dir).sort(), ['audit.json', name(U1), name(U2)].sort()); // no temp files left
});

test('each skip reason is recorded with its line and the run continues', async () => {
  const s = setup([
    `${U1}\ta.html\textra`, // 1 malformed
    'ftp://x.example.com/a', // 2 invalid url
    'not a url', // 3 invalid url
    `${U1}\t`, // 4 malformed (empty FILE)
    U2, // 5 ok
    U2, // 6 duplicate
    `https://c.example.com/x\tmissing.html`, // 7 not found
    `https://c.example.com/y\t../x.html`, // 8 outside
    `https://c.example.com/z\tnotes.txt`, // 9 bad name
    `https://c.example.com/q\tshop.html`, // 10 shopify
  ].join('\n'));
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'shop.html'), '<img src="https://cdn.shopify.com/x.png">');
  const r = await run(s);
  assert.deepEqual(reasons(r), [
    '1:malformed line', '2:invalid URL', '3:invalid URL', '4:malformed line', '6:duplicate URL',
    '7:file not found', '8:file not found', '9:file name is not a relative .html name', '10:looks like Shopify',
  ]);
  assert.equal(r.added, 1);
});

test('a failed fetch, a Shopify body, an oversized body and a non-html body are skipped, the rest kept', async () => {
  const urls = ['https://c.example.com/1', 'https://c.example.com/2', 'https://c.example.com/3', 'https://c.example.com/4', U1];
  const s = setup(urls.join('\n'));
  const r = await run(s, async (u) => {
    const base = { url: u, capturedAt: CAPTURED_AT, contentType: 'text/html' as const };
    if (u === urls[0]) throw new CaptureError('firecrawl returned HTTP 503');
    if (u === urls[1]) return { ...base, body: '<a href="https://shop.myshopify.com/">x</a>' };
    if (u === urls[2]) return { ...base, body: 'x'.repeat(10 * 1024 * 1024 + 1) };
    if (u === urls[3]) return { ...base, contentType: 'application/json' as const, body: '{}' };
    return { ...base, body: PRODUCT };
  });
  assert.deepEqual(reasons(r), [
    '1:firecrawl returned HTTP 503', '2:looks like Shopify', `3:page is larger than ${10 * 1024 * 1024} bytes`, '4:fetch returned a non-HTML page',
  ]);
  assert.equal(r.added, 1);
  assert.equal(existsSync(join(s.dir, name(urls[1]!))), false, 'skipped pages are not saved');
  assert.deepEqual(manifest(s.dir).pages.map((p: any) => p.url), [U1]);
});

test('skip reasons are clipped to 200 characters', async () => {
  const s = setup(U1);
  const r = await run(s, async () => { throw new CaptureError('e'.repeat(500)); });
  assert.equal(r.skipped[0]!.reason.length, 200);
});

test('an unexpected fetch error still saves finished pages, then rethrows', async () => {
  const s = setup(`${U1}\n${U2}`);
  await assert.rejects(run(s, async (u) => {
    if (u === U2) throw new TypeError('bug');
    return s.fetchPage(u);
  }), TypeError);
  assert.deepEqual(manifest(s.dir).pages.map((p: any) => p.url), [U1]);
});

test('resume: a second run fetches nothing and adds nothing', async () => {
  const s = setup(`${U1}\n${U2}`);
  await run(s);
  s.fetched.length = 0;
  const r = await run(s);
  assert.deepEqual(s.fetched, []);
  assert.deepEqual(r, { added: 0, kept: 2, skipped: [{ line: 1, reason: 'duplicate URL' }, { line: 2, reason: 'duplicate URL' }] });
  assert.equal(manifest(s.dir).pages.length, 2);
});

test('a saved page file without a manifest entry is reused, not fetched, and never overwritten', async () => {
  const s = setup(U1);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, name(U1)), 'OLD');
  const r = await run(s);
  assert.deepEqual(s.fetched, []);
  assert.equal(r.added, 1);
  assert.equal(readFileSync(join(s.dir, name(U1)), 'utf8'), 'OLD');
  assert.deepEqual(manifest(s.dir).pages, [{ file: name(U1), url: U1, role: 'own' }]);
});

test('kept entries (with expected) survive unchanged and new ones are appended', async () => {
  const s = setup(`${U2}\n${U1}`);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'mine.html'), PRODUCT);
  const old = { file: 'mine.html', url: U1, role: 'own', expected: { name: 'Aurora Lamp', price: '49.99' } };
  writeFileSync(join(s.dir, 'audit.json'), JSON.stringify({ pages: [old] }));
  const r = await run(s);
  assert.deepEqual(r, { added: 1, kept: 1, skipped: [{ line: 2, reason: 'duplicate URL' }] });
  assert.deepEqual(manifest(s.dir).pages[0], old);
  assert.equal(manifest(s.dir).pages[1].url, U2);
});

test('an invalid existing audit.json is rejected and left alone', async () => {
  const s = setup(U1);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'audit.json'), '{"pages":[{"file":"../x.html"}]}');
  await assert.rejects(run(s), AuditInputError);
  assert.equal(readFileSync(join(s.dir, 'audit.json'), 'utf8'), '{"pages":[{"file":"../x.html"}]}');
  assert.deepEqual(s.fetched, []);
});

test('a FILE column adds a local page without fetching; the same file twice is skipped', async () => {
  const s = setup(`${U1}\tsaved.html\n${U2}\tsaved.html`);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'saved.html'), PRODUCT);
  const r = await run(s);
  assert.deepEqual(s.fetched, []);
  assert.deepEqual(reasons(r), ['2:file already in the manifest']);
  assert.deepEqual(manifest(s.dir).pages, [{ file: 'saved.html', url: U1, role: 'own' }]);
  assert.equal(runAudit({ dir: s.dir }).report.pages.length, 1);
});

test('a FILE symlink pointing outside the folder is skipped; a directory and an oversized file too', async () => {
  const s = setup(`${U1}\tlink.html\n${U2}\tdir.html\nhttps://c.example.com/b\tbig.html`);
  mkdirSync(s.dir, { recursive: true });
  const outside = join(tempDir('pg-collect-out-'), 'o.html');
  writeFileSync(outside, PRODUCT);
  symlinkSync(outside, join(s.dir, 'link.html'));
  mkdirSync(join(s.dir, 'dir.html'));
  writeFileSync(join(s.dir, 'big.html'), 'x'.repeat(10 * 1024 * 1024 + 1));
  const r = await run(s);
  assert.deepEqual(reasons(r), [
    '1:file is outside the directory', '2:file is not a regular file', `3:file is larger than ${10 * 1024 * 1024} bytes`,
  ]);
  assert.equal(r.added, 0);
});

test('no file is written when nothing was added', async () => {
  const s = setup(`# only comments\nftp://bad\n`);
  const r = await run(s, async () => { throw new CaptureError('nope'); });
  assert.equal(r.added, 0);
  assert.equal(existsSync(join(s.dir, 'audit.json')), false);
  assert.deepEqual(readdirSync(s.dir), []);
});

test('list limits: over 1 MiB and over 10,000 lines are rejected before anything is written', async () => {
  const big = setup(`#${'x'.repeat(1024 * 1024)}`);
  await assert.rejects(run(big), /list is larger than 1048576 bytes/);
  const many = setup('\n'.repeat(10_000)); // 10,001 lines after split
  await assert.rejects(run(many), /more than 10000 lines/);
  const ok = setup('\n'.repeat(9_999)); // exactly 10,000 lines
  assert.equal((await run(ok)).added, 0);
  assert.equal(existsSync(join(big.dir, 'audit.json')), false);
});

test('fast: the delay runs between fetches but not before the first', async () => {
  const s = setup(`${U1}\n${U2}`);
  const t = Date.now();
  await collect({ dir: s.dir, list: s.listPath, fetchPage: s.fetchPage, delayMs: 200 });
  const ms = Date.now() - t;
  assert.ok(ms >= 190 && ms < 380, `waited ${ms} ms`);
});
