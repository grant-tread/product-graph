import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCatalog, pageId, renderPages, stalePrice } from '../src/bench/corpus.ts';
import { estTokens, jsonLdText, priceIndex, visibleText } from '../src/bench/tokens.ts';
import { AVAILABILITY_TEXT } from '../src/bench/types.ts';
import type { Catalog } from '../src/bench/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { comparePrice } from '../src/price.ts';

const raw: unknown = JSON.parse(readFileSync(new URL('../bench/catalog.json', import.meta.url), 'utf8'));
const catalog = loadCatalog(raw);
const pages = renderPages(catalog);
const clone = (): any => structuredClone(raw);
const capture = (p: { url: string; capturedAt: string; html: string }) =>
  ({ url: p.url, capturedAt: p.capturedAt, contentType: 'text/html', body: p.html }) as const;

test('shipped catalog meets every S6 contents rule', () => {
  assert.equal(catalog.shops.length, 3);
  assert.deepEqual(catalog.shops.map((x) => x.host.split('.').pop()).sort(), ['com', 'net', 'org']);
  assert.ok(catalog.shops.every((x) => /\.example\.(com|org|net)$/.test(x.host)));
  assert.ok(catalog.products.length >= 12);
  const counts: Record<string, number> = {};
  const currencies = new Set<string>();
  let eurProducts = 0;
  let cheapestNotFirst = 0;
  for (const p of catalog.products) {
    assert.ok(p.offers.length >= 2 && p.offers.length <= 3);
    assert.match(p.gtin, /^2\d{12}$/);
    for (const o of p.offers) {
      counts[o.profile] = (counts[o.profile] ?? 0) + 1;
      currencies.add(o.currency);
    }
    assert.equal(new Set(p.offers.map((o) => o.availability)).size, p.offers.length, p.key);
    if (p.offers.every((o) => o.currency === 'EUR')) eurProducts++;
    const prices = p.offers.map((o) => o.price);
    if (prices.some((x) => comparePrice(x, prices[0]!) < 0)) cheapestNotFirst++;
  }
  for (const k of ['jsonld', 'microdata', 'og', 'bloated']) assert.ok(counts[k]! >= 3, k);
  assert.equal(counts['broken'], 3);
  assert.ok(currencies.has('USD') && currencies.has('EUR'));
  assert.ok(eurProducts >= 3);
  assert.ok(cheapestNotFirst >= 4);
});

