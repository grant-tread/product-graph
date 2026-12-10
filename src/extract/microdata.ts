import type { CaptureInput, Extractor, OfferRecord, ProductRecord } from '../types.ts';
import { validateProductRecord } from '../validate.ts';
import {
  absUrl, availabilityOf, categoryOf, clipDescription, currencyOf, gtinFrom, htmlText, priceOf,
} from './normalize.ts';

const MAX_DEPTH = 64;
const MAX_PRODUCTS = 50;
const MAX_TEXT = 10000;
const MAX_PROPS = 2000; // per item
const MAX_CANDIDATES = 10000;
const MAX_IMAGES = 50;
const MAX_NAMES = 10;
const MAX_PRICE_SPECS = 10;
const TYPE_PREFIX_RE = /^(?:(?:https?:)?\/\/)?(?:www\.)?schema\.org\//i;
const GTIN_KEYS = ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8'] as const;
const WANTED = new Set(['itemscope', 'itemtype', 'itemprop', 'content', 'href', 'src', 'datetime', 'value']);
const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const IMPLIED_END = new Set(['p', 'li', 'option', 'optgroup', 'dt', 'dd', 'tr', 'td', 'th']);
const RAW_TEXT = new Set(['script', 'style', 'template']);
const SRC_TAGS = new Set(['img', 'source', 'audio', 'video', 'embed', 'iframe']);
const HREF_TAGS = new Set(['a', 'link', 'area']);

interface Item {
  readonly types: readonly string[];
  readonly props: Array<readonly [string, string | Item]>;
}

interface Frame {
  readonly tag: string;
  readonly scope: Item | null; // scope in effect for descendants
  readonly owner: Item | null; // set when this element is a plain (non-scope) property
  readonly names: readonly string[];
  readonly attrValue: string | null;
  readonly wantsText: boolean;
  text: string;
}

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

function isType(item: Item, name: string): boolean {
  const want = name.toLowerCase();
  return item.types.some((t) => TYPE_PREFIX_RE.test(t) && t.replace(TYPE_PREFIX_RE, '').toLowerCase() === want);
}

function words(s: string | undefined, max: number): string[] {
  return s === undefined ? [] : s.split(/\s+/).filter((w) => w !== '').slice(0, max);
}

interface Tag {
  readonly attrs: Map<string, string>;
  readonly end: number; // index after '>'
}

// Single forward pass over the tag; null when the tag never terminates.
function parseAttrs(html: string, from: number): Tag | null {
  const n = html.length;
  const attrs = new Map<string, string>();
  let i = from;
  for (;;) {
    while (i < n && (isSpace(html.charCodeAt(i)) || html.charCodeAt(i) === 47)) i++;
    if (i >= n) return null;
    if (html.charCodeAt(i) === 62) return { attrs, end: i + 1 };
    const s = i;
    i++; // always progress, even on a stray '='
    for (let c = html.charCodeAt(i); i < n && !isSpace(c) && c !== 61 && c !== 62 && c !== 47; c = html.charCodeAt(i)) i++;
    const nm = i - s <= 10 ? html.slice(s, i).toLowerCase() : '';
    while (i < n && isSpace(html.charCodeAt(i))) i++;
    let val = '';
    if (html.charCodeAt(i) === 61) {
      i++;
      while (i < n && isSpace(html.charCodeAt(i))) i++;
      if (i >= n) return null;
      const q = html.charCodeAt(i);
      if (q === 34 || q === 39) {
        const e = html.indexOf(q === 34 ? '"' : "'", i + 1);
        if (e === -1) return null;
        val = html.slice(i + 1, Math.min(e, i + 1 + MAX_TEXT));
        i = e + 1;
      } else {
        const vs = i;
        while (i < n && !isSpace(html.charCodeAt(i)) && html.charCodeAt(i) !== 62) i++;
        val = html.slice(vs, Math.min(i, vs + MAX_TEXT));
      }
    }
    if (WANTED.has(nm) && !attrs.has(nm)) attrs.set(nm, val);
  }
}

function attrValueOf(tag: string, a: ReadonlyMap<string, string>): string | null {
  const content = a.get('content');
  if (content !== undefined) return content;
  if (HREF_TAGS.has(tag)) return a.get('href') ?? null;
  if (SRC_TAGS.has(tag)) return a.get('src') ?? null;
  if (tag === 'time') return a.get('datetime') ?? null;
  if (tag === 'data' || tag === 'meter') return a.get('value') ?? null;
  return null;
}

function addProp(owner: Item, name: string, v: string | Item): void {
  if (owner.props.length < MAX_PROPS) owner.props.push([name, v]);
}

