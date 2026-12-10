import type { CaptureInput, Extractor, ProductRecord } from '../types.ts';
import { validateCaptureInput, validateProductRecord } from '../validate.ts';
import { productId } from '../graph/ids.ts';
import { jsonLdExtractor } from './jsonld.ts';
import { microdataExtractor } from './microdata.ts';
import { openGraphExtractor } from './opengraph.ts';

export const defaultExtractors: readonly Extractor[] = [jsonLdExtractor, microdataExtractor, openGraphExtractor];

const MAX_BORROWED_OFFERS = 100;

/**
 * Validates input, runs extractors in order, returns the first non-empty result ([] if none).
 * If that result is one record with no offers, its offers are borrowed from the first later extractor
 * that returns exactly one record with offers (unless the two GTINs differ), labelled `borrowedFrom`.
 * Exception: if the first record has no key (gtin, brand + mpn, sku) and that donor's record has one, the
 * donor's record is returned whole (its own extractor and offers, no label) instead of borrowing into it.
 */
export function extractProducts(
  input: CaptureInput,
  extractors: readonly Extractor[] = defaultExtractors,
): readonly ProductRecord[] {
  const valid = validateCaptureInput(input);
  for (let i = 0; i < extractors.length; i++) {
    const out = extractors[i]!.extract(valid);
    if (out.length === 0) continue;
    const r = out[0]!;
    if (out.length === 1 && r.offers.length === 0) {
      for (const d of extractors.slice(i + 1)) {
        const dr = d.extract(valid);
        const x = dr[0];
        if (dr.length !== 1 || x === undefined || x.offers.length === 0) continue;
        if (r.gtin !== null && x.gtin !== null && r.gtin !== x.gtin) continue;
        if (!isKeyed(r) && isKeyed(x)) return [validateProductRecord(x)];
        return [validateProductRecord({
          ...r, offers: x.offers.slice(0, MAX_BORROWED_OFFERS).map((o) => ({ ...o, borrowedFrom: d.name })),
        })];
      }
    }
    return out;
  }
  return [];
}

const isKeyed = (r: ProductRecord): boolean => !productId(r).startsWith('product:url:');
