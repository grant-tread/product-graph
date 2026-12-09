import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { tempDir } from './temp-dir.ts';
import { collect } from '../src/audit/collect.ts';
import { AuditInputError, MAX_MANIFEST_BYTES, readManifest, runAudit } from '../src/audit/run.ts';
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
    { file: name(U1), url: U1, role: 'own', capturedAt: CAPTURED_AT, fetcher: 'plain' },
    { file: name(U2), url: U2, role: 'own', capturedAt: CAPTURED_AT, fetcher: 'plain' },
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
    `https://c.example.com/y\t../outside.html`, // 8 outside (exists)
    `https://c.example.com/z\tnotes.txt`, // 9 bad name
    `https://c.example.com/q\tshop.html`, // 10 shopify
    `https://u:p@c.example.com/c`, // 11 credentials
    '   ', // 12 whitespace only
    `\tfile.html`, // 13 empty URL
    `https://c.example.com/\u0001x`, // 14 control character
    `https://c.example.com/abs\t/etc/x.html`, // 15
    `https://c.example.com/ctl\tb\u0001.html`, // 16
    `https://c.example.com/upper\tup.html`, // 17 shopify, upper case
  ].join('\n'));
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'shop.html'), '<img src="https://cdn.shopify.com/x.png">');
  writeFileSync(join(s.dir, 'up.html'), '<img src="https://CDN.SHOPIFY.COM/x.png">');
  writeFileSync(join(s.dir, '..', 'outside.html'), PRODUCT);
  const r = await run(s);
  assert.deepEqual(reasons(r), [
    '1:malformed line', '2:invalid URL', '3:invalid URL', '4:malformed line', '6:duplicate URL',
    '7:file not found', '8:file is outside the directory', '9:file name is not a relative .html name', '10:looks like Shopify',
    '11:url has credentials', '13:malformed line', '14:malformed line', '15:file name is not a relative .html name',
    '16:file name is not a relative .html name', '17:looks like Shopify',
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
  await assert.rejects(run(s), /manifest.pages\[0\]/);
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

test('list limits: over 1 MiB is rejected; 10,000 lines pass with or without a trailing newline, 10,001 do not', async () => {
  const big = setup(`#${'x'.repeat(1024 * 1024)}`);
  await assert.rejects(run(big), /list is larger than 1048576 bytes/);
  assert.equal(existsSync(join(big.dir, 'audit.json')), false);
  await assert.rejects(run(setup('\n'.repeat(10_000) + 'x')), /more than 10000 lines/); // 10,001 lines
  assert.equal((await run(setup('\n'.repeat(9_999)))).added, 0); // 10,000 lines, no trailing newline
  assert.equal((await run(setup('\n'.repeat(10_000)))).added, 0); // 10,000 lines + trailing newline
  assert.equal((await run(setup(`${'#c\n'.repeat(9_999)}${U1}\n`))).added, 1);
});

/** Replace the delay timer by a zero wait, recording each delay; other timers run normally. */
async function delaysOf(list: string, delayMs?: number): Promise<number[]> {
  const s = setup(list);
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 2000 || ms === 7) { waits.push(ms); return real(fn, 0); }
    return real(fn, ms, ...rest);
  });
  try {
    await collect({ dir: s.dir, list: s.listPath, fetchPage: s.fetchPage, ...(delayMs === undefined ? {} : { delayMs }) });
  } finally {
    mock.restoreAll();
  }
  return waits;
}

test('delay: default 2000 ms between fetches only, none before the first, none when delayMs is 0', async () => {
  const three = `${U1}\n${U2}\nhttps://c.example.com/3`;
  assert.deepEqual(await delaysOf(three), [2000, 2000]);
  assert.deepEqual(await delaysOf(three, 7), [7, 7]);
  assert.deepEqual(await delaysOf(U1), []);
  assert.deepEqual(await delaysOf(three, 0), []);
});

const MIB10 = 10 * 1024 * 1024;

