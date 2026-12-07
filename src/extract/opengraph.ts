import type { CaptureInput, Extractor, OfferRecord, ProductRecord } from '../types.ts';
import { validateProductRecord } from '../validate.ts';
import {
  absUrl, availabilityOf, categoryOf, clipDescription, currencyOf, gtinFrom, htmlText, priceOf,
} from './normalize.ts';

const MAX_META = 500;
const MAX_IMAGES = 50;
const MAX_VALUE = 10_000;
const SKIPPED = ['script', 'style', 'template'] as const;
const PRODUCT_TYPES = new Set(['product', 'og:product', 'product.item']);
const IMAGE_KEYS = new Set(['og:image', 'og:image:secure_url', 'og:image:url']);

const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isDelim = (c: string): boolean => isSpace(c) || c === '>' || c === '/' || c === '';

type Meta = { readonly key: string; readonly content: string };

/** Index just past `name` (lowercase) when a tag with that name starts at `i` (after '<'), else -1. */
function tagNameAt(s: string, i: number, name: string): number {
  const end = i + name.length;
  return s.slice(i, end).toLowerCase() === name && isDelim(s.charAt(end)) ? end : -1;
}

function parseAttrs(s: string, from: number): { attrs: Map<string, string>; end: number } | null {
  const attrs = new Map<string, string>();
  let p = from;
  const n = s.length;
  for (;;) {
    while (p < n && (isSpace(s.charAt(p)) || s.charAt(p) === '/')) p++;
    if (p >= n) return null;
    if (s.charAt(p) === '>') return { attrs, end: p + 1 };
    const ns = p;
    while (p < n && !isDelim(s.charAt(p)) && s.charAt(p) !== '=') p++;
    const name = s.slice(ns, p).toLowerCase();
    if (p === ns) p++; // stray '='
    while (p < n && isSpace(s.charAt(p))) p++;
    if (s.charAt(p) !== '=') continue;
    p++;
    while (p < n && isSpace(s.charAt(p))) p++;
    const q = s.charAt(p);
    let value: string;
    if (q === '"' || q === "'") {
      const e = s.indexOf(q, p + 1);
      if (e === -1) return null;
      value = s.slice(p + 1, e);
      p = e + 1;
    } else {
      const vs = p;
      while (p < n && !isSpace(s.charAt(p)) && s.charAt(p) !== '>') p++;
      value = s.slice(vs, p);
    }
    if (name !== '' && !attrs.has(name)) attrs.set(name, value.slice(0, MAX_VALUE));
  }
}

/** Linear single-pass scan; each step advances the cursor, so no input is rescanned. */
function readMetas(s: string): readonly Meta[] {
  const metas: Meta[] = [];
  let i = s.indexOf('<');
  while (i !== -1 && metas.length < MAX_META) {
    if (s.startsWith('<!--', i)) {
      const e = s.indexOf('-->', i + 4);
      if (e === -1) break;
      i = s.indexOf('<', e + 3);
      continue;
    }
    const skipped = SKIPPED.find((n) => tagNameAt(s, i + 1, n) !== -1);
    if (skipped !== undefined) {
      let j = s.indexOf('</', i + 1);
      while (j !== -1 && tagNameAt(s, j + 2, skipped) === -1) j = s.indexOf('</', j + 2);
      if (j === -1) break;
      i = s.indexOf('<', j + 2);
      continue;
    }
    const nameEnd = tagNameAt(s, i + 1, 'meta');
    if (nameEnd === -1) {
      i = s.indexOf('<', i + 1);
      continue;
    }
    const parsed = parseAttrs(s, nameEnd);
    if (parsed === null) break; // unterminated tag swallows the rest of the document
    const key = (parsed.attrs.get('property') ?? parsed.attrs.get('name'))?.trim().toLowerCase();
    const content = parsed.attrs.get('content');
    if (key && content !== undefined) metas.push({ key, content });
    i = s.indexOf('<', parsed.end);
  }
  return metas;
}

function extract(input: CaptureInput): readonly ProductRecord[] {
  if (input.contentType !== 'text/html') return [];
  const first = new Map<string, string>();
  const rawImages: string[] = [];
  for (const { key, content } of readMetas(input.body)) {
    const v = htmlText(content);
    if (v === null) continue;
    if (IMAGE_KEYS.has(key) && rawImages.length < MAX_IMAGES) rawImages.push(v);
    if (!first.has(key)) first.set(key, v);
  }
  const get = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = first.get(k);
      if (v !== undefined) return v;
    }
    return null;
  };
  const priceRaw = get('product:price:amount', 'og:price:amount');
  if (!PRODUCT_TYPES.has((get('og:type') ?? '').toLowerCase()) && priceRaw === null) return [];

  const price = priceOf(priceRaw);
  const cur = currencyOf(get('product:price:currency', 'og:price:currency'));
  const offers: OfferRecord[] = price !== null && cur !== null
    ? [{
      price,
      priceCurrency: cur,
      availability: availabilityOf(get('product:availability', 'og:availability')),
      seller: get('og:site_name'),
      url: absUrl(get('og:url'), input.url),
    }]
    : [];
  const images = [...new Set(rawImages.map((u) => absUrl(u, input.url)).filter((u): u is string => u !== null))];
  const record: ProductRecord = {
    name: get('og:title') ?? '',
    description: clipDescription(get('og:description')),
    sku: get('product:retailer_item_id'),
    gtin: gtinFrom(get('product:gtin', 'product:ean', 'product:upc')),
    mpn: get('product:mfr_part_no'),
    brand: get('product:brand'),
    category: categoryOf(get('product:category')),
    images,
    offers,
    source: { url: input.url, capturedAt: input.capturedAt, extractor: 'opengraph' },
  };
  try {
    return [validateProductRecord(record)];
  } catch {
    return [];
  }
}

export const openGraphExtractor: Extractor = {
  name: 'opengraph',
  extract: (input) => {
    try {
      return extract(input);
    } catch {
      return [];
    }
  },
};