test('loadCatalog rejects each rule', () => {
  const cases: ReadonlyArray<readonly [string, (c: any) => void, RegExp]> = [
    ['duplicate product key', (c) => { c.products[1].key = c.products[0].key; }, /duplicate product key/],
    ['duplicate shop host', (c) => { c.shops[1].host = c.shops[0].host; }, /duplicate shop host/],
    ['duplicate shop name', (c) => { c.shops[1].name = c.shops[0].name; }, /duplicate shop name/],
    ['host with a space', (c) => { c.shops[0].host = 'bad host'; }, /shop host bad host is not a valid host name/],
    ['space in the first host label', (c) => { c.shops[0].host = 'bad host.com'; for (const o of c.products.flatMap((x: any) => x.offers)) if (o.shop === 'alpine.example.com') o.shop = 'bad host.com'; }, /shop host bad host\.com is not a valid host name/],
    ['host without a dot', (c) => { c.shops[0].host = 'localhost'; }, /shop host localhost is not a valid host name/],
    ['host in capitals', (c) => { c.shops[0].host = 'Alpine.example.com'; }, /shop host Alpine\.example\.com is not a valid host name/],
    ['unknown offer shop', (c) => { c.products[0].offers[0].shop = 'nope.example.com'; }, /offers\[0\]\.shop nope\.example\.com is not a catalog shop/],
    ['two offers one shop', (c) => { c.products[0].offers[1].shop = c.products[0].offers[0].shop; }, /two offers from one shop/],
    ['bad gtin check digit', (c) => { c.products[0].gtin = c.products[0].gtin.slice(0, 12) + ((Number(c.products[0].gtin[12]) + 1) % 10); }, /gtin must be 13 digits with a valid check digit/],
    ['14-digit gtin', (c) => { c.products[0].gtin = '40063810001305'; }, /gtin must be 13 digits with a valid check digit/],
    ['duplicate gtin', (c) => { c.products[1].gtin = c.products[0].gtin; }, /duplicate gtin/],
    ['duplicate price within a product', (c) => { c.products[0].offers[1].price = c.products[0].offers[0].price; }, /duplicate price/],
    ["price equal to another product's price", (c) => { c.products[1].offers[0].price = c.products[0].offers[0].price; }, /duplicate price/],
    ['stale price equals a price', (c) => { c.products[0].offers[1].price = stalePrice(c.products[0].offers[0].price); }, /stalePrice of .* equals another price/],
    ['price equal to stale of another product', (c) => { c.products[1].offers[0].price = stalePrice(c.products[0].offers[0].price); }, /stalePrice of .* equals another price/],
    ['price with one decimal', (c) => { c.products[0].offers[0].price = '59.0'; }, /price must look like 59\.00/],
    ['price without decimals', (c) => { c.products[0].offers[0].price = '59'; }, /price must look like 59\.00/],
    ['price with a leading zero', (c) => { c.products[0].offers[0].price = '059.00'; }, /price must look like 59\.00/],
    ['capturedAt without ms', (c) => { c.capturedAt = '2026-01-01T00:00:00Z'; }, /capturedAt must be an ISO/],
    ['capturedAt impossible date', (c) => { c.capturedAt = '2026-02-30T00:00:00.000Z'; }, /capturedAt must be an ISO/],
    ['lower-case currency', (c) => { for (const o of c.products[0].offers) o.currency = 'usd'; }, /currency must be 3 capital letters/],
    ['empty offers', (c) => { c.products[0].offers = []; }, /products\[0\]\.offers must not be empty/],
    ['mixed currencies in a product', (c) => { c.products[0].offers[1].currency = c.products[0].offers[0].currency === 'USD' ? 'EUR' : 'USD'; }, /offers must share one currency/],
    ['repeated availability in a product', (c) => { c.products[0].offers[1].availability = c.products[0].offers[0].availability; }, /products\[0\] offers must have distinct availability/],
    ['bad availability', (c) => { c.products[0].offers[0].availability = 'Gone'; }, /availability Gone is unknown/],
    ['bad profile', (c) => { c.products[0].offers[0].profile = 'xml'; }, /profile xml is unknown/],
    ['key with a space', (c) => { c.products[0].key = 'ok key'; }, /products\[0\]\.key must match/],
    ['key in capitals', (c) => { c.products[0].key = 'Ok'; }, /products\[0\]\.key must match/],
    ['blank name', (c) => { c.products[0].name = '  '; }, /products\[0\]\.name must be a non-empty string/],
    ['name with a double space', (c) => { c.products[0].name = 'A  B'; }, /products\[0\]\.name must be a non-empty string/],
    ['name with surrounding space', (c) => { c.products[0].name = ' A B'; }, /products\[0\]\.name must be a non-empty string/],
    ['name with a tab', (c) => { c.products[0].name = 'A\tB'; }, /products\[0\]\.name must be a non-empty string/],
    ['name with U+2028', (c) => { c.products[0].name = 'A\u2028B'; }, /products\[0\]\.name must be a non-empty string/],
    ['brand with a double space', (c) => { c.products[0].brand = 'A  B'; }, /products\[0\]\.brand must be a non-empty string/],
    ['mpn with a double space', (c) => { c.products[0].mpn = 'A  B'; }, /products\[0\]\.mpn must be a non-empty string/],
    ['sku with a double space', (c) => { c.products[0].offers[0].sku = 'A  B'; }, /offers\[0\]\.sku must be a non-empty string/],
    ['description with a double space', (c) => { c.products[0].description = 'A  B'; }, /products\[0\]\.description must be a non-empty string/],
    ['category item with a double space', (c) => { c.products[0].category = ['A  B']; }, /products\[0\]\.category must hold clean strings/],
    ['shop name with a double space', (c) => { c.shops[0].name = 'A  B'; }, /shops\[0\]\.name must be a non-empty string/],
    ['category item with >', (c) => { c.products[0].category = ['A > B']; }, /products\[0\]\.category must hold clean strings/],
    ['category item not a string', (c) => { c.products[0].category = [1]; }, /products\[0\]\.category must hold clean strings/],
    ['missing offer sku', (c) => { delete c.products[0].offers[0].sku; }, /offers\[0\]\.sku must be a non-empty string/],
    ['missing shop name', (c) => { delete c.shops[0].name; }, /shops\[0\]\.name must be a non-empty string/],
    ['missing description', (c) => { delete c.products[0].description; }, /products\[0\]\.description must be a non-empty string/],
    ['products not an array', (c) => { c.products = {}; }, /products must be an array/],
  ];
  for (const bad of [null, [], 'x', 5]) assert.throws(() => loadCatalog(bad), /object/);
  for (const [label, mutate, re] of cases) {
    const c = clone();
    mutate(c);
    assert.throws(() => loadCatalog(c), re, label);
  }
});

