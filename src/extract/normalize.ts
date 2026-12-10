// Shared value-cleaning helpers for extractors. Pure, never throw, linear time.

export type Obj = { readonly [key: string]: unknown };

export const MAX_DESCRIPTION = 2000;

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

export function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

// Identifier text: a string as `str`, or a whole non-negative number (exact digits); anything else is dropped.
export function idText(v: unknown): string | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
  return str(v);
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};
// Digit runs are bounded so one match stays O(1); longer runs are never valid code points anyway.
const ENTITY_RE = /&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,8})|([a-zA-Z]+));/g;

function codePointText(cp: number, original: string): string {
  const valid = cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
  return valid ? String.fromCodePoint(cp) : original;
}

export function decodeEntities(s: string): string {
  return s.replace(ENTITY_RE, (m, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (dec !== undefined) return codePointText(Number.parseInt(dec, 10), m);
    if (hex !== undefined) return codePointText(Number.parseInt(hex, 16), m);
    return Object.hasOwn(NAMED_ENTITIES, name!) ? NAMED_ENTITIES[name!]! : m;
  });
}

export function htmlText(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = decodeEntities(v).replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}

export function absUrl(v: unknown, base: string): string | null {
  const s = str(v);
  if (s === null) return null;
  try {
    const u = new URL(s, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

export function gtinFrom(raw: unknown): string | null {
  const s = idText(raw);
  if (s === null) return null;
  const digits = s.replace(/\D/g, '');
  return [8, 12, 13, 14].includes(digits.length) ? digits.padStart(14, '0') : null;
}

export function priceOf(v: unknown): string | null {
  let s: string | null = null;
  if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
  else if (typeof v === 'string') {
    const t = v.trim();
    s = /^\d{1,3}(,\d{3})*(\.\d+)?$/.test(t) ? t.replace(/,/g, '') : t;
  }
  return s !== null && /^\d+(\.\d+)?$/.test(s) ? s : null;
}

export function currencyOf(v: unknown): string | null {
  const s = str(v);
  if (s === null) return null;
  const u = s.toUpperCase();
  return /^[A-Z]{3}$/.test(u) ? u : null;
}

const AVAILABILITY = new Map<string, string>(
  ['InStock', 'OutOfStock', 'PreOrder', 'BackOrder', 'Discontinued', 'LimitedAvailability', 'OnlineOnly', 'InStoreOnly', 'SoldOut', 'PreSale', 'MadeToOrder', 'Reserved']
    .map((n) => [n.toLowerCase(), n] as const),
);
AVAILABILITY.set('oos', 'OutOfStock');
AVAILABILITY.set('availablefororder', 'BackOrder');

export function availabilityOf(v: unknown): string | null {
  const s = str(v);
  if (s === null) return null;
  const key = s.slice(s.lastIndexOf('/') + 1).replace(/[\s_-]/g, '').toLowerCase();
  return AVAILABILITY.get(key) ?? null;
}

export function categoryOf(v: unknown): readonly string[] {
  if (typeof v === 'string') return v.split('>').map((s) => s.trim()).filter((s) => s !== '');
  if (Array.isArray(v)) return v.map(str).filter((s): s is string => s !== null);
  return [];
}

export function clipDescription(s: string | null): string | null {
  return s === null ? null : s.slice(0, MAX_DESCRIPTION);
}