test('reused p-files: valid is kept and not fetched; directory, symlinks, oversized and Shopify are skipped, run continues', async () => {
  const urls = [1, 2, 3, 4, 5, 6].map((n) => `https://r.example.com/${n}`);
  const s = setup(urls.join('\n'));
  mkdirSync(s.dir, { recursive: true });
  const outside = join(tempDir('pg-collect-out-'), 'o.html');
  writeFileSync(outside, PRODUCT);
  writeFileSync(join(s.dir, name(urls[0]!)), PRODUCT); // valid
  mkdirSync(join(s.dir, name(urls[1]!))); // directory
  symlinkSync(join(s.dir, 'nowhere.html'), join(s.dir, name(urls[2]!))); // dangling
  symlinkSync(outside, join(s.dir, name(urls[3]!))); // symlink to a file
  writeFileSync(join(s.dir, name(urls[4]!)), 'x'.repeat(MIB10 + 1));
  writeFileSync(join(s.dir, name(urls[5]!)), '<a href="https://x.myshopify.com">');
  const r = await run(s);
  assert.deepEqual(s.fetched, []);
  assert.deepEqual(reasons(r), [
    '2:saved page is not a regular file', '3:saved page is not a regular file', '4:saved page is not a regular file',
    `5:file is larger than ${MIB10} bytes`, '6:looks like Shopify',
  ]);
  assert.deepEqual(manifest(s.dir).pages, [{ file: name(urls[0]!), url: urls[0], role: 'own' }]);
  assert.equal(runAudit({ dir: s.dir }).report.pages.length, 1);
});

test('the manifest never passes 1 MiB: the entry at the exact limit is kept, one byte more is skipped', async () => {
  const entryFor = (pad: number) => `https://big.example.com/${'a'.repeat(pad)}`;
  const probe = setup(entryFor(1000));
  await run(probe);
  const base = readFileSync(join(probe.dir, 'audit.json')).length;
  const exact = 1000 + MAX_MANIFEST_BYTES - base;
  const okRun = setup(`${entryFor(exact)}\n${U1}`);
  // the list itself must stay under its own 1 MiB cap: the entry is bigger than its line, so this holds
  const ok = await run(okRun);
  assert.equal(readFileSync(join(okRun.dir, 'audit.json')).length, MAX_MANIFEST_BYTES);
  assert.deepEqual(reasons(ok), ['2:manifest full (1 MiB)']);
  assert.equal(runAudit({ dir: okRun.dir }).report.pages.length, 1);
  assert.equal((await run(okRun)).kept, 1); // a second collect can read it
  const over = setup(entryFor(exact + 1));
  assert.deepEqual(reasons(await run(over)), ['1:manifest full (1 MiB)']);
  assert.equal(existsSync(join(over.dir, 'audit.json')), false);
  assert.equal(existsSync(join(over.dir, name(entryFor(exact + 1)))), false, 'a refused page is not saved');
});

test('bad FIRECRAWL env: AuditInputError once, earlier FILE lines still written', async () => {
  const s = setup(`${U1}\tsaved.html\n${U2}\nhttps://c.example.com/3`);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'saved.html'), PRODUCT);
  const old = process.env.FIRECRAWL_API_URL;
  process.env.FIRECRAWL_API_URL = 'ftp://nope';
  try {
    await assert.rejects(collect({ dir: s.dir, list: s.listPath, fetcher: 'firecrawl', delayMs: 0 }), (e: Error) => e instanceof AuditInputError && /FIRECRAWL_API_URL/.test(e.message));
  } finally {
    if (old === undefined) delete process.env.FIRECRAWL_API_URL; else process.env.FIRECRAWL_API_URL = old;
  }
  assert.deepEqual(manifest(s.dir).pages, [{ file: 'saved.html', url: U1, role: 'own' }]);
});

