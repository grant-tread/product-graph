import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, diffBaseline, renderJson, renderText } from '../src/audit/report.ts';
import { CHECKS } from '../src/bench/types.ts';
import type { AuditPage, AuditReport, CheckId, CheckResult, CheckStatus } from '../src/bench/types.ts';

const PAGE_IDS = CHECKS.filter((spec) => spec.scope === 'page').map((spec) => spec.id);
const SITE_IDS = CHECKS.filter((spec) => spec.scope === 'site').map((spec) => spec.id);

const result = (id: CheckId, status: CheckStatus, message = `${id} ${status}`): CheckResult =>
  ({ id, status, value: null, message });

/** One result per id in `ids`, status from `statuses` or 'skip'. */
function checksWith(statuses: Partial<Record<CheckId, CheckStatus>>, ids: readonly CheckId[]): CheckResult[] {
  return ids.map((id) => result(id, statuses[id] ?? 'skip'));
}

function page(
  file: string,
  role: 'own' | 'competitor',
  statuses: Partial<Record<CheckId, CheckStatus>> = {},
  visibleTokens = 100,
): AuditPage {
  return { file, url: `https://example.com/${file}`, role, visibleTokens, checks: checksWith(statuses, PAGE_IDS) };
}

function pageWith(file: string, checks: CheckResult[], visibleTokens = 100): AuditPage {
  return { file, url: `https://example.com/${file}`, role: 'own', visibleTokens, checks };
}

const siteWith = (statuses: Partial<Record<CheckId, CheckStatus>>): CheckResult[] => checksWith(statuses, SITE_IDS);

// ---- buildReport: score and counts ----

test('score weights each scored check by its CHECKS weight', () => {
  // Weights: extract.found 3, identity.key 3, offer.price 3. (pass 1, fail 0, warn 0.5)
  // Score = 100 * (3*1 + 3*0 + 3*0.5) / (3+3+3) = 50.
  const report = buildReport([page('a.html', 'own', { 'extract.found': 'pass', 'identity.key': 'fail', 'offer.price': 'warn' })], []);
  assert.equal(report.score, 50);
  assert.deepEqual(report.counts, { pass: 1, warn: 1, fail: 1, skip: 9, info: 0 });
});

test('score is 100 for all pass and 0 for all fail', () => {
  const allPass = Object.fromEntries(PAGE_IDS.map((id) => [id, 'pass'])) as Partial<Record<CheckId, CheckStatus>>;
  const allFail = Object.fromEntries(PAGE_IDS.map((id) => [id, 'fail'])) as Partial<Record<CheckId, CheckStatus>>;
  assert.equal(buildReport([page('a.html', 'own', allPass)], []).score, 100);
  assert.equal(buildReport([page('a.html', 'own', allFail)], []).score, 0);
});

test('info and skip are excluded from the score but counted', () => {
  const report = buildReport(
    [page('a.html', 'own', { 'extract.found': 'pass', 'identity.key': 'fail', 'offer.price': 'skip', 'sources.agree': 'info' })],
    [],
  );
  // Only extract.found (w3, pass) and identity.key (w3, fail) are scored: 100 * 3 / 6 = 50.
  assert.equal(report.score, 50);
  assert.deepEqual(report.counts, { pass: 1, warn: 0, fail: 1, skip: 9, info: 1 });
});

test('competitor pages count in neither the score nor the counts', () => {
  const report = buildReport(
    [
      page('a.html', 'own', { 'extract.found': 'pass' }),
      page('rival.html', 'competitor', { 'extract.found': 'fail', 'truth.match': 'fail' }),
    ],
    [],
  );
  assert.equal(report.score, 100);
  assert.deepEqual(report.counts, { pass: 1, warn: 0, fail: 0, skip: 11, info: 0 });
});