// One linear pass; returns candidate Product items (completed in place as the pass proceeds).
function scan(html: string): readonly Item[] {
  const n = html.length;
  const candidates: Item[] = [];
  const stack: Frame[] = [];
  const textFrames: Frame[] = [];
  let overflow = 0;
  let textStart = 0;
  let pos = 0;

  const flush = (to: number): void => {
    if (textFrames.length === 0 || to <= textStart) return;
    for (const f of textFrames) {
      const room = MAX_TEXT - f.text.length;
      if (room > 0) f.text += html.slice(textStart, Math.min(to, textStart + room));
    }
  };
  const pop = (): void => {
    const f = stack.pop()!;
    if (f.wantsText) textFrames.pop();
    if (f.owner !== null && f.names.length > 0) {
      for (const nm of f.names) addProp(f.owner, nm, f.attrValue ?? f.text);
    }
  };
  const rawSkip = (name: string, from: number): number => {
    const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
    close.lastIndex = from;
    const m = close.exec(html);
    if (m === null) return -1;
    const gt = html.indexOf('>', m.index);
    return gt === -1 ? -1 : gt + 1;
  };

  while (pos < n) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) break;
    const c = html.charCodeAt(lt + 1);
    if (c === 33 && html.startsWith('<!--', lt)) {
      flush(lt);
      // `<!-->` and `<!--->` are complete empty comments
      const e = html.startsWith('>', lt + 4) ? lt + 2 : html.startsWith('->', lt + 4) ? lt + 3 : html.indexOf('-->', lt + 4);
      if (e === -1) { textStart = n; break; }
      pos = textStart = e + 3;
      continue;
    }
    const closing = c === 47;
    if (!(closing ? isLetter(html.charCodeAt(lt + 2)) : isLetter(c))) { pos = lt + 1; continue; }
    flush(lt);
    let j = lt + (closing ? 2 : 1);
    while (j < n && !isSpace(html.charCodeAt(j)) && html.charCodeAt(j) !== 47 && html.charCodeAt(j) !== 62) j++;
    const name = html.slice(lt + (closing ? 2 : 1), j).toLowerCase();
    if (closing) {
      const gt = html.indexOf('>', j);
      if (gt === -1) { textStart = n; break; }
      pos = textStart = gt + 1;
      let k = stack.length - 1;
      while (k >= 0 && stack[k]!.tag !== name) k--;
      if (k >= 0) overflow = 0; // a matching open frame: recover
      else if (overflow > 0) overflow--;
      while (k >= 0 && stack.length > k) pop();
      continue;
    }
    const tag = parseAttrs(html, j);
    if (tag === null) { textStart = n; break; }
    pos = textStart = tag.end;
    if (RAW_TEXT.has(name)) {
      const after = rawSkip(name, tag.end);
      if (after === -1) { textStart = n; break; }
      pos = textStart = after;
      continue;
    }
    // shortcut: <path/> inside <svg> stays open until </svg>; track foreign content if a real page needs it
    const isVoid = VOID.has(name);
    // browsers close a same-named open sibling here; keeps flat lists from counting as nesting
    if (overflow === 0 && IMPLIED_END.has(name) && stack.length > 0 && stack[stack.length - 1]!.tag === name) pop();
    if (overflow > 0 || (!isVoid && stack.length >= MAX_DEPTH)) {
      if (!isVoid) overflow++;
      continue;
    }
    const parent = stack.length > 0 ? stack[stack.length - 1]!.scope : null;
    const names = words(tag.attrs.get('itemprop'), MAX_NAMES);
    let scope = parent;
    let owner: Item | null = null;
    let attrValue: string | null = null;
    if (!isVoid && tag.attrs.has('itemscope')) {
      const item: Item = { types: words(tag.attrs.get('itemtype'), MAX_NAMES), props: [] };
      if (parent !== null) for (const nm of names) addProp(parent, nm, item);
      const nested = names.length > 0 && parent !== null && isType(parent, 'Product');
      if (isType(item, 'Product') && !nested && candidates.length < MAX_CANDIDATES) candidates.push(item);
      scope = item;
    } else if (names.length > 0 && parent !== null) {
      attrValue = attrValueOf(name, tag.attrs);
      if (isVoid) {
        if (attrValue !== null) for (const nm of names) addProp(parent, nm, attrValue);
      } else {
        owner = parent;
      }
    }
    if (isVoid) continue;
    const wantsText = owner !== null && attrValue === null;
    const frame: Frame = { tag: name, scope, owner, names: owner === null ? [] : names, attrValue, wantsText, text: '' };
    stack.push(frame);
    if (wantsText) textFrames.push(frame);
  }
  flush(n);
  while (stack.length > 0) pop();
  return candidates;
}

// ---- mapping ----

const valuesOf = (item: Item, name: string): ReadonlyArray<string | Item> =>
  item.props.filter(([k]) => k === name).map(([, v]) => v);

