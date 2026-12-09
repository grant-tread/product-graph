import { closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { captureLive, CaptureError, firecrawlConfigFromEnv } from '../capture/firecrawl.ts';
import { fetchPlain } from '../capture/plain.ts';
import type { Manifest, ManifestEntry } from '../bench/types.ts';
import type { CaptureInput } from '../types.ts';
import { ValidationError, validateCaptureInput } from '../validate.ts';
import { AuditInputError, checkManifest, inside, MAX_MANIFEST_BYTES, MAX_PAGE_BYTES, readBounded, readManifest } from './run.ts';

const MAX_LIST_BYTES = 1024 * 1024;
const MAX_LINES = 10_000;
const MAX_ENTRIES = 10_000;
const MAX_REASON = 200;
const DEFAULT_DELAY_MS = 2000;
const SHOPIFY = /cdn\.shopify\.com|myshopify\.com/i;
const CONTROL_CHARS = /[\x00-\x1f\x7f\p{Cf}\u2028\u2029\u0085]/u;
const PROBE_CAPTURED_AT = '2000-01-01T00:00:00.000Z';

type Fetch = (url: string) => Promise<CaptureInput>;
type Fetcher = 'plain' | 'firecrawl';
export interface CollectResult { added: number; kept: number; skipped: { line: number; reason: string }[] }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The page file name comes from a hash, never from the URL. */
const pageName = (url: string): string => `p-${createHash('sha256').update(url).digest('hex').slice(0, 12)}.html`;

/** Create path (wx) and write all of body; a failure after the create removes the partial file. */
function writeExclusive(path: string, body: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    writeFileSync(fd, body);
  } catch (e) {
    unlinkSync(path);
    throw e;
  } finally {
    closeSync(fd);
  }
}

/** Write to a temp name with wx, then link to dest: link fails if dest exists, so nothing is overwritten. */
function writeNew(dir: string, dest: string, body: string): void {
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  writeExclusive(tmp, body);
  try {
    linkSync(tmp, join(dir, dest));
  } finally {
    unlinkSync(tmp);
  }
}

