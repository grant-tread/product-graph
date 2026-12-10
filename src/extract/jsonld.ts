import type { CaptureInput, Extractor, OfferRecord, ProductRecord } from '../types.ts';
import { validateProductRecord } from '../validate.ts';
import {
  absUrl, availabilityOf, categoryOf, clipDescription, currencyOf, gtinFrom, idText, isObj, own, priceOf, str,
} from './normalize.ts';
import type { Obj } from './normalize.ts';

// shortcut: JSON-LD strings are not entity-decoded (JSON-LD is not HTML text); decode if a real page needs it.

const SCRIPT_OPEN_RE = /<!--|<script(?=[\t\n\f\r />])/gi; // a comment opener or a script opener, whichever comes first
const SCRIPT_CLOSE_RE = /<\/script(?=[\t\n\f\r />])/gi;
const LD_TYPE_RE = /\stype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json(?![^\s>/]))/i;
const MAX_TAG_LENGTH = 1000;
const MAX_DEPTH = 64;
const MAX_VARIANTS = 100;
const MAX_PRODUCTS = 50;
const GTIN_KEYS = ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8'] as const;

function nameOf(v: unknown): string | null {
  return isObj(v) ? str(own(v, 'name')) : str(v);
}

function hasType(o: Obj, type: string): boolean {
  const t = own(o, '@type');
  const is = (x: unknown): boolean => x === type || x === `http://schema.org/${type}` || x === `https://schema.org/${type}`;
  return is(t) || (Array.isArray(t) && t.some(is));
}

const MAX_PRICE_SPECS = 10;
const REF_KEYS: ReadonlySet<string> = new Set(['@id', '@type', '@context']);

// First priceSpecification entry that is an object, has no priceType and a valid price.
function specOf(v: unknown): Obj | null {
  const items = (Array.isArray(v) ? v : [v]).slice(0, MAX_PRICE_SPECS);
  for (const i of items) {
    if (isObj(i) && own(i, 'priceType') === undefined && priceOf(own(i, 'price')) !== null) return i;
  }
  return null;
}

function gtinOf(p: Obj): string | null {
  for (const k of GTIN_KEYS) {
    const g = gtinFrom(own(p, k));
    if (g !== null) return g;
  }
  return null;
}

function imagesOf(v: unknown, base: string): readonly string[] {
  const items = Array.isArray(v) ? v : [v];
  const urls = items
    .map((i) => absUrl(isObj(i) ? own(i, 'url') : i, base))
    .filter((u): u is string => u !== null);
  return [...new Set(urls)];
}

function offerOf(o: Obj, base: string, aggregate: boolean): OfferRecord | null {
  let price = (aggregate ? priceOf(own(o, 'lowPrice')) : null) ?? priceOf(own(o, 'price'));
  // JSON-LD: the currency must be valid as written (no trimming or case repair).
  const validCur = (v: unknown): string | null => (typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? currencyOf(v) : null);
  let cur = validCur(own(o, 'priceCurrency'));
  if (price === null) {
    const spec = specOf(own(o, 'priceSpecification'));
    if (spec !== null) {
      price = priceOf(own(spec, 'price'));
      cur ??= validCur(own(spec, 'priceCurrency'));
    }
  }
  if (price === null || cur === null) return null;
  return {
    price,
    priceCurrency: cur,
    availability: availabilityOf(own(o, 'availability')),
    seller: nameOf(own(o, 'seller')),
    url: absUrl(own(o, 'url'), base),
  };
}

// Only a lone inline Offer speaks for the product: several offers usually carry per-variant SKUs.
function offerSku(v: unknown): string | null {
  const objs = (Array.isArray(v) ? v : [v]).filter(isObj);
  const o = objs.length === 1 ? objs[0]! : null;
  return o !== null && hasType(o, 'Offer') && !isRef(o) ? idText(own(o, 'sku')) : null;
}

interface OfferIds {
  readonly local: ReadonlyMap<string, Obj>; // the product's own block
  readonly all: ReadonlyMap<string, Obj>; // whole page, first block wins
}

const isRef = (o: Obj): boolean => Object.keys(o).every((k) => REF_KEYS.has(k));

const MAX_REF_OFFERS = 100; // per product: offers reached through any @id reference

interface Drops { products: number; offers: number }

// drops is passed only by jsonLdDrops; the extractor leaves it out, so both share one walk.
interface RefBudget { left: number; readonly drops?: Drops }

