import type { CheckResult, SitePage } from '../bench/types.ts';
import type { JsonValue, ProductRecord } from '../types.ts';
import { isJunkMpn, slug } from '../graph/ids.ts';
import { comparePrice } from '../price.ts';
import { gtinCheckDigitValid } from './checks.ts';

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Keyed {
  readonly file: string;
  readonly role: 'own' | 'competitor';
  readonly r: ProductRecord;
  readonly gtin: string | null; // only a valid gtin is a site key
  readonly mk: string | null;
}

const mkOf = (r: ProductRecord): string | null =>
  r.brand !== null && r.mpn !== null && !isJunkMpn(r.mpn) ? `${slug(r.brand)}:${slug(r.mpn)}` : null;

interface Conflict { key: 'gtin' | 'mpn'; value: string; files: string[] }

/** Groups pages (those with both keys) by `key`; a group conflicts when it has 2+ distinct `otherKey` values and an own page. */
function conflictsBy(pages: readonly Keyed[], key: 'gtin' | 'mpn'): Conflict[] {
  const groups = new Map<string, Keyed[]>();
  for (const p of pages) {
    if (p.gtin === null || p.mk === null) continue;
    const g = key === 'gtin' ? p.gtin : p.mk;
    const list = groups.get(g);
    if (list === undefined) groups.set(g, [p]); else list.push(p);
  }
  const out: Conflict[] = [];
  for (const [value, list] of groups) {
    const others = new Set(list.map((p) => (key === 'gtin' ? p.mk : p.gtin)));
    if (others.size < 2 || !list.some((p) => p.role === 'own')) continue;
    out.push({ key, value, files: list.map((p) => p.file).sort(byCode) });
  }
  return out;
}

function identity(pages: readonly Keyed[]): CheckResult {
  const own = pages.filter((p) => p.role === 'own');
  if (own.length === 0) return { id: 'site.identity', status: 'skip', value: null, message: 'no own page with a product record' };
  const gtinConflicts = conflictsBy(pages, 'gtin');
  const mpnConflicts = conflictsBy(pages, 'mpn');
  const conflicts = [...gtinConflicts.sort((a, b) => byCode(a.value, b.value)), ...mpnConflicts.sort((a, b) => byCode(a.value, b.value))];
  const ownWithoutKey = own.filter((p) => p.gtin === null && p.mk === null).map((p) => p.file).sort(byCode);
  const value: JsonValue = { conflicts, ownWithoutKey };
  if (gtinConflicts.length > 0) return { id: 'site.identity', status: 'fail', value, message: `${gtinConflicts.length} GTIN(s) shared by pages with different brand+MPN` };
  if (mpnConflicts.length > 0) return { id: 'site.identity', status: 'warn', value, message: `${mpnConflicts.length} brand+MPN(s) shared by pages with different GTINs (variants?)` };
  if (ownWithoutKey.length > 0) return { id: 'site.identity', status: 'warn', value, message: `${ownWithoutKey.length} own page(s) have no GTIN or brand+MPN` };
  return { id: 'site.identity', status: 'pass', value, message: 'identity keys are consistent across pages' };
}

function pricePosition(pages: readonly Keyed[]): CheckResult {
  // competitor first-offer prices grouped by gtin+currency, each group sorted once
  const groups = new Map<string, string[]>();
  for (const c of pages) {
    const o = c.r.offers[0];
    if (c.role !== 'competitor' || c.gtin === null || o === undefined) continue;
    const k = `${c.gtin}|${o.priceCurrency}`;
    const list = groups.get(k);
    if (list === undefined) groups.set(k, [o.price]); else list.push(o.price);
  }
  for (const list of groups.values()) list.sort(comparePrice);
  const rows: { file: string; price: string; currency: string; min: string; max: string; competitors: number }[] = [];
  for (const p of pages) {
    const o = p.r.offers[0];
    if (p.role !== 'own' || p.gtin === null || o === undefined) continue;
    const prices = groups.get(`${p.gtin}|${o.priceCurrency}`);
    if (prices === undefined) continue;
    rows.push({ file: p.file, price: o.price, currency: o.priceCurrency, min: prices[0]!, max: prices[prices.length - 1]!, competitors: prices.length });
  }
  rows.sort((a, b) => byCode(a.file, b.file));
  if (rows.length === 0) return { id: 'site.pricePosition', status: 'skip', value: [], message: 'no own page has a comparable competitor' };
  return { id: 'site.pricePosition', status: 'info', value: rows, message: `${rows.length} own page(s) compared with competitor prices` };
}

export function auditSite(pages: readonly SitePage[]): readonly CheckResult[] {
  const keyed: Keyed[] = pages.flatMap((p) => {
    const r = p.records[0];
    if (r === undefined) return [];
    return [{ file: p.file, role: p.role, r, gtin: r.gtin !== null && gtinCheckDigitValid(r.gtin) ? r.gtin : null, mk: mkOf(r) }];
  });
  return [identity(keyed), pricePosition(keyed)];
}
