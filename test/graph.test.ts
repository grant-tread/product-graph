import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProductRecord } from '../src/types.ts';
import { ValidationError } from '../src/validate.ts';
import { canonicalUrl, hash16, slug } from '../src/graph/ids.ts';
import { buildLocalGraph } from '../src/graph/build.ts';
import { loadLocalGraph, saveLocalGraph } from '../src/graph/file.ts';

const lamp = (url: string, capturedAt: string, price: string): ProductRecord => ({
  name: 'Aurora Table Lamp', description: 'Dimmable LED table lamp with a linen shade.',
  sku: 'AUR-TL-01', gtin: '04006381333931', mpn: 'ATL-100', brand: 'Lumina',
  category: ['Lighting', 'Table Lamps'],
  images: ['https://shop.example.com/img/aurora-1.jpg', 'https://shop.example.com/img/aurora-2.jpg'],
  offers: [{ price, priceCurrency: 'USD', availability: 'InStock', seller: 'Example Home',
    url: 'https://shop.example.com/p/aurora-table-lamp' }],
  source: { url, capturedAt, extractor: 'jsonld' },
});
const lamp1 = lamp('https://shop.example.com/p/aurora-table-lamp', '2026-11-01T10:00:00.000Z', '49.99');
const lamp2 = lamp('https://shop.example.com/p/aurora-table-lamp?utm_source=news#reviews', '2026-11-15T10:00:00.000Z', '39.99');
const chair: ProductRecord = {
  name: 'Fjord Office Chair', description: null, sku: 'FJ-900', gtin: null, mpn: 'FJ900-BLK', brand: 'Nordsit',
  category: [], images: ['https://chairs.example.org/img/fjord.jpg'],
  offers: [{ price: '199', priceCurrency: 'EUR', availability: 'OutOfStock', seller: null, url: null }],
  source: { url: 'https://chairs.example.org/products/fjord', capturedAt: '2026-11-20T09:00:00.000Z', extractor: 'jsonld' },
};
const bare = (over: Partial<ProductRecord>): ProductRecord => ({
  name: 'Thing', description: null, sku: null, gtin: null, mpn: null, brand: null,
  category: [], images: [], offers: [],
  source: { url: 'https://shop.example.com/x/thing/', capturedAt: '2026-11-01T10:00:00.000Z', extractor: 'jsonld' },
  ...over,
});

const ids = (g: ReturnType<typeof buildLocalGraph>, type: string) => g.nodes.filter((n) => n.type === type).map((n) => n.id);

test('id helpers', () => {
  assert.equal(slug('  Nordsit & Co. Ünï '), 'nordsit-co-ünï');
  assert.equal(slug('Ü'), 'ü');
  assert.match(slug('!!!'), /^h[0-9a-f]{16}$/);
  assert.equal(slug('Café Lamp'), slug('CAFÉ  lamp'));
  assert.equal(hash16('a'), 'ca978112ca1bbdca');
  assert.equal(canonicalUrl('https://Shop.Example.com/p/x/?utm_source=a&id=1&ref=z#f'), 'https://shop.example.com/p/x?id=1');
  assert.equal(canonicalUrl('https://shop.example.com/'), 'https://shop.example.com/');
});

test('lamp record builds the full graph', () => {
  const g = buildLocalGraph(lamp1);
  assert.deepEqual(ids(g, 'Product'), ['product:gtin:04006381333931']);
  for (const t of ['Brand', 'Category', 'WebPage', 'Offer', 'Organization', 'CaptureEvent']) assert.equal(ids(g, t).length, 1, t);
  assert.equal(ids(g, 'ImageObject').length, 2);
  assert.deepEqual(ids(g, 'Category'), ['category:lighting/table-lamps']);
  assert.deepEqual(ids(g, 'Organization'), ['org:example-home']);
  const type = (id: string) => g.nodes.find((n) => n.id === id)!.type;
  const kinds = new Set(g.edges.map((e) => `${type(e.from)}.${e.type}.${type(e.to)}`));
  for (const k of ['Product.brand.Brand', 'Product.category.Category', 'Product.image.ImageObject', 'Product.offers.Offer',
    'Offer.seller.Organization', 'Product.mainEntityOfPage.WebPage', 'CaptureEvent.observed.Product',
    'CaptureEvent.observed.Offer', 'CaptureEvent.capturedFrom.WebPage']) assert.ok(kinds.has(k), k);
  assert.deepEqual(g.nodes.find((n) => n.type === 'CaptureEvent')!.props.record, lamp1);
});