test('site checks are scored with their CHECKS weight and counted', () => {
  // own extract.found fail (w3 -> 0); site identity pass (w3 -> 3); pricePosition fail (w0 -> 0).
  // Score = 100 * 3 / 6 = 50.
  const report = buildReport(
    [page('a.html', 'own', { 'extract.found': 'fail' })],
    siteWith({ 'site.identity': 'pass', 'site.pricePosition': 'fail' }),
  );
  assert.equal(report.score, 50);
  assert.deepEqual(report.counts, { pass: 1, warn: 0, fail: 2, skip: 11, info: 0 });
});

test('site.pricePosition with weight 0 does not move the score', () => {
  const report = buildReport([page('a.html', 'own', { 'extract.found': 'pass' })], siteWith({ 'site.pricePosition': 'fail' }));
  assert.equal(report.score, 100);
});

test('sum of weights 0 gives score 100', () => {
  // Only site.pricePosition (weight 0) is scored, and it fails.
  const report = buildReport([], siteWith({ 'site.pricePosition': 'fail' }));
  assert.equal(report.score, 100);
  assert.deepEqual(report.counts, { pass: 0, warn: 0, fail: 1, skip: 1, info: 0 });
});

test('everything skipped gives score 100', () => {
  assert.equal(buildReport([page('a.html', 'own')], siteWith({})).score, 100);
});

test('score rounds .5 up with Math.round', () => {
  // truth.match pass (w4, 4), text.price pass (w2, 2), variants.count warn (w2, 1).
  // Score = 100 * 7 / 8 = 87.5 -> 88.
  const report = buildReport(
    [page('a.html', 'own', { 'truth.match': 'pass', 'text.price': 'pass', 'variants.count': 'warn' })],
    [],
  );
  assert.equal(report.score, 88);
});

test('score rounds 33.33 down to 33, not up', () => {
  // identity.gtin pass (w1, 1), offer.availability fail (w2, 0). Score = 100 * 1 / 3 = 33.33 -> 33.
  const report = buildReport([page('a.html', 'own', { 'identity.gtin': 'pass', 'offer.availability': 'fail' })], []);
  assert.equal(report.score, 33);
});

test('renderText of an empty report prints the site block', () => {
  assert.strictEqual(
    renderText(buildReport([], [])),
    'product-graph audit: score 100/100 (pass 0, warn 0, fail 0, skip 0, info 0)\n\nsite\n',
  );
});

test('renderJson is JSON.stringify with two-space indent plus one newline', () => {
  const small = buildReport([pageWith('a.html', [result('extract.found', 'pass', '1 product found')])], []);
  const text = renderJson(small);
  assert.strictEqual(text, `${JSON.stringify(small, null, 2)}\n`);
  assert.ok(text.split('\n')[1]!.startsWith('  "'));
  assert.ok(!text.split('\n')[1]!.startsWith('   '));
});

test('buildReport returns version 1, the given pages and site, and no regressions', () => {
  const pages = [page('a.html', 'own', { 'extract.found': 'pass' })];
  const site = siteWith({ 'site.identity': 'pass' });
  const report = buildReport(pages, site);
  assert.equal(report.version, 1);
  assert.deepEqual(report.pages, pages);
  assert.deepEqual(report.site, site);
  assert.deepEqual(report.regressions, []);
});

// ---- diffBaseline ----

const report = (pages: AuditPage[], site: CheckResult[] = []): AuditReport => buildReport(pages, site);

test('diffBaseline reports a status that dropped in rank (pass->warn, warn->fail, pass->fail)', () => {
  const baseline = report([
    pageWith('a.html', [
      result('extract.found', 'pass'), result('identity.key', 'warn'), result('offer.price', 'fail'), result('truth.match', 'pass'),
    ]),
  ]);
  const current = report([
    pageWith('a.html', [
      result('extract.found', 'warn'), result('identity.key', 'fail'), result('offer.price', 'pass'), result('truth.match', 'pass'),
    ]),
  ]);
  assert.deepEqual(diffBaseline(current, baseline), [
    { file: 'a.html', id: 'extract.found', before: 'pass', after: 'warn' },
    { file: 'a.html', id: 'identity.key', before: 'warn', after: 'fail' },
  ]);
});

