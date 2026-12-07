import { createHash } from 'node:crypto';
import type { ProductLink, ProductRecord } from '../types.ts';

export function slug(text: string): string {
  const s = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  return s === '' ? `h${hash16(text)}` : s; // never empty, so distinct inputs cannot collapse to ''
}

export function hash16(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

const DROPPED_PARAMS = new Set(['gclid', 'fbclid', 'ref']);

export function canonicalUrl(url: string): string {
  const u = new URL(url); // host is lowercased by URL
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (key.startsWith('utm_') || DROPPED_PARAMS.has(key)) u.searchParams.delete(key);
  }
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
  return u.href;
}

export function productId(record: ProductRecord): string {
  const canonical = canonicalUrl(record.source.url);
  if (record.gtin) return `product:gtin:${record.gtin}`;
  if (record.brand && record.mpn) return `product:mpn:${slug(record.brand)}:${slug(record.mpn)}`;
  if (record.sku) return `product:sku:${new URL(canonical).hostname}:${slug(record.sku)}`;
  return `product:url:${hash16(canonical)}`;
}

const JUNK_MPNS = new Set(['n-a', 'na', 'none', 'null', 'unknown', 'tbd', 'tba', 'not-applicable', 'does-not-apply', '0', '000']);

export function isJunkMpn(mpn: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(mpn)) return true; // slug() would fall back to a hash and pass the length rule
  const s = slug(mpn);
  return s.length < 3 || JUNK_MPNS.has(s);
}

/** Links from each weaker key to the record's primary id (rank gtin > brand+mpn > sku). */
export function identityLinks(record: ProductRecord): readonly ProductLink[] {
  const target = productId(record);
  const m = record.brand && record.mpn && !isJunkMpn(record.mpn) ? `product:mpn:${slug(record.brand)}:${slug(record.mpn)}` : null;
  if (!record.gtin && record.brand && record.mpn && m === null) return []; // primary is the junk m id
  const s = record.sku ? `product:sku:${new URL(canonicalUrl(record.source.url)).hostname}:${slug(record.sku)}` : null;
  return [m, s].flatMap((alias) => (alias !== null && alias !== target ? [{ alias, target }] : []));
}
