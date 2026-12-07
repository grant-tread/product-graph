import type { CheckResult, SitePage } from '../bench/types.ts';
import type { JsonValue, ProductRecord } from '../types.ts';
import { isJunkMpn, slug } from '../graph/ids.ts';
import { comparePrice } from '../price.ts';

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Keyed { readonly file: string; readonly role: 'own' | 'competitor'; readonly r: ProductRecord; readonly mk: string | null }

const mkOf = (r: ProductRecord): string | null =>
  r.brand !== null && r.mpn !== null && !isJunkMpn(r.mpn) ? `${slug(r.brand)}:${slug(r.mpn)}` : null;

function identity(pages: readonly Keyed[]): CheckResult {
  const own = pages.filter((p) => p.role === 'own');
  if (own.length === 0) return { id: 'site.identity', status: 'skip', value: null, message: 'no own page with a product record' };
  const conflicts: { a: string; b: string; key: 'gtin' | 'mpn' }[] = [];
  for (let i = 0; i < pages.length; i++) {
    for (let j = i + 1; j < pages.length; j++) {
      const x = pages[i]!, y = pages[j]!;
      if (x.role !== 'own' && y.role !== 'own') continue;
      const [a, b] = byCode(x.file, y.file) <= 0 ? [x, y] : [y, x];
      if (x.r.gtin !== null && x.r.gtin === y.r.gtin && x.mk !== null && y.mk !== null && x.mk !== y.mk) conflicts.push({ a: a.file, b: b.file, key: 'gtin' });
      if (x.mk !== null && x.mk === y.mk && x.r.gtin !== null && y.r.gtin !== null && x.r.gtin !== y.r.gtin) conflicts.push({ a: a.file, b: b.file, key: 'mpn' });
    }
  }
  conflicts.sort((p, q) => byCode(p.a, q.a) || byCode(p.b, q.b) || byCode(p.key, q.key));
  const ownWithoutKey = own.filter((p) => p.r.gtin === null && p.mk === null).map((p) => p.file).sort(byCode);
  const value: JsonValue = { conflicts, ownWithoutKey };
  if (conflicts.length > 0) return { id: 'site.identity', status: 'fail', value, message: `${conflicts.length} identity conflict(s) between pages` };
  if (ownWithoutKey.length > 0) return { id: 'site.identity', status: 'warn', value, message: `${ownWithoutKey.length} own page(s) have no GTIN or brand+MPN` };
  return { id: 'site.identity', status: 'pass', value, message: 'identity keys are consistent across pages' };
}

function pricePosition(pages: readonly Keyed[]): CheckResult {
  const rows: { file: string; price: string; currency: string; min: string; max: string; competitors: number }[] = [];
  for (const p of pages) {
    const o = p.r.offers[0];
    if (p.role !== 'own' || p.r.gtin === null || o === undefined) continue;
    const prices = pages
      .filter((c) => c.role === 'competitor' && c.r.gtin === p.r.gtin && c.r.offers[0]?.priceCurrency === o.priceCurrency)
      .map((c) => c.r.offers[0]!.price)
      .sort(comparePrice);
    if (prices.length === 0) continue;
    rows.push({ file: p.file, price: o.price, currency: o.priceCurrency, min: prices[0]!, max: prices[prices.length - 1]!, competitors: prices.length });
  }
  rows.sort((a, b) => byCode(a.file, b.file));
  if (rows.length === 0) return { id: 'site.pricePosition', status: 'skip', value: [], message: 'no own page has a comparable competitor' };
  return { id: 'site.pricePosition', status: 'info', value: rows, message: `${rows.length} own page(s) compared with competitor prices` };
}

export function auditSite(pages: readonly SitePage[]): readonly CheckResult[] {
  const keyed: Keyed[] = pages.flatMap((p) => {
    const r = p.records[0];
    return r === undefined ? [] : [{ file: p.file, role: p.role, r, mk: mkOf(r) }];
  });
  return [identity(keyed), pricePosition(keyed)];
}