test('diffBaseline reports pass->fail and no change or improvement as nothing', () => {
  const baseline = report([pageWith('a.html', [result('extract.found', 'pass'), result('truth.match', 'fail')])]);
  const worse = report([pageWith('a.html', [result('extract.found', 'fail'), result('truth.match', 'fail')])]);
  assert.deepEqual(diffBaseline(worse, baseline), [{ file: 'a.html', id: 'extract.found', before: 'pass', after: 'fail' }]);
  assert.deepEqual(diffBaseline(baseline, baseline), []);
  assert.deepEqual(diffBaseline(baseline, worse), []);
});

test('token growth of exactly 1.1x is not a regression, 1.1x plus one is', () => {
  const tokens = (before: number, after: number) =>
    diffBaseline(
      report([pageWith('a.html', [], after)]),
      report([pageWith('a.html', [], before)]),
    );
  assert.deepEqual(tokens(10, 11), []);
  assert.deepEqual(tokens(100, 110), []);
  assert.deepEqual(tokens(10, 12), [{ file: 'a.html', id: 'tokens.visible', before: '10', after: '12' }]);
  assert.deepEqual(tokens(100, 111), [{ file: 'a.html', id: 'tokens.visible', before: '100', after: '111' }]);
  assert.deepEqual(tokens(12, 10), []);
});

test('skip and info on either side never regress', () => {
  const baseline = report([
    pageWith('a.html', [
      result('extract.found', 'pass'), result('identity.key', 'skip'), result('offer.price', 'info'),
      result('truth.match', 'fail'), result('text.price', 'pass'),
    ]),
  ]);
  const current = report([
    pageWith('a.html', [
      result('extract.found', 'skip'), result('identity.key', 'fail'), result('offer.price', 'fail'),
      result('truth.match', 'info'), result('text.price', 'info'),
    ]),
  ]);
  assert.deepEqual(diffBaseline(current, baseline), []);
});

test('pages and checks missing from either side are ignored', () => {
  const baseline = report([
    pageWith('a.html', [result('extract.found', 'pass')]),
    pageWith('gone.html', [result('extract.found', 'pass')]),
  ]);
  const current = report([
    pageWith('a.html', [result('extract.found', 'pass'), result('truth.match', 'fail')]),
    pageWith('new.html', [result('extract.found', 'fail')], 1000),
  ]);
  assert.deepEqual(diffBaseline(current, baseline), []);
});

test('site checks missing from the baseline are ignored', () => {
  const current = report([], [result('site.identity', 'fail')]);
  assert.deepEqual(diffBaseline(current, report([])), []);
});

test('competitor pages never regress, even when a check fails or tokens double', () => {
  const baseline = report([page('rival.html', 'competitor', { 'extract.found': 'pass' }, 100)]);
  const current = report([page('rival.html', 'competitor', { 'extract.found': 'fail' }, 200)]);
  assert.deepEqual(diffBaseline(current, baseline), []);
});

test('a status named like an Object prototype property is not ranked', () => {
  // Literal reports (not buildReport) so the bogus status does not reach the counts.
  const baseline: AuditReport = { ...report([]), pages: [pageWith('a.html', [result('extract.found', 'toString' as CheckStatus)])] };
  const current = report([pageWith('a.html', [result('extract.found', 'pass')])]);
  assert.deepEqual(diffBaseline(current, baseline), []);
  const constructorBase: AuditReport = { ...report([]), pages: [pageWith('a.html', [result('extract.found', 'constructor' as CheckStatus)])] };
  assert.deepEqual(diffBaseline(current, constructorBase), []);
});