function textOf(v: string | Item | undefined): string | null {
  return typeof v === 'string' ? htmlText(v) : null;
}

const firstText = (item: Item, name: string): string | null => textOf(valuesOf(item, name).find((v) => typeof v === 'string'));

function nameOf(v: string | Item | undefined): string | null {
  if (v === undefined) return null;
  return typeof v === 'string' ? htmlText(v) : firstText(v, 'name');
}

function gtinOf(p: Item): string | null {
  for (const k of GTIN_KEYS) {
    const g = gtinFrom(firstText(p, k));
    if (g !== null) return g;
  }
  return null;
}

function imagesOf(p: Item, base: string): readonly string[] {
  const urls = new Set<string>();
  for (const v of valuesOf(p, 'image')) {
    if (urls.size >= MAX_IMAGES) break;
    const raw = typeof v === 'string' ? htmlText(v) : (firstText(v, 'url') ?? firstText(v, 'contentUrl'));
    const u = raw === null ? null : absUrl(raw, base);
    if (u !== null) urls.add(u);
  }
  return [...urls];
}

function offerOf(o: Item, base: string, aggregate: boolean): OfferRecord | null {
  let price = (aggregate ? priceOf(firstText(o, 'lowPrice')) : null) ?? priceOf(firstText(o, 'price'));
  let cur = currencyOf(firstText(o, 'priceCurrency'));
  if (price === null) {
    const spec = [...new Set(valuesOf(o, 'priceSpecification'))].slice(0, MAX_PRICE_SPECS).find(
      (s): s is Item => typeof s !== 'string' && valuesOf(s, 'priceType').length === 0 && priceOf(firstText(s, 'price')) !== null,
    );
    if (spec !== undefined) {
      price = priceOf(firstText(spec, 'price'));
      cur ??= currencyOf(firstText(spec, 'priceCurrency'));
    }
  }
  if (price === null || cur === null) return null;
  const url = firstText(o, 'url');
  return {
    price,
    priceCurrency: cur,
    availability: availabilityOf(firstText(o, 'availability')),
    seller: nameOf(valuesOf(o, 'seller')[0]),
    url: url === null ? null : absUrl(url, base),
  };
}

function offersOf(p: Item, base: string, onDrop?: () => void): readonly OfferRecord[] {
  const out: OfferRecord[] = [];
  const push = (r: OfferRecord | null): void => { if (r !== null) out.push(r); else onDrop?.(); };
  for (const v of valuesOf(p, 'offers')) {
    if (typeof v === 'string') continue;
    if (isType(v, 'Offer')) push(offerOf(v, base, false));
    else if (isType(v, 'AggregateOffer')) {
      const inner = valuesOf(v, 'offers').filter((i): i is Item => typeof i !== 'string' && isType(i, 'Offer'));
      if (inner.length > 0) for (const i of inner) push(offerOf(i, base, false));
      else push(offerOf(v, base, true));
    }
  }
  return out;
}

function productOf(p: Item, input: CaptureInput, onOfferDrop?: () => void): ProductRecord | null {
  const name = firstText(p, 'name');
  if (name === null) return null;
  return {
    name,
    description: clipDescription(firstText(p, 'description')),
    sku: firstText(p, 'sku'),
    gtin: gtinOf(p),
    mpn: firstText(p, 'mpn'),
    brand: nameOf(valuesOf(p, 'brand')[0]),
    category: categoryOf(firstText(p, 'category')),
    images: imagesOf(p, input.url),
    offers: offersOf(p, input.url, onOfferDrop),
    source: { url: input.url, capturedAt: input.capturedAt, extractor: 'microdata' },
  };
}

export const microdataExtractor: Extractor = {
  name: 'microdata',
  extract(input) {
    if (input.contentType !== 'text/html') return [];
    try {
      const out: ProductRecord[] = [];
      for (const item of scan(input.body)) {
        if (out.length >= MAX_PRODUCTS) break;
        try {
          const r = productOf(item, input);
          if (r !== null) out.push(validateProductRecord(r));
        } catch {
          // invalid record: drop it
        }
      }
      return out;
    } catch {
      return [];
    }
  },
};

// Same walk and caps as extract; counts nameless Products and Offers without a usable price and currency.
export function microdataDrops(input: CaptureInput): { readonly products: number; readonly offers: number } {
  let products = 0;
  let offers = 0;
  try {
    if (input.contentType !== 'text/html') return { products, offers };
    let kept = 0;
    for (const item of scan(input.body)) {
      if (kept >= MAX_PRODUCTS) break;
      try {
        const r = productOf(item, input, () => { offers++; });
        if (r === null) products++;
        else {
          validateProductRecord(r);
          kept++;
        }
      } catch {
        // invalid record: not counted
      }
    }
  } catch {
    // never throws
  }
  return { products, offers };
}
