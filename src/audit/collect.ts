import { closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { captureLive, CaptureError, firecrawlConfigFromEnv } from '../capture/firecrawl.ts';
import type { Manifest, ManifestEntry } from '../bench/types.ts';
import type { CaptureInput } from '../types.ts';
import { ValidationError, validateCaptureInput } from '../validate.ts';
import { AuditInputError, checkManifest, inside, MAX_PAGE_BYTES, readBounded, readManifest } from './run.ts';

const MAX_LIST_BYTES = 1024 * 1024;
const MAX_LINES = 10_000;
const MAX_ENTRIES = 10_000;
const MAX_REASON = 200;
const DEFAULT_DELAY_MS = 2000;
const SHOPIFY = /cdn\.shopify\.com|myshopify\.com/i;
const CONTROL_CHARS = /[\x00-\x1f\x7f\p{Cf}\u2028\u2029\u0085]/u;
const PROBE_CAPTURED_AT = '2000-01-01T00:00:00.000Z';

type Fetch = (url: string) => Promise<CaptureInput>;
export interface CollectResult { added: number; kept: number; skipped: { line: number; reason: string }[] }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The page file name comes from a hash, never from the URL. */
const pageName = (url: string): string => `p-${createHash('sha256').update(url).digest('hex').slice(0, 12)}.html`;

function writeExclusive(path: string, body: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    writeSync(fd, body);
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
  renameSync(tmp, join(dir, 'audit.json'));
}

const isRegular = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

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

export async function collect(opts: { dir: string; list: string; fetchPage?: Fetch; delayMs?: number }): Promise<CollectResult> {
  mkdirSync(opts.dir, { recursive: true });
  const root = realpathSync(opts.dir);
  const lines = readBounded(opts.list, MAX_LIST_BYTES, 'list').split(/\r?\n/);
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
      seenUrls.add(url);
      if (entries.length >= MAX_ENTRIES) { skip(`manifest is full (${MAX_ENTRIES} entries)`); continue; }

      if (file !== undefined) {
        const page = localPage(root, file);
        if (typeof page === 'string') { skip(page); continue; }
        if (SHOPIFY.test(page.body)) { skip('looks like Shopify'); continue; }
        if (seenFiles.has(page.real)) { skip('file already in the manifest'); continue; }
        seenFiles.add(page.real);
        entries.push({ file, url, role: 'own' });
        continue;
      }

      const name = pageName(url);
      const path = join(root, name);
      if (seenFiles.has(path)) { skip('file already in the manifest'); continue; }
      if (isRegular(path)) { // resume: reuse, fetch nothing
        seenFiles.add(path);
        entries.push({ file: name, url, role: 'own' });
        continue;
      }
      if (fetched++ > 0 && delay > 0) await sleep(delay);
      fetchPage ??= (u) => captureLive(u, firecrawlConfigFromEnv());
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
      writeNew(root, name, page.body);
      seenFiles.add(path);
      entries.push({ file: name, url, role: 'own', capturedAt: page.capturedAt });
    }
  } finally {
    if (entries.length > kept.length) writeManifest(root, checkManifest({ pages: entries }));
  }
  return { added: entries.length - kept.length, kept: kept.length, skipped };
}