test('diffBaseline lists regressions in CHECKS order even when stored out of order', () => {
  const baseline = report([pageWith('a.html', [result('extract.found', 'pass'), result('truth.match', 'pass')])]);
  const current = report([pageWith('a.html', [result('truth.match', 'fail'), result('extract.found', 'fail')])]);
  assert.deepEqual(diffBaseline(current, baseline), [
    { file: 'a.html', id: 'extract.found', before: 'pass', after: 'fail' },
    { file: 'a.html', id: 'truth.match', before: 'pass', after: 'fail' },
  ]);
});

test('diffBaseline order: current pages, CHECKS order then tokens within a page, site last', () => {
  // Baseline lists b.html before a.html, so reading baseline order would reverse the pages.
  const baseline = report(
    [
      pageWith('b.html', [result('extract.found', 'pass'), result('text.price', 'pass')], 100),
      pageWith('a.html', [result('extract.found', 'pass'), result('truth.match', 'pass')], 100),
    ],
    [result('site.identity', 'pass')],
  );
  const current = report(
    [
      pageWith('a.html', [result('extract.found', 'fail'), result('truth.match', 'warn')], 200),
      pageWith('b.html', [result('extract.found', 'warn'), result('text.price', 'fail')], 100),
    ],
    [result('site.identity', 'fail')],
  );
  assert.deepEqual(diffBaseline(current, baseline), [
    { file: 'a.html', id: 'extract.found', before: 'pass', after: 'fail' },
    { file: 'a.html', id: 'truth.match', before: 'pass', after: 'warn' },
    { file: 'a.html', id: 'tokens.visible', before: '100', after: '200' },
    { file: 'b.html', id: 'extract.found', before: 'pass', after: 'warn' },
    { file: 'b.html', id: 'text.price', before: 'pass', after: 'fail' },
    { file: 'site', id: 'site.identity', before: 'pass', after: 'fail' },
  ]);
});

// ---- renderText ----

/** Two pages (one own, one competitor) and a site block; score 85. */
function twoPageReport(): AuditReport {
  return buildReport(
    [
      pageWith('shop-a.html', [
        result('extract.found', 'pass', '1 product found'),
        result('identity.key', 'pass', 'GTIN present'),
        result('offer.availability', 'skip', 'no offer'),
        result('truth.match', 'warn', 'price differs'),
        result('tokens.answerAt', 'info', '120 tokens before the price'),
      ]),
      {
        file: 'rival.html', url: 'https://example.com/rival.html', role: 'competitor', visibleTokens: 300,
        checks: [result('extract.found', 'pass', '1 product found'), result('truth.match', 'fail', 'price differs')],
      },
    ],
    [
      result('site.identity', 'pass', 'identity keys agree'),
      result('site.pricePosition', 'info', '1 own page compared with competitor prices'),
    ],
  );
}

test('renderText matches the exact text for a two-page report without regressions', () => {
  const expected = [
    'product-graph audit: score 85/100 (pass 3, warn 1, fail 0, skip 1, info 2)',
    '',
    'shop-a.html [own]',
    '  PASS  extract.found       1 product found',
    '  PASS  identity.key        GTIN present',
    '  SKIP  offer.availability  no offer',
    '  WARN  truth.match         price differs',
    '  INFO  tokens.answerAt     120 tokens before the price',
    '',
    'rival.html [competitor]',
    '  PASS  extract.found       1 product found',
    '  FAIL  truth.match         price differs',
    '',
    'site',
    '  PASS  site.identity       identity keys agree',
    '  INFO  site.pricePosition  1 own page compared with competitor prices',
    '',
  ].join('\n');
  assert.strictEqual(renderText(twoPageReport()), expected);
});

