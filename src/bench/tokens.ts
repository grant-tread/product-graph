import type { ProductRecord } from '../types.ts';
import { decodeEntities } from '../extract/normalize.ts';
import { comparePrice, isPrice } from '../price.ts';

// Elements whose whole content is hidden from a non-rendering reader.
// shortcut: nested <svg>/<template> of the same name end at the first close tag; fine for product pages.
const RAW = new Set(['script', 'style', 'template', 'svg']);
// Inline elements: their tags are removed with nothing, so `<span>59</span><sup>.99</sup>` reads `59.99`.
const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd',
  'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var',
]);
// `</name` followed by whitespace, `/` or `>`; one global search per element keeps the scan linear.
const CLOSE_RE: { readonly [name: string]: RegExp } = {
  script: /<\/script(?=[\s/>])/gi,
  style: /<\/style(?=[\s/>])/gi,
  template: /<\/template(?=[\s/>])/gi,
  svg: /<\/svg(?=[\s/>])/gi,
};
// Same rule as src/extract/jsonld.ts (not exported there).
const LD_TYPE_RE = /\stype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json(?![^\s>/]))/i;
const NUMBER_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
// European formats: `1.299,00`, `1 299,00`, `1.299`, `59,00`. Space means U+0020 only (visibleText collapses the rest).
const EURO_NUMBER_RE = /(?<!\d)(?:\d{1,3}(?:[. ]\d{3})+(?:,\d{1,2})?|\d+,\d{1,2})/g;
const DIGIT_RE = /[0-9]/;
const LETTER_OR_DIGIT_END_RE = /[\p{L}\p{N}]$/u;
/** ISO 4217 codes, fixed at load: a price glued to one (`USD59.00`) is still a standalone price. */
export const CURRENCY_CODES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));

interface Tag {
  readonly name: string;     // lower case
  readonly close: boolean;
  readonly attrs: string;    // text between the name and `>`
  readonly end: number;      // index after `>`, or html.length when unclosed
  readonly closed: boolean;  // a `>` was found
}

type Token =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tag'; readonly tag: Tag }
  // A hidden element; body is null when the open tag or the element is unclosed (it ran to the end).
  | { readonly kind: 'raw'; readonly tag: Tag; readonly body: string | null };

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isLetter = (c: string | undefined): boolean => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));

/** html[lt] is '<'. A tag is `<`, `</`, `<!` or `<?` then a letter, up to the next `>` outside a quoted value. */
function readTag(html: string, lt: number): Tag | null {
  const marker = html[lt + 1];
  const prefixed = marker === '/' || marker === '!' || marker === '?';
  let i = lt + (prefixed ? 2 : 1);
  if (!isLetter(html[i])) return null;
  const nameStart = i;
  while (i < html.length && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>') i++;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrStart = i;
  let quote = '';
  let prev = '';
  for (; i < html.length; i++) {
    const c = html[i]!;
    if (quote !== '') {
      if (c === quote) { quote = ''; prev = c; }
      continue;
    }
    if (c === '>') return { name, close: marker === '/', attrs: html.slice(attrStart, i), end: i + 1, closed: true };
    if ((c === '"' || c === "'") && prev === '=') quote = c;
    if (!isSpace(c)) prev = c;
  }
  return { name, close: marker === '/', attrs: html.slice(attrStart), end: html.length, closed: false };
}

/** Start and end (after `>`) of the close tag of `name` at or after `from`, or null. */
function findClose(html: string, name: string, from: number): { readonly start: number; readonly end: number } | null {
  const re = CLOSE_RE[name]!;
  re.lastIndex = from;
  const m = re.exec(html);
  if (m === null) return null;
  const gt = html.indexOf('>', m.index);
  return { start: m.index, end: gt === -1 ? html.length : gt + 1 };
}

function isWholeElement(html: string, tag: Tag): boolean {
  return tag.name === 'svg' && tag.closed && html[tag.end - 2] === '/';
}

/** One linear left-to-right pass. Comments yield nothing; unclosed comments run to the end. */
function* tokens(html: string): Generator<Token> {
  let pos = 0;
  let textStart = 0;
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      if (lt > textStart) yield { kind: 'text', text: html.slice(textStart, lt) };
      const close = html.indexOf('-->', lt + 4);
      pos = textStart = close === -1 ? html.length : close + 3;
      continue;
    }
    const tag = readTag(html, lt);
    if (tag === null) { pos = lt + 1; continue; }
    if (lt > textStart) yield { kind: 'text', text: html.slice(textStart, lt) };
    if (tag.close || !RAW.has(tag.name) || isWholeElement(html, tag)) {
      yield { kind: 'tag', tag };
      pos = textStart = tag.end;
      continue;
    }
    const close = tag.closed ? findClose(html, tag.name, tag.end) : null;
    yield { kind: 'raw', tag, body: close === null ? null : html.slice(tag.end, close.start) };
    pos = textStart = close === null ? html.length : close.end;
  }
  if (textStart < html.length) yield { kind: 'text', text: html.slice(textStart) };
}

