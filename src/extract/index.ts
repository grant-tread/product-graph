import type { CaptureInput, Extractor, ProductRecord } from '../types.ts';
import { validateCaptureInput } from '../validate.ts';
import { jsonLdExtractor } from './jsonld.ts';
import { microdataExtractor } from './microdata.ts';
import { openGraphExtractor } from './opengraph.ts';

export const defaultExtractors: readonly Extractor[] = [jsonLdExtractor, microdataExtractor, openGraphExtractor];

/** Validates input, runs extractors in order, returns the first non-empty result ([] if none). */
export function extractProducts(
  input: CaptureInput,
  extractors: readonly Extractor[] = defaultExtractors,
): readonly ProductRecord[] {
  const valid = validateCaptureInput(input);
  for (const e of extractors) {
    const out = e.extract(valid);
    if (out.length > 0) return out;
  }
  return [];
}