test('renderText adds the regressions block when there are regressions', () => {
  const base = twoPageReport();
  const withRegressions: AuditReport = {
    ...base,
    regressions: [
      { file: 'shop-a.html', id: 'truth.match', before: 'pass', after: 'warn' },
      { file: 'shop-a.html', id: 'tokens.visible', before: '100', after: '120' },
      { file: 'site', id: 'site.identity', before: 'pass', after: 'fail' },
    ],
  };
  const expected = [
    'product-graph audit: score 85/100 (pass 3, warn 1, fail 0, skip 1, info 2)',
    '',
    'shop-a.html [own]',
    '  PASS  extract.found       1 product found',
    '  PASS  identity.key        GTIN present',
    '  SKIP  offer.availability  no offer',
    '  WARN  truth.match         price differs',
    '  INFO  tokens.answerAt     120 tokens before the price',
    '',
    'rival.html [competitor]',
    '  PASS  extract.found       1 product found',
    '  FAIL  truth.match         price differs',
    '',
    'site',
    '  PASS  site.identity       identity keys agree',
    '  INFO  site.pricePosition  1 own page compared with competitor prices',
    '',
    'regressions',
    '  shop-a.html  truth.match  pass -> warn',
    '  shop-a.html  tokens.visible  100 -> 120',
    '  site  site.identity  pass -> fail',
    '',
  ].join('\n');
  assert.strictEqual(renderText(withRegressions), expected);
});

test('renderText ends with exactly one newline', () => {
  const text = renderText(twoPageReport());
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.endsWith('\n\n'));
});

// ---- renderJson ----

test('renderJson ends with exactly one newline and round-trips through JSON.parse', () => {
  const report = twoPageReport();
  const text = renderJson(report);
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.endsWith('\n\n'));
  assert.deepEqual(JSON.parse(text), report);
});

// ---- T59: fetched ----

const fetchedPage = (file: string, fetcher: 'plain' | 'firecrawl' | undefined, found: CheckStatus, role: 'own' | 'competitor' = 'own'): AuditPage =>
  ({ ...page(file, role, { 'extract.found': found }), ...(fetcher === undefined ? {} : { fetcher }) });

test('fetched lists plain then firecrawl with their product counts and the exact text line', () => {
  const report = buildReport([
    fetchedPage('a', 'firecrawl', 'pass'), fetchedPage('b', 'plain', 'pass'), fetchedPage('c', 'plain', 'fail', 'competitor'),
    fetchedPage('d', 'plain', 'pass', 'competitor'), fetchedPage('e', undefined, 'pass'),
  ], []);
  assert.deepEqual(report.fetched, [{ fetcher: 'plain', pages: 3, withProduct: 2 }, { fetcher: 'firecrawl', pages: 1, withProduct: 1 }]);
  assert.equal(renderText(report).split('\n\n')[1], 'fetched pages with a product: plain 2 of 3, firecrawl 1 of 1');
});

test('only firecrawl pages give no plain item, and 0 of N is printed', () => {
  const report = buildReport([fetchedPage('a', 'firecrawl', 'fail'), fetchedPage('b', 'firecrawl', 'warn')], []);
  assert.deepEqual(report.fetched, [{ fetcher: 'firecrawl', pages: 2, withProduct: 0 }]);
  assert.equal(renderText(report).split('\n\n')[1], 'fetched pages with a product: firecrawl 0 of 2');
});

test('no fetcher on any page leaves fetched out of the JSON and the text', () => {
  const report = buildReport([page('a.html', 'own', { 'extract.found': 'pass' })], []);
  assert.equal('fetched' in report, false);
  assert.doesNotMatch(renderText(report), /fetched/);
  assert.doesNotMatch(renderJson(report), /fetched|fetcher/);
});

test('withProduct counts the extract.found check only, not other passing checks', () => {
  const other = { ...page('a', 'own', { 'identity.key': 'pass', 'extract.found': 'fail' }), fetcher: 'plain' as const };
  assert.deepEqual(buildReport([other], []).fetched, [{ fetcher: 'plain', pages: 1, withProduct: 0 }]);
});
