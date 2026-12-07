import type { CaptureInput, Extractor, OfferRecord, ProductRecord } from '../types.ts';
import { validateProductRecord } from '../validate.ts';

// shortcut: AggregateOffer, HTML entity decoding and microdata are not handled; add when a real page needs them.

type Obj = { readonly [key: string]: unknown };

const SCRIPT_RE = /<script\b[^>]*\btype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json')[^>]*>([\s\S]*?)<\/script\s*>/gi;
const GTIN_KEYS = ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8'] as const;
const MAX_DESCRIPTION = 2000;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

function nameOf(v: unknown): string | null {
  return isObj(v) ? str(own(v, 'name')) : str(v);
}

function hasType(o: Obj, type: string): boolean {
  const t = own(o, '@type');
  return t === type || (Array.isArray(t) && t.includes(type));
}

function absUrl(v: unknown, base: string): string | null {
  const s = str(v);
  if (s === null) return null;
  try {
    const u = new URL(s, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function gtinOf(p: Obj): string | null {
  for (const k of GTIN_KEYS) {
    const raw = own(p, k);
    if (raw === undefined || raw === null) continue;
    const digits = String(raw).replace(/\D/g, '');
    return [8, 12, 13, 14].includes(digits.length) ? digits.padStart(14, '0') : null;
  }
  return null;
}

function categoryOf(v: unknown): readonly string[] {
  if (typeof v === 'string') return v.split('>').map((s) => s.trim()).filter((s) => s !== '');
  if (Array.isArray(v)) return v.map(str).filter((s): s is string => s !== null);
  return [];
}

function imagesOf(v: unknown, base: string): readonly string[] {
  const items = Array.isArray(v) ? v : [v];
  const urls = items
    .map((i) => absUrl(isObj(i) ? own(i, 'url') : i, base))
    .filter((u): u is string => u !== null);
  return [...new Set(urls)];
}

function priceOf(v: unknown): string | null {
  let s: string | null = null;
  if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
  else if (typeof v === 'string') {
    const t = v.trim();
    s = /^\d{1,3}(,\d{3})*(\.\d+)?$/.test(t) ? t.replace(/,/g, '') : t;
  }
  return s !== null && /^\d+(\.\d+)?$/.test(s) ? s : null;
}

function offerOf(o: Obj, base: string): OfferRecord | null {
  const price = priceOf(own(o, 'price'));
  const cur = own(o, 'priceCurrency');
  if (price === null || typeof cur !== 'string' || !/^[A-Z]{3}$/.test(cur)) return null;
  const avail = str(own(o, 'availability'));
  return {
    price,
    priceCurrency: cur,
    availability: avail === null ? null : avail.slice(avail.lastIndexOf('/') + 1) || null,
    seller: nameOf(own(o, 'seller')),
    url: absUrl(own(o, 'url'), base),
  };
}

function offersOf(v: unknown, base: string): readonly OfferRecord[] {
  const items = Array.isArray(v) ? v : [v];
  return items
    .filter((i): i is Obj => isObj(i) && hasType(i, 'Offer'))
    .map((i) => offerOf(i, base))
    .filter((o): o is OfferRecord => o !== null);
}

function productOf(p: Obj, input: CaptureInput): ProductRecord | null {
  const name = str(own(p, 'name'));
  if (name === null) return null;
  const desc = str(own(p, 'description'));
  return {
    name,
    description: desc === null ? null : desc.slice(0, MAX_DESCRIPTION),
    sku: str(own(p, 'sku')),
    gtin: gtinOf(p),
    mpn: str(own(p, 'mpn')),
    brand: nameOf(own(p, 'brand')),
    category: categoryOf(own(p, 'category')),
    images: imagesOf(own(p, 'image'), input.url),
    offers: offersOf(own(p, 'offers'), input.url),
    source: { url: input.url, capturedAt: input.capturedAt, extractor: 'jsonld' },
  };
}

function findProducts(node: unknown): readonly Obj[] {
  if (Array.isArray(node)) return node.flatMap(findProducts);
  if (!isObj(node)) return [];
  const here = hasType(node, 'Product') ? [node] : [];
  return [...here, ...findProducts(own(node, '@graph'))];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function documents(input: CaptureInput): readonly unknown[] {
  if (input.contentType === 'application/json') return [parseJson(input.body)];
  return [...input.body.matchAll(SCRIPT_RE)].map((m) => parseJson(m[1] ?? ''));
}

export const jsonLdExtractor: Extractor = {
  name: 'jsonld',
  extract(input) {
    return documents(input)
      .flatMap(findProducts)
      .map((p) => productOf(p, input))
      .filter((r): r is ProductRecord => r !== null)
      .map(validateProductRecord);
  },
};