function writeManifest(dir: string, manifest: Manifest): void {
  const tmp = join(dir, `.audit.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeExclusive(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
  try {
    renameSync(tmp, join(dir, 'audit.json'));
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}

/** lstat, so a symlink is never "regular"; undefined when nothing is there. */
const lstatOrNone = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

/** Bytes of the manifest as writeManifest serializes it, kept incrementally (one entry at a time). */
const entryBytes = (e: ManifestEntry): number => 4 + Buffer.byteLength(JSON.stringify(e, null, 2).replaceAll('\n', '\n    '));
const MANIFEST_FRAME_BYTES = Buffer.byteLength(`${JSON.stringify({ pages: [0] }, null, 2)}\n`) - 5;
const manifestBytes = (entries: readonly ManifestEntry[]): number =>
  MANIFEST_FRAME_BYTES + entries.reduce((n, e) => n + entryBytes(e), 0) + 2 * Math.max(0, entries.length - 1);

function existingManifest(root: string): ManifestEntry[] {
  const path = join(root, 'audit.json');
  try {
    lstatSync(path);
  } catch {
    return [];
  }
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new AuditInputError('manifest not found or unreadable');
  }
  if (!inside(root, real)) throw new AuditInputError('manifest is outside the directory');
  return [...readManifest(real).pages];
}

/** Resolve a FILE column to a real path inside root and read it, or return the skip reason. */
function localPage(root: string, file: string): { real: string; body: string } | string {
  if (CONTROL_CHARS.test(file) || !file.endsWith('.html') || isAbsolute(file)) return 'file name is not a relative .html name';
  let real: string;
  try {
    real = realpathSync(join(root, file));
  } catch {
    return 'file not found';
  }
  if (!inside(root, real)) return 'file is outside the directory';
  try {
    return { real, body: readBounded(real, MAX_PAGE_BYTES, 'file', true) };
  } catch (e) {
    if (e instanceof AuditInputError) return e.message.slice(0, MAX_REASON);
    throw e;
  }
}

/** Built once, at the first URL-only line; a bad Firecrawl environment stops the run (the message names no secret). */
function defaultFetcher(fetcher: Fetcher): Fetch {
  if (fetcher === 'plain') return (u) => fetchPlain(u);
  let cfg;
  try {
    cfg = firecrawlConfigFromEnv();
  } catch (e) {
    throw new AuditInputError(e instanceof CaptureError ? e.message : 'firecrawl configuration is invalid');
  }
  return (u) => captureLive(u, cfg);
}

export async function collect(opts: { dir: string; list: string; fetchPage?: Fetch; fetcher?: Fetcher; delayMs?: number }): Promise<CollectResult> {
  mkdirSync(opts.dir, { recursive: true });
  const root = realpathSync(opts.dir);
  const lines = readBounded(opts.list, MAX_LIST_BYTES, 'list').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop(); // the text after the final newline is not a line
  if (lines.length > MAX_LINES) throw new AuditInputError(`list has more than ${MAX_LINES} lines`);

  const kept = existingManifest(root);
  const entries: ManifestEntry[] = [...kept];
  const seenUrls = new Set(kept.map((e) => e.url));
  const seenFiles = new Set<string>();
  for (const e of kept) {
    try {
      seenFiles.add(realpathSync(join(root, e.file)));
    } catch { /* a missing kept file is runAudit's problem */ }
  }
  const skipped: { line: number; reason: string }[] = [];
  let fetchPage = opts.fetchPage;
  let size = manifestBytes(kept);
  const delay = opts.delayMs ?? DEFAULT_DELAY_MS;
  let fetched = 0;

  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.trim() === '' || line.startsWith('#')) continue;
      const skip = (reason: string): void => { skipped.push({ line: i + 1, reason: reason.slice(0, MAX_REASON) }); };
      const parts = line.split('\t');
      const url = parts[0]!.trim();
      const file = parts.length === 2 ? parts[1]!.trim() : undefined;
      if (parts.length > 2 || url === '' || CONTROL_CHARS.test(url) || file === '') { skip('malformed line'); continue; }
      try {
        validateCaptureInput({ url, capturedAt: PROBE_CAPTURED_AT, contentType: 'text/html', body: '' });
      } catch {
        skip('invalid URL'); continue;
      }
      if (seenUrls.has(url)) { skip('duplicate URL'); continue; }
      const parsed = new URL(url);
      if (parsed.username !== '' || parsed.password !== '') { skip('url has credentials'); continue; }
      seenUrls.add(url);
      if (entries.length >= MAX_ENTRIES) { skip(`manifest is full (${MAX_ENTRIES} entries)`); continue; }
      /** Add an entry unless it would push the written manifest past what runAudit can read. */
      const add = (entry: ManifestEntry): boolean => {
        const next = size + entryBytes(entry) + (entries.length > 0 ? 2 : 0);
        if (next > MAX_MANIFEST_BYTES) { skip('manifest full (1 MiB)'); return false; }
        size = next;
        entries.push(entry);
        return true;
      };

      if (file !== undefined) {
        const page = localPage(root, file);
        if (typeof page === 'string') { skip(page); continue; }
        if (SHOPIFY.test(page.body)) { skip('looks like Shopify'); continue; }
        if (seenFiles.has(page.real)) { skip('file already in the manifest'); continue; }
        if (add({ file, url, role: 'own' })) seenFiles.add(page.real);
        continue;
      }

      const name = pageName(url);
      const path = join(root, name);
      const there = lstatOrNone(path);
      if (there !== undefined) { // resume: reuse after the same checks as a FILE line, fetch nothing
        if (!there.isFile()) { skip('saved page is not a regular file'); continue; }
        const page = localPage(root, name);
        if (typeof page === 'string') { skip(page); continue; }
        if (SHOPIFY.test(page.body)) { skip('looks like Shopify'); continue; }
        if (seenFiles.has(page.real)) { skip('file already in the manifest'); continue; }
        if (add({ file: name, url, role: 'own' })) seenFiles.add(page.real);
        continue;
      }
      fetchPage ??= defaultFetcher(opts.fetcher ?? 'plain');
      if (fetched++ > 0 && delay > 0) await sleep(delay);
      let page: CaptureInput;
      try {
        page = validateCaptureInput(await fetchPage(url));
      } catch (e) {
        if (e instanceof CaptureError) { skip(e.message); continue; }
        if (e instanceof ValidationError) { skip('fetch returned an invalid page'); continue; }
        throw e;
      }
      if (page.contentType !== 'text/html') { skip('fetch returned a non-HTML page'); continue; }
      if (Buffer.byteLength(page.body) > MAX_PAGE_BYTES) { skip(`page is larger than ${MAX_PAGE_BYTES} bytes`); continue; }
      if (SHOPIFY.test(page.body)) { skip('looks like Shopify'); continue; }
      const entry = { file: name, url, role: 'own', capturedAt: page.capturedAt, fetcher: opts.fetcher ?? 'plain' } as const;
      if (size + entryBytes(entry) + (entries.length > 0 ? 2 : 0) > MAX_MANIFEST_BYTES) { skip('manifest full (1 MiB)'); continue; }
      writeNew(root, name, page.body);
      seenFiles.add(path);
      add(entry);
    }
  } finally {
    if (entries.length > kept.length) writeManifest(root, checkManifest({ pages: entries }));
  }
  return { added: entries.length - kept.length, kept: kept.length, skipped };
}
