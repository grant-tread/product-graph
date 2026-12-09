import { CHECKS, STATUS_SCORE } from '../bench/types.ts';
import type { AuditPage, AuditReport, CheckId, CheckResult, CheckStatus, Regression } from '../bench/types.ts';

const STATUS_WIDTH = 4;
const ID_WIDTH = 18;
const FULL_SCORE = 100;
const TOKEN_REGRESSION_NUMERATOR = 11; // current > baseline * 11 / 10, kept in integers
const TOKEN_REGRESSION_DENOMINATOR = 10;

const WEIGHT: ReadonlyMap<CheckId, number> = new Map(CHECKS.map((spec) => [spec.id, spec.weight]));
const RANK: ReadonlyMap<string, number> = new Map([['fail', 0], ['warn', 1], ['pass', 2]]);

function weightOf(id: CheckId): number {
  return WEIGHT.get(id)!;
}

/** The D3 score value for a status, or undefined when the status is not scored (skip, info). */
function scoreOf(status: CheckStatus): number | undefined {
  return status === 'pass' || status === 'warn' || status === 'fail' ? STATUS_SCORE[status] : undefined;
}

export function buildReport(pages: readonly AuditPage[], site: readonly CheckResult[]): AuditReport {
  const results = [...pages.filter((page) => page.role === 'own').flatMap((page) => page.checks), ...site];
  const counts = { pass: 0, warn: 0, fail: 0, skip: 0, info: 0 };
  let weighted = 0;
  let total = 0;
  for (const result of results) {
    counts[result.status] += 1;
    const value = scoreOf(result.status);
    if (value === undefined) continue;
    const weight = weightOf(result.id);
    weighted += weight * value;
    total += weight;
  }
  // Every term is a multiple of 0.5, so this division rounds once and .5 cases are exact.
  const score = total === 0 ? FULL_SCORE : Math.round((FULL_SCORE * weighted) / total);
  const fetched = (['plain', 'firecrawl'] as const).flatMap((fetcher) => {
    const mine = pages.filter((page) => page.fetcher === fetcher);
    const withProduct = mine.filter((page) => page.checks.some((c) => c.id === 'extract.found' && c.status === 'pass')).length;
    return mine.length === 0 ? [] : [{ fetcher, pages: mine.length, withProduct }];
  });
  return { version: 1, score, counts, pages, site, ...(fetched.length === 0 ? {} : { fetched }), regressions: [] };
}

function checkRegressions(file: string, current: readonly CheckResult[], baseline: readonly CheckResult[]): Regression[] {
  const now = new Map(current.map((check) => [check.id, check.status]));
  const was = new Map(baseline.map((check) => [check.id, check.status]));
  return CHECKS.flatMap(({ id }): Regression[] => {
    const after = now.get(id);
    const before = was.get(id);
    if (after === undefined || before === undefined) return [];
    const rankAfter = RANK.get(after);
    const rankBefore = RANK.get(before);
    if (rankAfter === undefined || rankBefore === undefined || rankAfter >= rankBefore) return [];
    return [{ file, id, before, after }];
  });
}

export function diffBaseline(current: AuditReport, baseline: AuditReport): readonly Regression[] {
  const basePages = new Map(baseline.pages.map((page) => [page.file, page]));
  const regressions: Regression[] = [];
  for (const page of current.pages) {
    if (page.role !== 'own') continue;
    const base = basePages.get(page.file);
    if (base === undefined) continue;
    regressions.push(...checkRegressions(page.file, page.checks, base.checks));
    const tokensGrew = page.visibleTokens * TOKEN_REGRESSION_DENOMINATOR > base.visibleTokens * TOKEN_REGRESSION_NUMERATOR;
    if (tokensGrew) {
      regressions.push({ file: page.file, id: 'tokens.visible', before: String(base.visibleTokens), after: String(page.visibleTokens) });
    }
  }
  regressions.push(...checkRegressions('site', current.site, baseline.site));
  return regressions;
}

const checkLine = (check: CheckResult): string =>
  `  ${check.status.toUpperCase().padEnd(STATUS_WIDTH)}  ${check.id.padEnd(ID_WIDTH)}  ${check.message}`;

const regressionLine = (regression: Regression): string =>
  `  ${regression.file}  ${regression.id}  ${regression.before} -> ${regression.after}`;

export function renderText(report: AuditReport): string {
  const c = report.counts;
  const summary = `product-graph audit: score ${report.score}/100 (pass ${c.pass}, warn ${c.warn}, fail ${c.fail}, skip ${c.skip}, info ${c.info})`;
  const blocks = [summary];
  if (report.fetched !== undefined) {
    blocks.push(`fetched pages with a product: ${report.fetched.map((f) => `${f.fetcher} ${f.withProduct} of ${f.pages}`).join(', ')}`);
  }
  for (const page of report.pages) {
    blocks.push([`${page.file} [${page.role}]`, ...page.checks.map(checkLine)].join('\n'));
  }
  blocks.push(['site', ...report.site.map(checkLine)].join('\n'));
  if (report.regressions.length > 0) {
    blocks.push(['regressions', ...report.regressions.map(regressionLine)].join('\n'));
  }
  return `${blocks.join('\n\n')}\n`;
}

export function renderJson(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