function offersOf(
  v: unknown, base: string, ids: OfferIds, seen: Set<Obj>, budget: RefBudget, viaRef = false, nested = false,
): readonly OfferRecord[] {
  const items = Array.isArray(v) ? v : [v];
  const out: OfferRecord[] = [];
  // An offer reached through a reference spends the budget; inline offers never do.
  const take = (r: OfferRecord | null, referenced: boolean): void => {
    if (r === null) {
      if (budget.drops !== undefined) budget.drops.offers++;
      return;
    }
    if (referenced) budget.left--;
    out.push(r);
  };
  for (const entry of items) {
    if (!isObj(entry)) continue;
    let i: Obj = entry;
    const referenced = viaRef || isRef(entry);
    if (isRef(entry)) {
      const id = own(entry, '@id');
      const target = typeof id === 'string' ? (ids.local.get(id) ?? ids.all.get(id)) : undefined;
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      i = target;
    }
    if (referenced && budget.left <= 0) continue;
    if (hasType(i, 'Offer')) {
      take(offerOf(i, base, false), referenced);
    } else if (!nested && hasType(i, 'AggregateOffer')) {
      const inner = own(i, 'offers');
      if (isObj(inner) || Array.isArray(inner)) {
        for (const r of offersOf(inner, base, ids, seen, budget, referenced, true)) out.push(r);
      } else {
        take(offerOf(i, base, true), referenced);
      }
    }
  }
  return out;
}

interface Shared {
  readonly name: string | null;
  readonly description: string | null;
  readonly brand: string | null;
  readonly category: readonly string[];
  readonly images: readonly string[];
}

function sharedOf(p: Obj, base: string): Shared {
  return {
    name: str(own(p, 'name')),
    description: clipDescription(str(own(p, 'description'))),
    brand: nameOf(own(p, 'brand')),
    category: categoryOf(own(p, 'category')),
    images: imagesOf(own(p, 'image'), base),
  };
}

function productOf(p: Obj, input: CaptureInput, g: Shared | null, ids: OfferIds, drops?: Drops): ProductRecord | null {
  const own_ = sharedOf(p, input.url);
  const name = own_.name ?? g?.name ?? null;
  if (name === null) return null;
  return {
    name,
    description: own_.description ?? g?.description ?? null,
    sku: idText(own(p, 'sku')) ?? offerSku(own(p, 'offers')),
    gtin: gtinOf(p),
    mpn: idText(own(p, 'mpn')),
    brand: own_.brand ?? g?.brand ?? null,
    category: own_.category.length > 0 ? own_.category : (g?.category ?? []),
    images: own_.images.length > 0 ? own_.images : (g?.images ?? []),
    offers: offersOf(own(p, 'offers'), input.url, ids, new Set(), { left: MAX_REF_OFFERS, drops }),
    source: { url: input.url, capturedAt: input.capturedAt, extractor: 'jsonld' },
  };
}

interface Found {
  readonly nodes: readonly Obj[]; // Product and ProductGroup nodes, document order
  readonly ids: ReadonlyMap<string, Obj>;
}

// Iterative walk (hostile nesting must not overflow the stack); nodes deeper than MAX_DEPTH are skipped.
function findNodes(root: unknown): Found {
  const nodes: Obj[] = [];
  const ids = new Map<string, Obj>();
  const stack: Array<readonly [unknown, number]> = [[root, 0]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [node, depth] = top;
    if (depth > MAX_DEPTH) continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push([node[i], depth + 1]);
    } else if (isObj(node)) {
      const id = own(node, '@id');
      // An object with only @id, @type and @context keys is a reference, not a node.
      if (!isRef(node)) {
        if (typeof id === 'string' && !ids.has(id)) ids.set(id, node);
        if (hasType(node, 'Product') || hasType(node, 'ProductGroup')) nodes.push(node);
      }
      stack.push([own(node, 'mainEntity'), depth + 1]);
      stack.push([own(node, '@graph'), depth + 1]);
    }
  }
  return { nodes, ids };
}

function resolve(v: unknown, ids: ReadonlyMap<string, Obj>): Obj | null {
  if (!isObj(v)) return null;
  const id = own(v, '@id');
  if (typeof id === 'string' && !hasType(v, 'Product') && !hasType(v, 'ProductGroup')) return ids.get(id) ?? null;
  return v;
}

const isGroup = (o: Obj): boolean => hasType(o, 'ProductGroup');
const isPlainProduct = (o: Obj): boolean => hasType(o, 'Product') && !isGroup(o);

function variantsOf(group: Obj, ids: ReadonlyMap<string, Obj>): readonly Obj[] {
  const raw = own(group, 'hasVariant');
  const items = (Array.isArray(raw) ? raw : [raw]).slice(0, MAX_VARIANTS);
  return items.map((i) => resolve(i, ids)).filter((o): o is Obj => o !== null && isPlainProduct(o));
}

