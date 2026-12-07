import { AVAILABILITY_TEXT, PROFILES } from './types.ts';
import type { Catalog, CatalogOffer, CatalogProduct, CatalogShop, Page, Profile } from './types.ts';

const STALE_DELTA_CENTS = 500n;
const PRICE_RE = /^(0|[1-9]\d*)\.\d{2}$/;
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const CAPTURED_AT_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
// bloated pages: visible text before the price and total HTML must reach these sizes (S6)
const BLOAT_TEXT_BEFORE_PRICE = 33_000;
const BLOAT_TEXT_AFTER_PRICE = 20_000;

/** The price a stale feed would still show: price + 5.00 in integer cents. */
export function stalePrice(price: string): string {
  if (!PRICE_RE.test(price)) throw new Error(`stalePrice: not a two-decimal price: ${price}`);
  const cents = BigInt(price.replace('.', '')) + STALE_DELTA_CENTS;
  const s = cents.toString();
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

export const pageId = (productKey: string, shopHost: string): string => `${productKey}@${shopHost}`;

// ---- validation ----

function bad(msg: string): never {
  throw new Error(`catalog: ${msg}`);
}
const isRec = (v: unknown): v is { readonly [k: string]: unknown } => typeof v === 'object' && v !== null && !Array.isArray(v);
// Text must already be in the form visibleText gives back (collapsed whitespace, trimmed) and non-empty.
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '' && v === v.replace(/\s+/g, ' ').trim();

function rec(v: unknown, what: string): { readonly [k: string]: unknown } {
  return isRec(v) ? v : bad(`${what} must be an object`);
}
function text(o: { readonly [k: string]: unknown }, k: string, what: string): string {
  const v = o[k];
  return isText(v) ? v : bad(`${what}.${k} must be a non-empty string`);
}
function list(v: unknown, what: string): readonly unknown[] {
  return Array.isArray(v) ? v : bad(`${what} must be an array`);
}

/** GS1 mod-10 check of a 13-digit code. */
function gtin13Valid(g: string): boolean {
  if (!/^\d{13}$/.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(g[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(g[12]);
}

function loadOffer(v: unknown, where: string, hosts: ReadonlySet<string>): CatalogOffer {
  const o = rec(v, where);
  const shop = text(o, 'shop', where);
  if (!hosts.has(shop)) bad(`${where}.shop ${shop} is not a catalog shop`);
  const price = text(o, 'price', where);
  if (!PRICE_RE.test(price)) bad(`${where}.price must look like 59.00`);
  const currency = text(o, 'currency', where);
  if (!/^[A-Z]{3}$/.test(currency)) bad(`${where}.currency must be 3 capital letters`);
  const availability = text(o, 'availability', where);
  if (!Object.hasOwn(AVAILABILITY_TEXT, availability)) bad(`${where}.availability ${availability} is unknown`);
  const profile = text(o, 'profile', where);
  if (!(PROFILES as readonly string[]).includes(profile)) bad(`${where}.profile ${profile} is unknown`);
  return {
    shop, sku: text(o, 'sku', where), price, currency,
    availability: availability as CatalogOffer['availability'], profile: profile as Profile,
  };
}

function loadProduct(v: unknown, where: string, hosts: ReadonlySet<string>): CatalogProduct {
  const p = rec(v, where);
  const key = text(p, 'key', where);
  if (!/^[a-z0-9-]+$/.test(key)) bad(`${where}.key must match /^[a-z0-9-]+$/`);
  const gtin = text(p, 'gtin', where);
  if (!gtin13Valid(gtin)) bad(`${where}.gtin must be 13 digits with a valid check digit`);
  const category = list(p['category'], `${where}.category`);
  if (!category.every((c) => isText(c) && !c.includes('>'))) bad(`${where}.category must hold clean strings without '>'`);
  const offers = list(p['offers'], `${where}.offers`).map((o, i) => loadOffer(o, `${where}.offers[${i}]`, hosts));
  if (offers.length === 0) bad(`${where}.offers must not be empty`);
  if (new Set(offers.map((o) => o.shop)).size !== offers.length) bad(`${where} has two offers from one shop`);
  if (new Set(offers.map((o) => o.currency)).size !== 1) bad(`${where} offers must share one currency`);
  if (new Set(offers.map((o) => o.availability)).size !== offers.length) bad(`${where} offers must have distinct availability`);
  return {
    key, name: text(p, 'name', where), brand: text(p, 'brand', where), gtin,
    mpn: text(p, 'mpn', where), description: text(p, 'description', where),
    category: category as readonly string[], offers,
  };
}

function uniqueBy<T>(items: readonly T[], keyOf: (t: T) => string, what: string): void {
  const seen = new Set<string>();
  for (const i of items) {
    const k = keyOf(i);
    if (seen.has(k)) bad(`duplicate ${what} ${k}`);
    seen.add(k);
  }
}

/** Validates an untyped value (the parsed catalog.json) and returns it typed. Throws Error on any violation. */
export function loadCatalog(value: unknown): Catalog {
  const c = rec(value, 'catalog');
  const capturedAt = text(c, 'capturedAt', 'catalog');
  if (!CAPTURED_AT_RE.test(capturedAt) || Number.isNaN(Date.parse(capturedAt)) || new Date(capturedAt).toISOString() !== capturedAt) {
    bad('capturedAt must be an ISO 8601 UTC time with milliseconds');
  }
  const shops: CatalogShop[] = list(c['shops'], 'shops').map((s, i) => {
    const o = rec(s, `shops[${i}]`);
    return { host: text(o, 'host', `shops[${i}]`), name: text(o, 'name', `shops[${i}]`) };
  });
  for (const s of shops) if (!HOST_RE.test(s.host)) bad(`shop host ${s.host} is not a valid host name`);
  uniqueBy(shops, (s) => s.host, 'shop host');
  uniqueBy(shops, (s) => s.name, 'shop name');
  const hosts = new Set(shops.map((s) => s.host));
  const products = list(c['products'], 'products').map((p, i) => loadProduct(p, `products[${i}]`, hosts));
  uniqueBy(products, (p) => p.key, 'product key');
  uniqueBy(products, (p) => p.gtin, 'gtin');
  const prices = products.flatMap((p) => p.offers.map((o) => o.price));
  uniqueBy(prices, (p) => p, 'price');
  const priceSet = new Set(prices);
  for (const p of prices) if (priceSet.has(stalePrice(p))) bad(`stalePrice of ${p} equals another price`);
  return { capturedAt, shops, products };
}

// ---- rendering ----

const ESCAPES: { readonly [c: string]: string } = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
const jsonForScript = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c');

const WORDS = [
  'quality', 'delivery', 'returns', 'warranty', 'service', 'support', 'checkout', 'secure', 'payment', 'account',
  'newsletter', 'gift', 'cards', 'store', 'locator', 'careers', 'press', 'sustainability', 'privacy', 'cookies',
  'terms', 'shipping', 'tracking', 'orders', 'wishlist', 'reviews', 'rewards', 'members', 'offers', 'catalogue',
];

/** Digit-free filler, so it can never be mistaken for a price. Deterministic in `seed`. */
function boilerplate(seed: number, chars: number): string {
  const out: string[] = [];
  let len = 0;
  for (let i = 0; len < chars; i++) {
    const line = Array.from({ length: 12 }, (_, j) => WORDS[(seed + i * 7 + j * 3) % WORDS.length]!).join(' ');
    out.push(`<p>${line}.</p>`);
    len += line.length + 1;
  }
  return out.join('\n');
}

interface Ctx {
  readonly product: CatalogProduct;
  readonly offer: CatalogOffer;
  readonly shop: CatalogShop;
  readonly url: string;
  readonly price: string; // the price the structured data carries
}

function jsonLdBlock(x: Ctx): string {
  const { product: p, offer: o, shop } = x;
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.name,
    description: p.description,
    sku: o.sku,
    gtin13: p.gtin,
    mpn: p.mpn,
    brand: { '@type': 'Brand', name: p.brand },
    category: p.category.join(' > '),
    offers: {
      '@type': 'Offer',
      price: x.price,
      priceCurrency: o.currency,
      availability: `https://schema.org/${o.availability}`,
      seller: { '@type': 'Organization', name: shop.name },
      url: x.url,
    },
  };
  return `<script type="application/ld+json">${jsonForScript(data)}</script>`;
}

function ogMetas(x: Ctx): string {
  const { product: p, offer: o, shop } = x;
  const metas: readonly (readonly [string, string])[] = [
    ['og:type', 'product'], ['og:title', p.name], ['og:site_name', shop.name], ['og:url', x.url],
    ['product:price:amount', x.price], ['product:price:currency', o.currency],
    ['product:availability', o.availability], ['product:retailer_item_id', o.sku],
  ];
  return metas.map(([k, v]) => `<meta property="${k}" content="${esc(v)}">`).join('\n');
}

const PRODUCT_TYPE = 'itemscope itemtype="https://schema.org/Product"';

function microdataBody(x: Ctx): string {
  const { product: p, offer: o, shop } = x;
  return `<main ${PRODUCT_TYPE}>
<h1 itemprop="name">${esc(p.name)}</h1>
<div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
<p class="price"><span itemprop="price">${x.price}</span> <span itemprop="priceCurrency">${o.currency}</span></p>
<link itemprop="availability" href="https://schema.org/${o.availability}">
<meta itemprop="url" content="${esc(x.url)}">
<p>Sold by <span itemprop="seller" itemscope itemtype="https://schema.org/Organization"><span itemprop="name">${esc(shop.name)}</span></span></p>
</div>
<p>${AVAILABILITY_TEXT[o.availability]}</p>
<p>Brand: <span itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">${esc(p.brand)}</span></span></p>
<p itemprop="description">${esc(p.description)}</p>
<meta itemprop="category" content="${esc(p.category.join(' > '))}">
<meta itemprop="sku" content="${esc(o.sku)}">
<meta itemprop="mpn" content="${esc(p.mpn)}">
<meta itemprop="gtin13" content="${p.gtin}">
</main>`;
}

function plainBody(x: Ctx): string {
  const { product: p, offer: o, shop } = x;
  const price = `<p class="price">${o.price} ${o.currency}</p>`;
  const stock = `<p>${AVAILABILITY_TEXT[o.availability]}</p>`;
  const rest = `<p>${esc(p.description)}</p>\n<p>Reference ${esc(o.sku)}</p>`;
  return `<main>\n<h1>${esc(p.name)}</h1>\n<p>Sold by ${esc(shop.name)}</p>\n${price}\n${stock}\n${rest}\n</main>`;
}

function renderOne(catalog: Catalog, product: CatalogProduct, offer: CatalogOffer, seed: number): Page {
  const shop = catalog.shops.find((s) => s.host === offer.shop)!;
  const url = `https://${shop.host}/p/${product.key}`;
  const structuredPrice = offer.profile === 'broken' ? stalePrice(offer.price) : offer.price;
  const x: Ctx = { product, offer, shop, url, price: structuredPrice };
  let head = '';
  let body: string;
  if (offer.profile === 'og') {
    head = ogMetas(x);
    body = plainBody(x);
  } else if (offer.profile === 'microdata') {
    body = microdataBody(x);
  } else {
    head = jsonLdBlock(x);
    body = plainBody(x);
    if (offer.profile === 'bloated') {
      body = `<nav>\n${boilerplate(seed, BLOAT_TEXT_BEFORE_PRICE)}\n</nav>\n${body}\n<footer>\n${boilerplate(seed + 1, BLOAT_TEXT_AFTER_PRICE)}\n</footer>`;
    }
  }
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(product.name)} - ${esc(shop.name)}</title>
${head}
</head>
<body>
<header>${esc(shop.name)}</header>
${body}
</body>
</html>
`;
  return {
    id: pageId(product.key, shop.host), productKey: product.key, shop: shop.host,
    profile: offer.profile, url, capturedAt: catalog.capturedAt, html,
  };
}

/** One page per offer, in catalog product order then offer order. Pure and deterministic. */
export function renderPages(catalog: Catalog): readonly Page[] {
  let seed = 0;
  return catalog.products.flatMap((p) => p.offers.map((o) => renderOne(catalog, p, o, seed++)));
}