test('stalePrice', () => {
  assert.equal(stalePrice('59.00'), '64.00');
  assert.equal(stalePrice('0.99'), '5.99');
  assert.equal(stalePrice('1999.95'), '2004.95');
  assert.equal(stalePrice('0.00'), '5.00');
  assert.throws(() => stalePrice('59.0'));
  assert.throws(() => stalePrice('059.00'));
  assert.equal(pageId('k', 'h.example.com'), 'k@h.example.com');
});

test('renderPages is deterministic and ordered', () => {
  const again = renderPages(loadCatalog(clone()));
  assert.deepEqual(again, pages);
  assert.equal(again.map((p) => p.html).join('\0'), pages.map((p) => p.html).join('\0'));
  const expectedIds = catalog.products.flatMap((p) => p.offers.map((o) => pageId(p.key, o.shop)));
  assert.deepEqual(pages.map((p) => p.id), expectedIds);
  assert.equal(pages[0]!.url, `https://${catalog.products[0]!.offers[0]!.shop}/p/${catalog.products[0]!.key}`);
  assert.equal(pages[0]!.capturedAt, catalog.capturedAt);
});

test('every page shows name, shop, price, availability in its visible text, price first by number', () => {
  for (const page of pages) {
    const p = catalog.products.find((x) => x.key === page.productKey)!;
    const o = p.offers.find((x) => x.shop === page.shop)!;
    const shopName = catalog.shops.find((s) => s.host === page.shop)!.name;
    const text = visibleText(page.html);
    assert.ok(text.includes(p.name), page.id);
    assert.ok(text.includes(shopName), page.id);
    assert.ok(text.includes(`${o.price} ${o.currency}`), page.id);
    assert.ok(text.includes(AVAILABILITY_TEXT[o.availability]), page.id);
    assert.match(page.html, new RegExp(`<h1[^>]*>${p.name}</h1>`));
    const at = priceIndex(text, o.price);
    assert.equal(text.slice(at, at + o.price.length + 1 + o.currency.length), `${o.price} ${o.currency}`, page.id);
  }
});

test('profiles extract as specified', () => {
  for (const page of pages) {
    const p = catalog.products.find((x) => x.key === page.productKey)!;
    const o = p.offers.find((x) => x.shop === page.shop)!;
    const r = extractProducts(capture(page))[0];
    assert.ok(r, page.id);
    assert.equal(r.name, p.name);
    const offer = r.offers[0]!;
    const want = page.profile === 'broken' ? stalePrice(o.price) : o.price;
    assert.equal(comparePrice(offer.price, want), 0, page.id);
    assert.equal(offer.priceCurrency, o.currency);
    assert.equal(offer.availability, o.availability);
    assert.equal(r.gtin, page.profile === 'og' ? null : '0' + p.gtin, page.id);
    if (page.profile === 'og') {
      assert.equal(r.mpn, null);
      assert.equal(r.brand, null);
      assert.equal(r.source.extractor, 'opengraph');
    } else {
      assert.equal(r.brand, p.brand);
      assert.equal(r.mpn, p.mpn);
      assert.equal(r.source.extractor, page.profile === 'microdata' ? 'microdata' : 'jsonld');
    }
  }
});

test('broken pages keep the true price in visible text and not the stale one', () => {
  const broken = pages.filter((p) => p.profile === 'broken');
  assert.equal(broken.length, 3);
  for (const page of broken) {
    const o = catalog.products.find((x) => x.key === page.productKey)!.offers.find((x) => x.shop === page.shop)!;
    assert.equal(priceIndex(visibleText(page.html), stalePrice(o.price)), -1);
    assert.ok(page.html.includes(stalePrice(o.price)));
  }
});

test('bloated pages meet both size rules', () => {
  const bloated = pages.filter((p) => p.profile === 'bloated');
  assert.ok(bloated.length >= 3);
  for (const page of bloated) {
    const o = catalog.products.find((x) => x.key === page.productKey)!.offers.find((x) => x.shop === page.shop)!;
    const text = visibleText(page.html);
    assert.ok(priceIndex(text, o.price) >= 32_004, page.id);
    assert.ok(page.html.length >= 50_000, page.id);
    assert.ok(estTokens(text.slice(0, priceIndex(text, o.price))) > 8000);
  }
});

const NASTY = `<b>x</b> & "q" 'a'`;

function fixGtin(g: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(g[i]) * (i % 2 === 0 ? 1 : 3);
  return g.slice(0, 12) + String((10 - (sum % 10)) % 10);
}