test('duplicate files: a kept entry and a FILE line naming the same file are never listed twice', async () => {
  const s = setup('');
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'kept.html'), PRODUCT);
  writeFileSync(join(s.dir, 'audit.json'), JSON.stringify({ pages: [{ file: 'kept.html', url: 'https://k.example.com/', role: 'own' }] }));
  symlinkSync(join(s.dir, 'kept.html'), join(s.dir, 'alias.html'));
  writeFileSync(s.listPath, `${U2}\talias.html\n${U1}\n`);
  const r = await run(s);
  assert.deepEqual(reasons(r), ['1:file already in the manifest']);
  assert.equal(runAudit({ dir: s.dir }).report.pages.length, 2);
});

test('a fetched page that fails validation is skipped with a fixed reason', async () => {
  const s = setup(U1);
  const r = await run(s, async (url) => ({ url, capturedAt: 'yesterday', contentType: 'text/html', body: PRODUCT }));
  assert.deepEqual(reasons(r), ['1:fetch returned an invalid page']);
});

test('body byte cap: exactly 10 MiB accepted, one more rejected, multibyte counted in bytes', async () => {
  const urls = ['https://m.example.com/1', 'https://m.example.com/2', 'https://m.example.com/3'];
  const s = setup(urls.join('\n'));
  const bodies = ['x'.repeat(MIB10), 'x'.repeat(MIB10 + 1), '\u00e9'.repeat(MIB10 / 2 + 1)]; // 3rd: 2 bytes per char
  const r = await run(s, async (url) => ({ url, capturedAt: CAPTURED_AT, contentType: 'text/html', body: bodies[urls.indexOf(url)]! }));
  assert.deepEqual(reasons(r), [`2:page is larger than ${MIB10} bytes`, `3:page is larger than ${MIB10} bytes`]);
  assert.equal(r.added, 1);
});

test('resume leaves audit.json byte-identical', async () => {
  const s = setup(`${U1}\n${U2}`);
  await run(s);
  const before = readFileSync(join(s.dir, 'audit.json'));
  await run(s);
  assert.deepEqual(readFileSync(join(s.dir, 'audit.json')), before);
});

test('an existing audit.json that is a symlink out of the folder is rejected', async () => {
  const s = setup(U1);
  mkdirSync(s.dir, { recursive: true });
  const outside = join(tempDir('pg-collect-out-'), 'm.json');
  writeFileSync(outside, JSON.stringify({ pages: [{ file: 'a.html', url: U2, role: 'own' }] }));
  symlinkSync(outside, join(s.dir, 'audit.json'));
  await assert.rejects(run(s), /manifest is outside the directory/);
  assert.deepEqual(s.fetched, []);
});

test('no temp files are left behind after a run', async () => {
  const s = setup(`${U1}\n${U2}`);
  await run(s);
  assert.deepEqual(readdirSync(s.dir).filter((f) => f.startsWith('.')), []);
});

test('credentials: a user-only and a password-only URL are skipped, not fetched', async () => {
  const s = setup('https://u@c.example.com/1\nhttps://:p@c.example.com/2\n');
  const r = await run(s);
  assert.deepEqual(reasons(r), ['1:url has credentials', '2:url has credentials']);
  assert.deepEqual(s.fetched, []);
});

test('spaces around the URL and FILE columns are trimmed; an all-space FILE is malformed', async () => {
  const s = setup(`  ${U1}  \t  saved.html  \n   ${U2}   \n${'https://c.example.com/3'}\t   \n`);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'saved.html'), PRODUCT);
  const r = await run(s);
  assert.deepEqual(reasons(r), ['3:malformed line']);
  assert.deepEqual(s.fetched, [U2]);
  assert.deepEqual(manifest(s.dir).pages.map((p: any) => [p.file, p.url]), [['saved.html', U1], [name(U2), U2]]);
});