export function estTokens(s: string): number {
  return Math.ceil(s.length / 4);
}

export function visibleText(html: string): string {
  const parts: string[] = [];
  for (const t of tokens(html)) {
    if (t.kind === 'text') parts.push(t.text);
    else if (t.kind === 'tag') parts.push(INLINE.has(t.tag.name) ? '' : ' ');
  }
  return decodeEntities(parts.join('')).replace(/\s+/g, ' ').trim();
}

export function jsonLdText(html: string): string {
  const blocks: string[] = [];
  for (const t of tokens(html)) {
    if (t.kind !== 'raw' || t.tag.name !== 'script') continue;
    if (t.body === null) break;
    if (LD_TYPE_RE.test(t.tag.attrs)) blocks.push(t.body.trim());
  }
  return blocks.join('\n');
}

const isEmpty = (v: unknown): boolean => v === null || (Array.isArray(v) && v.length === 0);
const compact = (o: { readonly [key: string]: unknown }): object =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => !isEmpty(v)));

export function productFile(records: readonly ProductRecord[]): string {
  return JSON.stringify(records.map((r) => compact({
    name: r.name, description: r.description, sku: r.sku, gtin: r.gtin, mpn: r.mpn, brand: r.brand,
    category: r.category, images: r.images,
    offers: r.offers.map((o) => compact({
      price: o.price, priceCurrency: o.priceCurrency, availability: o.availability, seller: o.seller, url: o.url,
    })),
    source: { url: r.source.url, capturedAt: r.source.capturedAt },
  })));
}

/** True when the code point ending just before `end` is a letter or digit. Reads at most 2 units. */
const alnumBefore = (text: string, end: number): boolean =>
  end > 0 && LETTER_OR_DIGIT_END_RE.test(text.slice(Math.max(0, end - 2), end));

/** True when `i` follows a capital ISO code that has no letter or digit in front of it. Reads at most 5 units. */
const codePrefixed = (text: string, i: number): boolean =>
  i >= 3 && CURRENCY_CODES.has(text.slice(i - 3, i)) && !alnumBefore(text, i - 3);

const isSeparator = (c: string | undefined): boolean => c === '.' || c === ',';

/** True when a number starting at `start` is glued to a word (`A59`); a capital ISO code in front does not count. */
const glued = (text: string, start: number): boolean => alnumBefore(text, start) && !codePrefixed(text, start);

/** A number is standalone unless glued to a word (`A59`) or part of a longer decimal (`59,95`, `1.299,00`). */
function isStandalone(text: string, start: number, end: number): boolean {
  const before = text[start - 1];
  if (glued(text, start)) return false;
  if (isSeparator(before) && DIGIT_RE.test(text[start - 2] ?? '')) return false;
  // The thousands branch can stop mid-run (`1,2345` matches `1,234`), so a digit right after also disqualifies.
  if (DIGIT_RE.test(text[end] ?? '')) return false;
  return !(isSeparator(text[end]) && DIGIT_RE.test(text[end + 1] ?? ''));
}

function firstStandalone(text: string, pattern: RegExp, price: string, normalize: (token: string) => string): number {
  const re = new RegExp(pattern.source, pattern.flags); // fresh lastIndex: no state between calls
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const end = m.index + m[0].length;
    if (isStandalone(text, m.index, end) && comparePrice(normalize(m[0]), price) === 0) return m.index;
    // A glued match (`PRTICR000 362,90`): its first digit run belongs to the word, rescan right after it.
    // Only a space after that run is a word boundary; after `,` or `.` (`EU42,5 129,95`) go on after the whole match.
    const run = /^\d+/.exec(m[0])![0].length;
    if (glued(text, m.index) && m[0][run] === ' ') re.lastIndex = m.index + run;
  }
  return -1;
}

export function priceIndex(text: string, price: string): number {
  if (!isPrice(price)) return -1;
  const plain = firstStandalone(text, NUMBER_RE, price, (t) => t.replaceAll(',', ''));
  const euro = firstStandalone(text, EURO_NUMBER_RE, price, (t) => t.replaceAll(/[. ]/g, '').replace(',', '.'));
  return plain < 0 ? euro : euro < 0 ? plain : Math.min(plain, euro);
}