function productsIn(found: Found, all: ReadonlyMap<string, Obj>, input: CaptureInput, limit: number, drops?: Drops): readonly ProductRecord[] {
  const { nodes, ids } = found;
  const offerIds: OfferIds = { local: ids, all };
  const groupOf = new Map<Obj, Obj>(); // variant -> first group that lists it
  const hasVariants = new Set<Obj>(); // groups with at least one usable variant, by either direction
  const variantsByGroup = new Map<Obj, readonly Obj[]>();
  for (const n of nodes) {
    if (!isGroup(n)) continue;
    const vs = variantsOf(n, ids);
    variantsByGroup.set(n, vs);
    if (vs.length > 0) hasVariants.add(n);
    for (const v of vs) if (!groupOf.has(v)) groupOf.set(v, n);
  }
  for (const n of nodes) {
    if (isGroup(n) || groupOf.has(n)) continue;
    const parent = resolve(own(n, 'isVariantOf'), ids);
    if (parent !== null && isGroup(parent)) {
      groupOf.set(n, parent);
      hasVariants.add(parent);
    }
  }
  const shared = new Map<Obj, Shared>(); // each group's shared fields are computed once (fan-in stays linear)
  const sharedOfGroup = (g: Obj): Shared => {
    let s = shared.get(g);
    if (s === undefined) shared.set(g, (s = sharedOf(g, input.url)));
    return s;
  };
  const done = new Set<Obj>();
  const out: ProductRecord[] = [];
  const emit = (p: Obj, group: Obj | null): void => {
    if (done.has(p) || out.length >= limit) return;
    done.add(p);
    const r = productOf(p, input, group === null ? null : sharedOfGroup(group), offerIds, drops);
    if (r !== null) out.push(r);
    else if (drops !== undefined) drops.products++;
  };
  for (const n of nodes) {
    if (out.length >= limit) break;
    if (isGroup(n)) {
      if (!hasVariants.has(n)) emit(n, null);
      for (const v of variantsByGroup.get(n) ?? []) emit(v, groupOf.get(v) ?? n);
    } else {
      emit(n, groupOf.get(n) ?? null);
    }
  }
  return out;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Linear scan: every index only moves forward (each opener starts after the previous close), so each indexOf('>') and regex run is O(n) in total.
// Comments and non-LD script bodies are skipped whole; only a live ld+json opener yields a body.
// shortcut: `--!>` does not end a comment, so a block after it is hidden; upgrade if a real page needs it.
// shortcut: `<script` or `<!--` inside an attribute value, <style>, <textarea>, <title>, <xmp>, <iframe>, <noembed>, <noframes>, <noscript>, <plaintext>, `<!x …>`, `<?x …>`, `</ …>`, a doctype or CDATA, or double-escaped script content (`<script><!--<script>…`) is read as markup; upgrade with a real tokenizer.
// shortcut: a `>` inside a quoted attribute of the opener ends the tag; upgrade with attribute-aware tag scanning.
function ldScriptBodies(html: string): readonly string[] {
  const bodies: string[] = [];
  let pos = 0;
  for (;;) {
    SCRIPT_OPEN_RE.lastIndex = pos;
    const open = SCRIPT_OPEN_RE.exec(html);
    if (open === null) break;
    const start = open.index;
    if (open[0] === '<!--') {
      const end = html.indexOf('-->', start + 2); // '<!-->' and '<!--->' are complete empty comments
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    const gt = html.indexOf('>', start);
    if (gt === -1) break;
    SCRIPT_CLOSE_RE.lastIndex = gt + 1;
    const close = SCRIPT_CLOSE_RE.exec(html);
    if (close === null) break;
    pos = close.index;
    if (gt - start <= MAX_TAG_LENGTH && LD_TYPE_RE.test(html.slice(start + 7, gt))) bodies.push(html.slice(gt + 1, close.index));
  }
  return bodies;
}

/** Counts the JSON-LD blocks the extractor sees and how many fail JSON.parse; the text is never returned. */
export function jsonLdBlockCounts(html: string): { readonly blocks: number; readonly invalid: number } {
  let blocks = 0;
  let invalid = 0;
  for (const body of ldScriptBodies(html)) {
    if (body.trim() === '') continue;
    blocks++;
    try { JSON.parse(body); } catch { invalid++; }
  }
  return { blocks, invalid };
}

function documents(input: CaptureInput): readonly unknown[] {
  if (input.contentType === 'application/json') return [parseJson(input.body)];
  return ldScriptBodies(input.body).map(parseJson);
}

function walk(input: CaptureInput, drops?: Drops): ProductRecord[] {
  const out: ProductRecord[] = [];
  const found = documents(input).map(findNodes);
  const all = new Map<string, Obj>();
  for (const f of found) for (const [id, n] of f.ids) if (!all.has(id)) all.set(id, n);
  for (const f of found) {
    if (out.length >= MAX_PRODUCTS) break;
    out.push(...productsIn(f, all, input, MAX_PRODUCTS - out.length, drops));
  }
  return out;
}

/** Counts only: Products dropped for no name, and Offers dropped for no usable price and currency. */
export function jsonLdDrops(input: CaptureInput): { readonly products: number; readonly offers: number } {
  const drops: Drops = { products: 0, offers: 0 };
  walk(input, drops);
  return { products: drops.products, offers: drops.offers };
}

export const jsonLdExtractor: Extractor = {
  name: 'jsonld',
  extract: (input) => walk(input).map(validateProductRecord),
};