test('entries cap: with 9,999 kept entries one more is added and the next is skipped', async () => {
  const s = setup(`https://n.example.com/1\ta.html\nhttps://n.example.com/2\tb.html\n`);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'a.html'), PRODUCT);
  writeFileSync(join(s.dir, 'b.html'), PRODUCT);
  const pages = Array.from({ length: 9_999 }, (_, i) => ({ file: `k${i}.html`, url: `https://k.io/${i}`, role: 'own' }));
  writeFileSync(join(s.dir, 'audit.json'), JSON.stringify({ pages }));
  const r = await run(s);
  assert.deepEqual(reasons(r), ['2:manifest is full (10000 entries)']);
  assert.equal(r.added, 1);
  assert.equal(manifest(s.dir).pages.length, 10_000);
});

/**
 * Two kept entries (one URL padded by `pad`), then one new line of the given kind. Returns the run result and the final
 * audit.json size (only meaningful when something was added) so a test can find the pad that lands exactly on the limit.
 */
async function capScenario(kind: 'file' | 'reused' | 'fetch', pad: number) {
  const s = setup(kind === 'file' ? `${U1}\tnew.html` : U1);
  mkdirSync(s.dir, { recursive: true });
  if (kind === 'file') writeFileSync(join(s.dir, 'new.html'), PRODUCT);
  if (kind === 'reused') writeFileSync(join(s.dir, name(U1)), PRODUCT);
  const kept = [
    { file: 'k1.html', url: 'https://k.example.com/1', role: 'own' },
    { file: 'k2.html', url: `https://k.example.com/${'a'.repeat(pad)}`, role: 'own' },
  ];
  writeFileSync(join(s.dir, 'audit.json'), JSON.stringify({ pages: kept }));
  const r = await run(s);
  return { s, r, bytes: readFileSync(join(s.dir, 'audit.json')).length };
}

for (const kind of ['file', 'reused', 'fetch'] as const) {
  test(`1 MiB cap with a kept manifest (${kind}): the entry landing exactly on the limit is kept, one byte more is skipped`, async () => {
    const probe = await capScenario(kind, 500);
    assert.equal(probe.r.added, 1);
    const exact = 500 + MAX_MANIFEST_BYTES - probe.bytes;
    const ok = await capScenario(kind, exact);
    assert.equal(ok.r.added, 1);
    assert.equal(ok.bytes, MAX_MANIFEST_BYTES);
    assert.equal(readManifest(join(ok.s.dir, 'audit.json')).pages.length, 3); // still readable by runAudit's reader
    const over = await capScenario(kind, exact + 1);
    assert.deepEqual(reasons(over.r), ['1:manifest full (1 MiB)']);
    assert.equal(over.r.added, 0);
    // a refused page leaves no new p-file (the fetch path must check the cap before it writes)
    const files = readdirSync(over.s.dir).filter((f) => f.startsWith('p-'));
    assert.deepEqual(files, kind === 'reused' ? [name(U1)] : []);
  });
}

test('a reused p-file already named by a kept entry is skipped', async () => {
  const s = setup(U1);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, name(U1)), PRODUCT);
  writeFileSync(join(s.dir, 'audit.json'), JSON.stringify({ pages: [{ file: name(U1), url: 'https://k.example.com/', role: 'own' }] }));
  const r = await run(s);
  assert.deepEqual(reasons(r), ['1:file already in the manifest']);
  assert.deepEqual(s.fetched, []);
});

test('a FILE line naming the p-file of an earlier reused or fetched line is skipped', async () => {
  const reused = setup(`${U1}\n${U2}\t${name(U1)}`);
  mkdirSync(reused.dir, { recursive: true });
  writeFileSync(join(reused.dir, name(U1)), PRODUCT);
  assert.deepEqual(reasons(await run(reused)), ['2:file already in the manifest']);
  const fetchedFirst = setup(`${U1}\n${U2}\t${name(U1)}`);
  assert.deepEqual(reasons(await run(fetchedFirst)), ['2:file already in the manifest']);
  assert.equal(manifest(fetchedFirst.dir).pages.length, 1);
});

