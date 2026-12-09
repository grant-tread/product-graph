import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { AUDIT_DEFAULT_CAPTURED_AT, CHECKS } from '../bench/types.ts';
import type { AuditPage, AuditReport, CheckStatus, Expected, Manifest, ManifestEntry, SitePage } from '../bench/types.ts';
import { estTokens, visibleText } from '../bench/tokens.ts';
import { extractProducts } from '../extract/index.ts';
import { isPrice } from '../price.ts';
import type { CaptureInput } from '../types.ts';
import { validateCaptureInput } from '../validate.ts';
import { auditPage } from './checks.ts';
import { buildReport, diffBaseline } from './report.ts';
import { auditSite } from './site.ts';

export class AuditInputError extends Error {}

export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const MAX_BASELINE_BYTES = 64 * 1024 * 1024; // 10,000 pages x 11 checks stays well under this
const MAX_ENTRIES = 10_000;
const CONTROL_CHARS = /[\x00-\x1f\x7f\p{Cf}\u2028\u2029\u0085]/u; // incl. bidi overrides and line separators
const ENTRY_KEYS = new Set(['file', 'url', 'capturedAt', 'role', 'expected', 'fetcher']);
const STRING_EXPECTED_KEYS = ['name', 'brand', 'gtin', 'mpn', 'sku', 'priceCurrency', 'availability'];
const EXPECTED_KEYS = new Set([...STRING_EXPECTED_KEYS, 'price', 'variants']);
const STATUSES: ReadonlySet<unknown> = new Set<CheckStatus>(['pass', 'warn', 'fail', 'skip', 'info']);
const CHECK_IDS: ReadonlySet<unknown> = new Set(CHECKS.map((c) => c.id));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const quoted = (s: string): string => JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}...` : s);

function fail(message: string): never {
  throw new AuditInputError(message);
}

/**
 * The one file reader. Opens non-blocking (a FIFO cannot hang open), checks the open fd is a regular file
 * within max bytes, and reads at most that size + 1: a longer read means the file grew after the check.
 * Messages never include file content.
 */
export function readBounded(path: string, max: number, label: string, noFollow = false): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0));
  } catch {
    return fail(`${label} not found or unreadable`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) fail(`${label} is not a regular file`);
    if (st.size > max) fail(`${label} is larger than ${max} bytes`);
    const buf = Buffer.alloc(st.size + 1);
    let n = 0;
    for (let r = 1; r > 0 && n < buf.length; n += r) r = readSync(fd, buf, n, buf.length - n, null);
    if (n > st.size) fail(`${label} changed while being read`);
    return buf.toString('utf8', 0, n);
  } catch (e) {
    if (e instanceof AuditInputError) throw e;
    return fail(`${label} is unreadable`);
  } finally {
    closeSync(fd);
  }
}

function readJson(path: string, label: string, maxBytes: number): unknown {
  const text = readBounded(path, maxBytes, label);
  try {
    return JSON.parse(text);
  } catch {
    return fail(`${label} is not valid JSON`); // JSON.parse errors quote the content, so not echoed
  }
}

function checkExpected(value: unknown, where: string): Expected {
  if (!isObject(value)) return fail(`${where}.expected must be an object`);
  for (const k of Object.keys(value)) if (!EXPECTED_KEYS.has(k)) fail(`${where}.expected has unknown key ${quoted(k)}`);
  for (const k of STRING_EXPECTED_KEYS) {
    const v = value[k];
    if (v !== undefined && (typeof v !== 'string' || v === '')) fail(`${where}.expected.${k} must be a non-empty string`);
  }
  if (value.price !== undefined && !isPrice(value.price)) fail(`${where}.expected.price must be a decimal price`);
  const n = value.variants;
  if (n !== undefined && !(typeof n === 'number' && Number.isInteger(n) && n > 0)) {
    fail(`${where}.expected.variants must be a positive integer`);
  }
  return value as Expected;
}

function checkEntry(value: unknown, i: number): ManifestEntry {
  const where = `manifest.pages[${i}]`;
  if (!isObject(value)) return fail(`${where} must be an object`);
  for (const k of Object.keys(value)) if (!ENTRY_KEYS.has(k)) fail(`${where} has unknown key ${quoted(k)}`);
  const { file, role } = value;
  if (typeof file !== 'string' || file === '') return fail(`${where}.file must be a non-empty string`);
  if (CONTROL_CHARS.test(file)) return fail(`${where}.file contains control characters`);
  if (!file.endsWith('.html')) fail(`${where}.file must end in .html`);
  if (isAbsolute(file)) fail(`${where}.file must be relative`);
  if (role !== 'own' && role !== 'competitor') fail(`${where}.role must be "own" or "competitor"`);
  try {
    // Body is checked later; here only url and capturedAt matter.
    validateCaptureInput({ url: value.url, capturedAt: value.capturedAt === undefined ? AUDIT_DEFAULT_CAPTURED_AT : value.capturedAt, contentType: 'text/html', body: '' });
  } catch (e) {
    return fail(`${where}: ${(e as Error).message.split('\n')[0]}`);
  }
  if (value.expected !== undefined) checkExpected(value.expected, where);
  if ('fetcher' in value && value.fetcher !== 'plain' && value.fetcher !== 'firecrawl') fail(`${where}.fetcher must be "plain" or "firecrawl"`);
  return value as unknown as ManifestEntry;
}

export function readManifest(path: string): Manifest {
  return checkManifest(readJson(path, 'manifest', MAX_MANIFEST_BYTES));
}

export function checkManifest(raw: unknown): Manifest {
  if (!isObject(raw) || Object.keys(raw).some((k) => k !== 'pages')) return fail('manifest must be an object with only the key "pages"');
  const pages = raw.pages;
  if (!Array.isArray(pages) || pages.length < 1 || pages.length > MAX_ENTRIES) {
    return fail(`manifest.pages must be an array of 1-${MAX_ENTRIES} entries`);
  }
  const entries = pages.map(checkEntry);
  if (!entries.some((e) => e.role === 'own')) fail('manifest needs at least one page with role "own"');
  return { pages: entries };
}

function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return fail(`directory not found: ${quoted(dir)}`);
  }
}

export const inside = (root: string, real: string): boolean => real.startsWith(root.endsWith(sep) ? root : root + sep);

/** Resolve every page inside root (symlinks followed), size-check it and reject duplicates, without reading content. */
function resolvePages(root: string, entries: readonly ManifestEntry[]): string[] {
  const seen = new Set<string>();
  return entries.map((e) => {
    let real: string;
    let st;
    try {
      real = realpathSync(join(root, e.file));
      st = statSync(real);
    } catch {
      return fail(`page file not found: ${quoted(e.file)}`);
    }
    if (!inside(root, real)) fail(`page file is outside the directory: ${quoted(e.file)}`);
    if (!st.isFile()) fail(`page is not a regular file: ${quoted(e.file)}`);
    if (st.size > MAX_PAGE_BYTES) fail(`page is larger than ${MAX_PAGE_BYTES} bytes: ${quoted(e.file)}`);
    if (seen.has(real)) fail(`manifest lists the same page twice: ${quoted(e.file)}`);
    seen.add(real);
    return real;
  });
}

function checkStatusList(value: unknown, where: string): void {
  if (!Array.isArray(value) || value.length > CHECKS.length) fail(`baseline ${where} must be an array of at most ${CHECKS.length} checks`);
  for (const c of value as unknown[]) {
    if (!isObject(c) || !CHECK_IDS.has(c.id) || !STATUSES.has(c.status)) fail(`baseline ${where} has an invalid check`);
  }
}

function readBaseline(path: string): AuditReport {
  const raw = readJson(path, 'baseline', MAX_BASELINE_BYTES);
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.pages)) return fail('baseline must have version 1 and a pages array');
  if (raw.pages.length > MAX_ENTRIES) return fail(`baseline has more than ${MAX_ENTRIES} pages`);
  for (const p of raw.pages as unknown[]) {
    if (!isObject(p) || typeof p.file !== 'string') return fail('baseline page needs a string file');
    if (typeof p.visibleTokens !== 'number' || !Number.isInteger(p.visibleTokens) || p.visibleTokens < 0) {
      return fail('baseline page visibleTokens must be a non-negative integer');
    }
    checkStatusList(p.checks, 'page checks');
  }
  checkStatusList(raw.site, 'site');
  return raw as unknown as AuditReport;
}

export function runAudit(opts: { dir: string; manifest?: string; baseline?: string; minScore?: number }): { report: AuditReport; exitCode: 0 | 1 } {
  // Validate everything (manifest, baseline, every page's size) before any page is read or audited.
  const root = realDir(opts.dir);
  let manifestPath = opts.manifest;
  if (manifestPath === undefined) {
    manifestPath = join(root, 'audit.json');
    let real: string;
    try {
      real = realpathSync(manifestPath);
    } catch {
      return fail('manifest not found or unreadable');
    }
    if (!inside(root, real)) fail('manifest is outside the directory');
  }
  const manifest = readManifest(manifestPath);
  const baseline = opts.baseline === undefined ? undefined : readBaseline(opts.baseline);
  const paths = resolvePages(root, manifest.pages);

  // One page at a time: keep the AuditPage and the records, never the body.
  const pages: AuditPage[] = [];
  const sitePages: SitePage[] = [];
  manifest.pages.forEach((e, i) => {
    const body = readBounded(paths[i]!, MAX_PAGE_BYTES, `page ${quoted(e.file)}`, true);
    let input: CaptureInput;
    try {
      input = validateCaptureInput({
        url: e.url, capturedAt: e.capturedAt === undefined ? AUDIT_DEFAULT_CAPTURED_AT : e.capturedAt, contentType: 'text/html', body,
      });
    } catch (err) {
      return fail(`${quoted(e.file)}: ${(err as Error).message.split('\n')[0]}`);
    }
    pages.push({
      file: e.file, url: e.url, role: e.role,
      ...(e.fetcher === undefined ? {} : { fetcher: e.fetcher }),
      visibleTokens: estTokens(visibleText(input.body)),
      checks: auditPage(input, e.expected),
    });
    sitePages.push({ file: e.file, role: e.role, records: extractProducts(input) });
  });

  const site = auditSite(sitePages);
  const base = buildReport(pages, site);
  const report = baseline ? { ...base, regressions: diffBaseline(base, baseline) } : base;
  const failing = pages.some((p) => p.role === 'own' && p.checks.some((c) => c.status === 'fail'))
    || site.some((c) => c.status === 'fail');
  const low = opts.minScore !== undefined && report.score < opts.minScore;
  return { report, exitCode: failing || low || report.regressions.length > 0 ? 1 : 0 };
}
