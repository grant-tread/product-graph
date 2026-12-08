import { chmodSync, closeSync, constants, fstatSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { CHECKS } from '../bench/types.ts';
import { AuditInputError, runAudit } from './run.ts';

type Verdict = 'real' | 'not-real' | null;
interface Entry { file: string; id: string; message: string; verdict: Verdict; note?: string }
interface Finding { file: string; id: string; message: string }

export interface ReviewTally {
  pages: number;
  pagesWithFindings: number;
  findings: number;
  reviewed: number;
  unreviewed: number;
  stale: number;
  confirmedPages: number;
  possiblePages: number;
  barPercent: number;
  minPages: number;
  verdict: 'pass' | 'stop' | 'open';
  byCheck: { id: string; findings: number; real: number; notReal: number; unreviewed: number }[];
}

const MAX_REVIEW_BYTES = 16 * 1024 * 1024;
const MAX_NOTE_CHARS = 2000;
const BAR_PERCENT = 30;
const MIN_PAGES = 50;
const ENTRY_KEYS = new Set(['file', 'id', 'message', 'verdict', 'note']);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const quoted = (s: string): string => JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}...` : s);
const keyOf = (f: Finding): string => JSON.stringify([f.file, f.id, f.message]);

function fail(message: string): never {
  throw new AuditInputError(message);
}

/** Reads the review file; undefined when it does not exist. Messages never include file content. */
function readReviewText(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); // non-blocking: a FIFO cannot hang open
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return fail('review file is unreadable');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) fail('review file is not a regular file');
    if (st.size > MAX_REVIEW_BYTES) fail(`review file is larger than ${MAX_REVIEW_BYTES} bytes`);
    const buf = Buffer.alloc(st.size + 1);
    let n = 0;
    for (let r = 1; r > 0 && n < buf.length; n += r) r = readSync(fd, buf, n, buf.length - n, null);
    if (n > st.size) fail('review file changed while being read');
    return buf.toString('utf8', 0, n);
  } catch (e) {
    if (e instanceof AuditInputError) throw e;
    return fail('review file is unreadable');
  } finally {
    closeSync(fd);
  }
}

function checkEntry(value: unknown, i: number): Entry {
  const where = `review.findings[${i}]`;
  if (!isObject(value)) return fail(`${where} must be an object`);
  for (const k of Object.keys(value)) if (!ENTRY_KEYS.has(k)) fail(`${where} has unknown key ${quoted(k)}`);
  for (const k of ['file', 'id', 'message'] as const) {
    if (typeof value[k] !== 'string') fail(`${where}.${k} must be a string`);
  }
  const v = value.verdict;
  if (v !== 'real' && v !== 'not-real' && v !== null) fail(`${where}.verdict must be "real", "not-real" or null`);
  const note = value.note;
  if (note !== undefined && (typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) {
    fail(`${where}.note must be a string of at most ${MAX_NOTE_CHARS} characters`);
  }
  return value as unknown as Entry;
}

function readEntries(path: string): Entry[] {
  const text = readReviewText(path);
  if (text === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('review file is not valid JSON'); // JSON.parse errors quote the content, so not echoed
  }
  if (!isObject(raw) || Object.keys(raw).some((k) => k !== 'version' && k !== 'findings')) {
    return fail('review file must be an object with only the keys "version" and "findings"');
  }
  if (raw.version !== 1) fail('review file version must be 1');
  if (!Array.isArray(raw.findings)) fail('review file findings must be an array');
  return (raw.findings as unknown[]).map(checkEntry);
}

/** Fail checks of own pages, in manifest then CHECKS order. Site checks are not findings. */
function currentFindings(dir: string): { pages: number; findings: Finding[] } {
  const own = runAudit({ dir }).report.pages.filter((p) => p.role === 'own');
  const order = new Map(CHECKS.map((c, i) => [c.id as string, i]));
  const findings = own.flatMap((p) =>
    p.checks
      .filter((c) => c.status === 'fail')
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      .map((c) => ({ file: p.file, id: c.id as string, message: c.message })));
  return { pages: own.length, findings };
}

function writeAtomic(path: string, text: string): void {
  const tmp = join(dirname(path), `.review-${randomBytes(6).toString('hex')}.tmp`);
  let created = false;
  try {
    let mode: number | undefined;
    try { mode = statSync(path).mode & 0o777; } catch { /* new file: default mode */ }
    const fd = openSync(tmp, 'wx');
    created = true;
    try { writeSync(fd, text); } finally { closeSync(fd); }
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch {
    if (created) try { unlinkSync(tmp); } catch { /* already gone */ }
    fail('review file could not be written');
  }
}

export function review(opts: { dir: string; reviewFile?: string; write?: boolean }): ReviewTally {
  const reviewPath = opts.reviewFile ?? join(opts.dir, 'review.json');
  const { pages, findings } = currentFindings(opts.dir);
  const entries = readEntries(reviewPath);

  // Per key the first entry with a verdict decides; when none has one, the first entry.
  const byKey = new Map<string, Entry>();
  for (const e of entries) {
    const k = keyOf(e);
    const have = byKey.get(k);
    if (have === undefined || (have.verdict === null && e.verdict !== null)) byKey.set(k, e);
  }
  const current = new Set(findings.map(keyOf));
  const stale = entries.filter((e) => !current.has(keyOf(e)));
  const verdictOf = (f: Finding): Verdict => byKey.get(keyOf(f))?.verdict ?? null;

  if (opts.write) {
    const out: Entry[] = findings.map((f) => {
      const old = byKey.get(keyOf(f));
      return { ...f, verdict: old?.verdict ?? null, note: old?.note ?? '' };
    });
    const staleKeys = new Set(stale.map(keyOf));
    for (const k of staleKeys) {
      const e = byKey.get(k)!;
      if (e.verdict !== null) out.push({ ...e, note: e.note ?? '' });
    }
    writeAtomic(reviewPath, `${JSON.stringify({ version: 1, findings: out }, null, 2)}\n`);
  }

  const confirmed = new Set<string>();
  const unreviewedPages = new Set<string>();
  const withFindings = new Set<string>();
  const checks = new Map<string, { id: string; findings: number; real: number; notReal: number; unreviewed: number }>();
  for (const f of findings) {
    const v = verdictOf(f);
    withFindings.add(f.file);
    if (v === 'real') confirmed.add(f.file);
    if (v === null) unreviewedPages.add(f.file);
    const row = checks.get(f.id) ?? { id: f.id, findings: 0, real: 0, notReal: 0, unreviewed: 0 };
    row.findings += 1;
    if (v === 'real') row.real += 1;
    else if (v === 'not-real') row.notReal += 1;
    else row.unreviewed += 1;
    checks.set(f.id, row);
  }
  const possible = new Set([...confirmed, ...unreviewedPages]).size;
  const unreviewed = findings.filter((f) => verdictOf(f) === null).length;
  const verdict = confirmed.size * 100 >= BAR_PERCENT * pages ? 'pass'
    : possible * 100 < BAR_PERCENT * pages ? 'stop' : 'open';
  return {
    pages,
    pagesWithFindings: withFindings.size,
    findings: findings.length,
    reviewed: findings.length - unreviewed,
    unreviewed,
    stale: stale.length,
    confirmedPages: confirmed.size,
    possiblePages: possible,
    barPercent: BAR_PERCENT,
    minPages: MIN_PAGES,
    verdict,
    byCheck: CHECKS.flatMap((c) => checks.get(c.id) ?? []),
  };
}

export function renderReviewText(t: ReviewTally): string {
  const pct = (n: number): string => (t.pages === 0 ? '0.0' : ((n * 100) / t.pages).toFixed(1));
  const lines = [
    `${t.pages} pages, ${t.pagesWithFindings} with findings; ${t.findings} findings: ${t.reviewed} reviewed, ${t.unreviewed} unreviewed, ${t.stale} stale`,
    `verdict: ${t.verdict} (confirmed ${t.confirmedPages} of ${t.pages} pages = ${pct(t.confirmedPages)}%, possible ${t.possiblePages} = ${pct(t.possiblePages)}%, bar ${t.barPercent}%)`,
  ];
  if (t.pages < t.minPages) lines.push(`note: only ${t.pages} pages; the kill test needs at least ${t.minPages}`);
  lines.push('check               findings  real  not-real  unreviewed');
  for (const r of t.byCheck) {
    lines.push(`${r.id.padEnd(18)}  ${String(r.findings).padStart(8)}  ${String(r.real).padStart(4)}  ${String(r.notReal).padStart(8)}  ${String(r.unreviewed).padStart(10)}`);
  }
  return `${lines.join('\n')}\n`;
}