test('delayMs 0 schedules no timer at all', async () => {
  const s = setup(`${U1}\n${U2}\nhttps://c.example.com/3`);
  const real = globalThis.setTimeout;
  let zero = 0;
  mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 0) zero++;
    return real(fn, ms, ...rest);
  });
  try {
    await collect({ dir: s.dir, list: s.listPath, fetchPage: s.fetchPage, delayMs: 0 });
  } finally {
    mock.restoreAll();
  }
  assert.equal(zero, 0);
});

test('an audit.json that is a dangling symlink inside the folder is rejected with a clear message', async () => {
  const s = setup(U1);
  mkdirSync(s.dir, { recursive: true });
  symlinkSync(join(s.dir, 'nowhere.json'), join(s.dir, 'audit.json'));
  await assert.rejects(run(s), { message: 'manifest not found or unreadable' });
  assert.deepEqual(s.fetched, []);
});

test('the default fetcher is plain and refuses loopback addresses: two skips, no connection, no file', async () => {
  const connections: number[] = [];
  const server = createServer((_req, res) => res.end(PRODUCT));
  server.on('connection', () => connections.push(1));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const old = process.env.FIRECRAWL_API_URL;
  process.env.FIRECRAWL_API_URL = 'ftp://nope'; // plain must not read it
  try {
    const s = setup(`http://127.0.0.1:${port}/\nhttp://[::1]:${port}/\n`);
    const r = await collect({ dir: s.dir, list: s.listPath, delayMs: 0 });
    assert.deepEqual(r, { added: 0, kept: 0, skipped: [{ line: 1, reason: 'address not allowed' }, { line: 2, reason: 'address not allowed' }] });
    assert.deepEqual(connections, []);
    assert.deepEqual(readdirSync(s.dir), []);
  } finally {
    if (old === undefined) delete process.env.FIRECRAWL_API_URL; else process.env.FIRECRAWL_API_URL = old;
    server.close();
  }
});

test('fetcher is recorded as given; FILE lines and reused p-files get none; kept entries keep theirs', async () => {
  const U3 = 'https://c.example.com/3';
  const U4 = 'https://d.example.com/4';
  const s = setup(`${U1}\tsaved.html\n${U2}\n${U3}`);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'saved.html'), PRODUCT);
  writeFileSync(join(s.dir, name(U2)), PRODUCT); // reused, not fetched
  const first = await collect({ dir: s.dir, list: s.listPath, fetchPage: s.fetchPage, fetcher: 'firecrawl', delayMs: 0 });
  assert.equal(first.added, 3);
  assert.deepEqual(s.fetched, [U3]);
  assert.deepEqual(manifest(s.dir).pages, [
    { file: 'saved.html', url: U1, role: 'own' },
    { file: name(U2), url: U2, role: 'own' },
    { file: name(U3), url: U3, role: 'own', capturedAt: CAPTURED_AT, fetcher: 'firecrawl' },
  ]);
  writeFileSync(s.listPath, `${U3}\n${U4}\n`);
  const second = await collect({ dir: s.dir, list: s.listPath, fetchPage: s.fetchPage, fetcher: 'plain', delayMs: 0 });
  assert.equal(second.added, 1);
  assert.deepEqual(manifest(s.dir).pages.slice(2), [
    { file: name(U3), url: U3, role: 'own', capturedAt: CAPTURED_AT, fetcher: 'firecrawl' },
    { file: name(U4), url: U4, role: 'own', capturedAt: CAPTURED_AT, fetcher: 'plain' },
  ]);
  const before = readFileSync(join(s.dir, 'audit.json'));
  await collect({ dir: s.dir, list: s.listPath, fetchPage: s.fetchPage, delayMs: 0 });
  assert.deepEqual(readFileSync(join(s.dir, 'audit.json')), before);
});

test('a fetched entry is written with its keys in the order file, url, role, capturedAt, fetcher', async () => {
  const s = setup(U1);
  await run(s);
  const entry = JSON.parse(readFileSync(join(s.dir, 'audit.json'), 'utf8')).pages[0];
  assert.deepEqual(Object.keys(entry), ['file', 'url', 'role', 'capturedAt', 'fetcher']);
});