test('second capture keeps Product and WebPage ids, new Offer and CaptureEvent ids', () => {
  const a = buildLocalGraph(lamp1);
  const b = buildLocalGraph(lamp2);
  for (const t of ['Product', 'WebPage', 'Brand', 'Organization']) assert.deepEqual(ids(a, t), ids(b, t), t);
  for (const t of ['Offer', 'CaptureEvent']) assert.notDeepEqual(ids(a, t), ids(b, t), t);
  assert.equal(b.sourceUrl, lamp2.source.url);
});

test('chair record', () => {
  const g = buildLocalGraph(chair);
  assert.deepEqual(ids(g, 'Product'), ['product:mpn:nordsit:fj900-blk']);
  assert.equal(g.nodes.find((n) => n.type === 'Organization')!.props.name, 'chairs.example.org');
  assert.equal(g.nodes.find((n) => n.type === 'Offer')!.props.url, 'https://chairs.example.org/products/fjord');
  assert.equal(ids(g, 'Category').length, 0);
});

test('identifier fallbacks', () => {
  assert.deepEqual(ids(buildLocalGraph(bare({ sku: 'AB 1' })), 'Product'), ['product:sku:shop.example.com:ab-1']);
  assert.deepEqual(ids(buildLocalGraph(bare({})), 'Product'), [`product:url:${hash16('https://shop.example.com/x/thing')}`]);
});

test('non-ASCII brands with the same mpn do not collide', () => {
  const a = buildLocalGraph(bare({ brand: 'ソニー', mpn: 'A100' }));
  const b = buildLocalGraph(bare({ brand: 'キヤノン', mpn: 'A100' }));
  assert.notDeepEqual(ids(a, 'Product'), ids(b, 'Product'));
  assert.notDeepEqual(ids(a, 'Brand'), ids(b, 'Brand'));
});

test('sparse record builds a valid graph', () => {
  const g = buildLocalGraph(bare({}));
  assert.deepEqual(g.nodes.map((n) => n.type).sort(), ['CaptureEvent', 'Product', 'WebPage']);
  assert.equal(g.edges.length, 3);
  assert.deepEqual(g.nodes.find((n) => n.type === 'Product')!.props, { name: 'Thing', url: 'https://shop.example.com/x/thing' });
});

test('save then load round-trips; tampered file throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const path = join(dir, 'sub', 'g.json');
  const g = buildLocalGraph(lamp1);
  saveLocalGraph(g, path);
  assert.deepEqual(loadLocalGraph(path), g);
  const tampered = JSON.parse(readFileSync(path, 'utf8'));
  tampered.nodes[0].props.name = null;
  writeFileSync(path, JSON.stringify(tampered));
  assert.throws(() => loadLocalGraph(path), ValidationError);
});

test('two junk-mpn listings share no Product node id', () => {
  const a = buildLocalGraph(bare({ brand: 'Lumina', mpn: 'N/A', source: { ...bare({}).source, url: 'https://shop.example.com/a' } }));
  const b = buildLocalGraph(bare({ brand: 'Lumina', mpn: 'N/A', source: { ...bare({}).source, url: 'https://shop.example.com/b' } }));
  const [ia] = ids(a, 'Product');
  const [ib] = ids(b, 'Product');
  assert.notEqual(ia, ib);
  assert.match(ia, /^product:url:/);
});
