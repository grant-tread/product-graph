import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditPage } from '../src/audit/checks.ts';
import { buildReport, diffBaseline } from '../src/audit/report.ts';
import { CHECKS } from '../src/bench/types.ts';
import type { AuditPage, CheckResult, CheckStatus } from '../src/bench/types.ts';
import { jsonLdBlockCounts } from '../src/extract/jsonld.ts';
import type { CaptureInput } from '../src/types.ts';
import { cpuMs } from './cpu-time.ts';

const script = (body: string, type = 'application/ld+json') => `<script type="${type}">${body}</script>`;
const GOOD = '{"@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"9.00","priceCurrency":"EUR"}}';
const input = (body: string): CaptureInput =>
  ({ url: 'https://shop.test/p/1', capturedAt: '2026-01-01T00:00:00.000Z', contentType: 'text/html', body: `<html><body>${body}</body></html>` });
const check = (body: string): CheckResult => auditPage(input(body), undefined).find((r) => r.id === 'jsonld.valid')!;
const MICRODATA = '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Widget</span></div>';
const OG = '<meta property="og:type" content="product"><meta property="og:title" content="Widget"><meta property="product:price:amount" content="9.00"><meta property="product:price:currency" content="EUR">';

test('counts valid and broken blocks', () => {
  const html = script(GOOD) + script('[1,2]') + script('{"a": "x\ny"}');
  assert.deepEqual(jsonLdBlockCounts(html), { blocks: 3, invalid: 1 });
});

test('things that are not blocks', () => {
  const none = { blocks: 0, invalid: 0 };
  assert.deepEqual(jsonLdBlockCounts(script('')), none);
  assert.deepEqual(jsonLdBlockCounts(script(' \n\t ')), none);
  assert.deepEqual(jsonLdBlockCounts('<script type="application/ld+json">{"a":1}'), none);
  assert.deepEqual(jsonLdBlockCounts('<script>{broken</script>'), none);
  assert.deepEqual(jsonLdBlockCounts(script('{broken', 'application/ld+jsonx')), none);
  assert.deepEqual(jsonLdBlockCounts(`<script type="application/ld+json" data-x="${'a'.repeat(1000)}">{"a":1}</script>`), none);
});

test('type attribute forms and empty JSON values', () => {
  const one = { blocks: 1, invalid: 0 };
  for (const open of ['type="application/ld+json"', "type='application/ld+json'", 'type=application/ld+json', 'TYPE="application/ld+json"']) {
    assert.deepEqual(jsonLdBlockCounts(`<script ${open}>{"a":1}</script>`), one, open);
  }
  assert.deepEqual(jsonLdBlockCounts(script('null')), one);
  assert.deepEqual(jsonLdBlockCounts(script('[]')), one);
});

test('a valid block followed by an unterminated one counts only the first', () => {
  assert.deepEqual(jsonLdBlockCounts(script(GOOD) + '<script type="application/ld+json">{"a":'), { blocks: 1, invalid: 0 });
});

test('check: skip, pass and fail', () => {
  const s = check(MICRODATA);
  assert.deepEqual([s.status, s.value, s.message], ['skip', null, 'no JSON-LD on the page']);
  const p = check(script(GOOD));
  assert.deepEqual([p.status, p.value, p.message], ['pass', { blocks: 1, invalid: 0 }, '1 JSON-LD block parses']);
  assert.equal(check(script(GOOD) + script(GOOD)).message, '2 JSON-LD blocks parse');
  const f = check(script(GOOD) + script('{"a":"\\x"}') + script('{"a":"x\ty"}') + script('{}') + MICRODATA + OG);
  assert.deepEqual([f.status, f.value, f.message], ['fail', { blocks: 4, invalid: 2 }, '2 of 4 JSON-LD blocks are not valid JSON']);
});

test('nothing from a broken block leaks into the result', () => {
  const r = check(script('{"SECRET": oops'));
  assert.equal(r.status, 'fail');
  assert.ok(!JSON.stringify(r).includes('SECRET'));
});

test('jsonld.valid is the 12th and last page check', () => {
  for (const body of [MICRODATA, script(GOOD), '']) {
    const ids = auditPage(input(body), undefined).map((r) => r.id);
    assert.equal(ids.length, 12);
    assert.equal(ids.at(-1), 'jsonld.valid');
  }
  assert.deepEqual(CHECKS.find((c) => c.id === 'jsonld.valid'), { id: 'jsonld.valid', weight: 1, scope: 'page' });
});

const pageIds = CHECKS.filter((c) => c.scope === 'page').map((c) => c.id);
const pageWith = (jsonld: CheckStatus): AuditPage => ({
  file: 'a.html', url: 'https://example.com/a', role: 'own', visibleTokens: 1,
  checks: pageIds.map((id) => ({ id, status: id === 'jsonld.valid' ? jsonld : 'pass', value: null, message: '' })),
});

test('a failing jsonld.valid costs exactly its weight of 1 in 26', () => {
  // page weights 3+3+1+3+2+3+2+4+2+1+1+1 = 26; 100 * 25 / 26 = 96.15 -> 96
  const r = buildReport([pageWith('fail')], []);
  assert.equal(r.score, 96);
  assert.equal(r.counts.fail, 1);
  assert.equal(buildReport([pageWith('pass')], []).score, 100);
});

test('baseline: a missing id is no regression, pass -> fail is one', () => {
  const old: AuditPage = { ...pageWith('pass'), checks: pageWith('pass').checks.filter((c) => c.id !== 'jsonld.valid') };
  assert.deepEqual(diffBaseline(buildReport([pageWith('fail')], []), buildReport([old], [])), []);
  assert.deepEqual(diffBaseline(buildReport([pageWith('fail')], []), buildReport([pageWith('pass')], [])),
    [{ file: 'a.html', id: 'jsonld.valid', before: 'pass', after: 'fail' }]);
});

// The last block is an unclosed array (a syntax error): V8 parses a closed 2,000,000-deep array without error.
function mixed(n: number, depth: number): string {
  let html = '';
  for (let i = 0; i < n; i++) html += script(i % 2 === 0 ? GOOD : '{broken');
  return html + script('['.repeat(depth));
}

test('counts a mixed page with one deeply nested broken block', () => {
  assert.deepEqual(jsonLdBlockCounts(mixed(10, 20_000)), { blocks: 11, invalid: 6 });
});

test('hostile: 2000 blocks, half broken, and one array nested 2,000,000 deep', () => {
  const html = mixed(2000, 2_000_000);
  assert.ok(cpuMs(() => jsonLdBlockCounts(html)) < 2000);
});

test('an empty block does not hide a later broken one', () => {
  assert.deepEqual(jsonLdBlockCounts(script('') + script('{x')), { blocks: 1, invalid: 1 });
});

test('a leading BOM or no-break space makes a block invalid, as in the extractor', () => {
  // parseJson in the extractor calls JSON.parse(text) without trimming, so it rejects these bodies too.
  for (const lead of ['﻿', ' ']) assert.deepEqual(jsonLdBlockCounts(script(`${lead}{"a":1}`)), { blocks: 1, invalid: 1 });
});

test('one broken block over 100,000 chars is still counted', () => {
  assert.deepEqual(jsonLdBlockCounts(script(`{"a":"${'x'.repeat(150_000)}`)), { blocks: 1, invalid: 1 });
});

test('the check sees the whole page, not only its first 1000 chars', () => {
  const r = check(`<p>${'x'.repeat(2000)}</p>` + script('{broken'));
  assert.deepEqual([r.status, r.value], ['fail', { blocks: 1, invalid: 1 }]);
});
