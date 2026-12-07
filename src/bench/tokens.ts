import type { ProductRecord } from '../types.ts';
import { decodeEntities } from '../extract/normalize.ts';
import { comparePrice, isPrice } from '../price.ts';

// One left-to-right scan so a comment marker inside a script (or a script tag inside a comment) is handled
// the way a browser tokenizer would. Unclosed comments and elements run to the end of the input.
// shortcut: nested <svg>/<template> of the same name end at the first close tag; fine for product pages.
const HIDDEN_RE = /<!--[\s\S]*?(?:-->|$)|<(script|style|template|svg)(?=[\s/>]|$)[\s\S]*?(?:<\/\1\s*>|$)/gi;
const TAG_RE = /<[!?/]?[a-zA-Z][^>]*>/g;
const SCRIPT_RE = /<script(?=[\s/>])([^>]*)>([\s\S]*?)<\/script\s*>/gi;
// Same rule as src/extract/jsonld.ts (not exported there).
const LD_TYPE_RE = /\stype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json(?![^\s>/]))/i;
const NUMBER_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;

export function estTokens(s: string): number {
  return Math.ceil(s.length / 4);
}

export function visibleText(html: string): string {
  const stripped = html.replace(HIDDEN_RE, '').replace(TAG_RE, ' ');
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim();
}

export function jsonLdText(html: string): string {
  return [...html.matchAll(SCRIPT_RE)]
    .filter((m) => LD_TYPE_RE.test(m[1]!))
    .map((m) => m[2]!.trim())
    .join('\n');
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

export function priceIndex(text: string, price: string): number {
  if (!isPrice(price)) return -1;
  for (const m of text.matchAll(NUMBER_RE)) {
    if (comparePrice(m[0].replaceAll(',', ''), price) === 0) return m.index;
  }
  return -1;
}
