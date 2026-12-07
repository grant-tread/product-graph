import type { CaptureInput, LocalGraph } from './types.ts';
import { validateCaptureInput } from './validate.ts';
import { extractProducts } from './extract/index.ts';
import { buildLocalGraph } from './graph/build.ts';

/** validateCaptureInput -> extractProducts -> buildLocalGraph for each record. */
export function captureToGraphs(input: CaptureInput): readonly LocalGraph[] {
  const valid = validateCaptureInput(input);
  return extractProducts(valid).map(buildLocalGraph);
}
