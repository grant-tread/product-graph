import type { CaptureInput, ProductRecord } from '../types.ts';
import type { CheckId, CheckResult, CheckStatus, Expected } from '../bench/types.ts';
import { CHECKS, TOKEN_THRESHOLDS } from '../bench/types.ts';
import { estTokens, priceIndex, productFile, visibleText } from '../bench/tokens.ts';
import { defaultExtractors, extractProducts } from '../extract/index.ts';
import { jsonLdBlockCounts, jsonLdDrops } from '../extract/jsonld.ts';
import { microdataDrops } from '../extract/microdata.ts';
import { availabilityOf, currencyOf, gtinFrom } from '../extract/normalize.ts';
import { canonicalUrl, productId } from '../graph/ids.ts';
import { comparePrice, pricesAgree } from '../price.ts';
import type { JsonValue } from '../types.ts';

/** True for a 14-digit padded GTIN with a correct GS1 mod-10 check digit that is not all zeros. */
export function gtinCheckDigitValid(gtin: string): boolean {
  if (!/^\d{14}$/.test(gtin) || /^0+$/.test(gtin)) return false;
  let sum = 0;
  for (let i = 12; i >= 0; i--) sum += Number(gtin[i]) * ((12 - i) % 2 === 0 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(gtin[13]);
}

const res = (id: CheckId, status: CheckStatus, value: JsonValue, message: string): CheckResult => ({ id, status, value, message });
const skip = (id: CheckId, why: string): CheckResult => res(id, 'skip', null, why);

const tier = (n: number, t: { readonly pass: number; readonly warn: number }): CheckStatus =>
  n <= t.pass ? 'pass' : n <= t.warn ? 'warn' : 'fail';

const SCHEMA_ORG = /^https?:\/\/schema\.org\//i;
const TEXT_FIELDS = ['name', 'brand', 'mpn', 'sku'] as const;

function sourcesAgree(input: CaptureInput): CheckResult {
  const sources = defaultExtractors
    .map((e) => { const rs = extractProducts(input, [e]); return { name: e.name, rs, r: rs[0] }; })
    .filter((s): s is { name: string; rs: readonly ProductRecord[]; r: ProductRecord } => s.r !== undefined);
  if (sources.length < 2) return skip('sources.agree', 'fewer than two sources found a product');
  const base = sources[0].r;
  const basePrices = sources[0].rs.flatMap((x) => (x.offers[0] ? [x.offers[0].price] : []));
  const differs = new Set<string>();
  const both = <T>(a: T | null | undefined, b: T | null | undefined, same: (x: T, y: T) => boolean, field: string) => {
    if (a != null && b != null && !same(a, b)) differs.add(field);
  };
  for (const { r } of sources.slice(1)) {
    const a = base.offers[0];
    const b = r.offers[0];
    both(a?.price, b?.price, (x, y) => basePrices.some((p) => pricesAgree(p, y)), 'price'); // variant pages: any base record's price counts
    both(a?.priceCurrency, b?.priceCurrency, (x, y) => x === y, 'priceCurrency');
    both(base.gtin, r.gtin, (x, y) => x === y, 'gtin');
    both(a?.availability, b?.availability, (x, y) => x === y, 'availability');
  }
  const order = ['price', 'priceCurrency', 'gtin', 'availability'];
  const list = order.filter((f) => differs.has(f));
  const status: CheckStatus = list.some((f) => f !== 'availability') ? 'fail' : list.length > 0 ? 'warn' : 'pass';
  const names = sources.map((s) => s.name);
  return res('sources.agree', status, { sources: names, differs: list },
    list.length === 0 ? `${names.length} sources agree` : `sources differ on ${list.join(', ')}`);
}

function truthMatch(r: ProductRecord | undefined, expected: Expected | undefined): CheckResult {
  const e = expected;
  if (!e || !(['name', 'brand', 'gtin', 'mpn', 'sku', 'price', 'priceCurrency', 'availability'] as const).some((k) => e[k] !== undefined)) {
    return skip('truth.match', 'no expected values in the manifest');
  }
  if (!r) return res('truth.match', 'fail', { mismatches: [] }, 'no product found to compare with the manifest');
  const o = r.offers[0];
  const bad: { field: string; expected: string; actual: string | null }[] = [];
  const check = (field: string, exp: string | undefined, actual: string | null | undefined, same: (x: string, y: string) => boolean) => {
    if (exp !== undefined && (actual == null || !same(exp, actual))) bad.push({ field, expected: exp, actual: actual ?? null });
  };
  const trimEq = (x: string, y: string) => x.trim() === y.trim();
  for (const f of TEXT_FIELDS.slice(0, 2)) check(f, e[f], r[f], trimEq);
  check('gtin', e.gtin, r.gtin, (x, y) => gtinFrom(x) === y);
  check('mpn', e.mpn, r.mpn, trimEq);
  check('sku', e.sku, r.sku, trimEq);
  check('price', e.price, o?.price, (x, y) => { try { return comparePrice(x, y) === 0; } catch { return false; } });
  check('priceCurrency', e.priceCurrency, o?.priceCurrency, (x, y) => (currencyOf(x) ?? x) === y);
  check('availability', e.availability, o?.availability, (x, y) => (availabilityOf(x) ?? x).replace(SCHEMA_ORG, '') === y.replace(SCHEMA_ORG, ''));
  const hard = bad.some((m) => ['gtin', 'price', 'priceCurrency', 'availability'].includes(m.field));
  const status: CheckStatus = hard ? 'fail' : bad.length > 0 ? 'warn' : 'pass';
  return res('truth.match', status, { mismatches: bad },
    bad.length === 0 ? 'page matches the manifest' : `page differs from the manifest on ${bad.map((m) => m.field).join(', ')}`);
}

type Drops = { readonly products: number; readonly offers: number };

/** '; dropped: ...' naming what the extractors discarded, from counts and fixed words only; '' when nothing was. */
function dropNote(input: CaptureInput): string {
  const part = (n: number, kind: string, what: string, noun: string): string[] =>
    n > 0 ? [`${n} ${kind} ${noun}${n === 1 ? '' : 's'} ${what}`] : [];
  const group = (kind: string, d: Drops): string[] => [
    ...part(d.products, kind, 'without a name', 'Product'),
    ...part(d.offers, kind, 'without a usable price and currency', 'Offer'),
  ];
  const parts = [...group('jsonld', jsonLdDrops(input)), ...group('microdata', microdataDrops(input))];
  return parts.length === 0 ? '' : `; dropped: ${parts.join(', ')}`;
}

/** Runs the 12 page checks, in CHECKS order. */
export function auditPage(input: CaptureInput, expected: Expected | undefined): readonly CheckResult[] {
  const records = extractProducts(input, defaultExtractors);
  const r = records[0];
  const here = canonicalUrl(input.url);
  // The offer the page URL names (a variant page), else the first offer.
  const shown = records.flatMap((x) => x.offers).find((x) => x.url !== null && canonicalUrl(x.url) === here) ?? r?.offers[0];
  const o = r?.offers[0];
  const text = visibleText(input.body);
  const idx = shown ? priceIndex(text, shown.price) : -1;
  const T = TOKEN_THRESHOLDS;
  const withNote = (c: CheckResult): CheckResult => c.status === 'warn' || c.status === 'fail' ? { ...c, message: c.message + dropNote(input) } : c;

  const byId: Record<string, () => CheckResult> = {
    'extract.found': () => withNote(res('extract.found', records.length >= 1 ? 'pass' : 'fail', records.length,
      `${records.length} product${records.length === 1 ? '' : 's'} found`)),
    'identity.key': () => {
      if (!r) return skip('identity.key', 'no product found');
      const kind = productId(r).split(':')[1] as 'gtin' | 'mpn' | 'sku' | 'url';
      return res('identity.key', kind === 'gtin' ? 'pass' : kind === 'url' ? 'fail' : 'warn', kind, `product identified by ${kind}`);
    },
    'identity.gtin': () => {
      if (!r || r.gtin === null) return skip('identity.gtin', 'no gtin to check');
      const ok = gtinCheckDigitValid(r.gtin);
      return res('identity.gtin', ok ? 'pass' : 'fail', r.gtin, ok ? 'gtin check digit is valid' : 'gtin check digit is wrong');
    },
    'offer.price': () => r
      ? withNote(res('offer.price', r.offers.length >= 1 ? 'pass' : 'fail', r.offers.length, `${r.offers.length} offer${r.offers.length === 1 ? '' : 's'} with a price${r.offers[0]?.borrowedFrom ? `, taken from ${r.offers[0].borrowedFrom}` : ''}`))
      : skip('offer.price', 'no product found'),
    'offer.availability': () => {
      if (!r || !o) return skip('offer.availability', 'no offer found');
      const n = r.offers.filter((x) => x.availability !== null).length;
      return withNote(res('offer.availability', n === r.offers.length ? 'pass' : n > 0 ? 'warn' : 'fail', n, `${n} of ${r.offers.length} offers state availability`));
    },
    'sources.agree': () => sourcesAgree(input),
    'text.price': () => shown
      ? res('text.price', idx >= 0 ? 'pass' : 'fail', shown.price, idx >= 0 ? 'price appears in the visible text' : 'price is missing from the visible text')
      : skip('text.price', 'no offer found'),
    'truth.match': () => truthMatch(r, expected),
    'variants.count': () => {
      if (expected?.variants === undefined) return skip('variants.count', 'no expected variant count');
      const ok = records.length === expected.variants;
      return res('variants.count', ok ? 'pass' : 'fail', { expected: expected.variants, actual: records.length },
        `expected ${expected.variants} variants, found ${records.length}`);
    },
    'tokens.ratio': () => {
      if (!r) return skip('tokens.ratio', 'no product found');
      const ratio = estTokens(text) / estTokens(productFile(records));
      return res('tokens.ratio', tier(ratio, T.ratio), Math.round(ratio * 100) / 100, `page text is ${Math.round(ratio * 100) / 100}x the product data`);
    },
    'tokens.answerAt': () => {
      if (!shown) return skip('tokens.answerAt', 'no offer found');
      if (idx < 0) return res('tokens.answerAt', 'fail', null, 'price is missing from the visible text');
      const t = estTokens(text.slice(0, idx));
      return res('tokens.answerAt', tier(t, T.answerAt), t, `price appears after ${t} tokens`);
    },
    'jsonld.valid': () => {
      const { blocks, invalid } = jsonLdBlockCounts(input.body);
      if (blocks === 0) return skip('jsonld.valid', 'no JSON-LD on the page');
      if (invalid === 0) return res('jsonld.valid', 'pass', { blocks, invalid }, `${blocks} JSON-LD block${blocks === 1 ? '' : 's'} parse${blocks === 1 ? 's' : ''}`);
      return res('jsonld.valid', 'fail', { blocks, invalid }, `${invalid} of ${blocks} JSON-LD blocks are not valid JSON`);
    },
  };
  return CHECKS.filter((c) => c.scope === 'page').map((c) => byId[c.id]());
}