/** Explicit catalog: five single-offer products, one per profile, with hostile text in every field. */
function nastyCatalog(): Catalog {
  const profiles = ['jsonld', 'microdata', 'og', 'bloated', 'broken'];
  return loadCatalog({
    capturedAt: '2026-01-15T12:00:00.000Z',
    shops: [
      { host: 'one.example.com', name: `${NASTY} one` },
      { host: 'two.example.org', name: `${NASTY} two` },
    ],
    products: profiles.map((profile, i) => ({
      key: `nasty-${i}`, name: `${NASTY} name ${i}`, brand: `${NASTY} brand`, mpn: `${NASTY} mpn`,
      gtin: fixGtin(`20000000000${i}0`), description: `${NASTY} description`, category: ['Kit & "q"', `Sub 'a' ${i}`],
      offers: [{
        shop: i % 2 === 0 ? 'one.example.com' : 'two.example.org', sku: `${NASTY} sku ${i}`,
        price: `${20 + i}.50`, currency: 'USD', availability: 'InStock', profile,
      }],
    })),
  });
}

test('hostile text is escaped in every field and profile, and still extracts', () => {
  const nc = nastyCatalog();
  const rendered = renderPages(nc);
  assert.equal(rendered.length, 5);
  for (const page of rendered) {
    const p = nc.products.find((x) => x.key === page.productKey)!;
    const shop = nc.shops.find((x) => x.host === page.shop)!;
    const outsideLd = page.html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '');
    assert.ok(!outsideLd.includes('<b>') && !outsideLd.includes('</b>'), `${page.id} raw tag`);
    assert.ok(!/&(?!amp;|lt;|gt;|quot;|#39;)/.test(outsideLd), `${page.id} bare ampersand`);
    assert.ok(outsideLd.includes('&amp;'), page.id);
    assert.ok(outsideLd.includes('&lt;b&gt;x&lt;/b&gt;'), page.id);
    assert.ok(!outsideLd.includes('"q"'), `${page.id} raw quotes`);
    if (page.profile !== 'og' && page.profile !== 'microdata') {
      const ld = jsonLdText(page.html);
      assert.ok(ld.startsWith('{') && !ld.includes('<'), page.id);
      assert.equal(JSON.parse(ld).name, p.name);
    }
    const text = visibleText(page.html);
    assert.ok(text.includes(p.name), page.id);
    assert.ok(text.includes(shop.name), page.id);
    const r = extractProducts(capture(page))[0]!;
    assert.equal(r.name, p.name, page.id);
    assert.equal(r.sku, p.offers[0]!.sku, page.id);
    assert.equal(r.offers[0]!.seller, shop.name, page.id);
    if (page.profile !== 'og') {
      assert.equal(r.brand, p.brand, page.id);
      assert.equal(r.mpn, p.mpn, page.id);
      assert.equal(r.description, p.description, page.id);
      assert.deepEqual(r.category, p.category, page.id);
    }
  }
});

test('JSON-LD of jsonld, bloated and broken pages has the specified shape', () => {
  const ldPages = pages.filter((p) => ['jsonld', 'bloated', 'broken'].includes(p.profile));
  assert.ok(ldPages.length >= 9);
  for (const page of ldPages) {
    const p = catalog.products.find((x) => x.key === page.productKey)!;
    const o = p.offers.find((x) => x.shop === page.shop)!;
    const ld = JSON.parse(jsonLdText(page.html));
    assert.equal(ld['@type'], 'Product');
    assert.equal(ld.gtin13, p.gtin);
    assert.equal(ld.name, p.name);
    assert.equal(ld.sku, o.sku);
    assert.equal(ld.mpn, p.mpn);
    assert.equal(ld.description, p.description);
    assert.equal(ld.brand.name, p.brand);
    assert.deepEqual(ld.category.split(' > '), p.category);
    assert.equal(ld.offers['@type'], 'Offer');
    assert.equal(ld.offers.priceCurrency, o.currency);
    assert.equal(ld.offers.availability, `https://schema.org/${o.availability}`);
    assert.equal(ld.offers.seller.name, catalog.shops.find((x) => x.host === page.shop)!.name);
    assert.equal(ld.offers.url, page.url);
    assert.equal(ld.offers.price, page.profile === 'broken' ? stalePrice(o.price) : o.price);
  }
});

test('extracted sku, seller, url, description and category per profile', () => {
  for (const page of pages) {
    const p = catalog.products.find((x) => x.key === page.productKey)!;
    const o = p.offers.find((x) => x.shop === page.shop)!;
    const shop = catalog.shops.find((x) => x.host === page.shop)!;
    const r = extractProducts(capture(page))[0]!;
    assert.equal(r.sku, o.sku, page.id);
    assert.equal(r.offers[0]!.seller, shop.name, page.id);
    assert.equal(r.offers[0]!.url, page.url, page.id);
    if (page.profile === 'og') {
      assert.equal(r.description, null, page.id);
      assert.deepEqual(r.category, [], page.id);
    } else {
      assert.equal(r.description, p.description, page.id);
      assert.deepEqual(r.category, p.category, page.id);
    }
  }
});
