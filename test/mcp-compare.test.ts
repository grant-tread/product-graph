import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureToGraphs } from '../src/pipeline.ts';
import { openStore } from '../src/store/sqlite.ts';
import { ValidationError } from '../src/validate.ts';
import { handleMessage } from '../src/mcp/server.ts';
import { tempDir } from './temp-dir.ts';

const LAMP = 'product:gtin:04006381333931';
const ROOT = new URL('..', import.meta.url);
const body = readFileSync(new URL('fixtures/lamp-2026-11-01.html', ROOT), 'utf8');

/** Each url is captured as its own shop (the seller name is rewritten per capture). */
function makeStore(urls: readonly string[]) {
  const store = openStore(join(tempDir('pg-cmp-'), 'p.db'));
  urls.forEach((url, i) => {
    const b = i === 0 ? body : body.replace('Example Home', `Other Shop ${i}`);
    for (const g of captureToGraphs({ url, capturedAt: `2026-11-0${i + 1}T10:00:00.000Z`, contentType: 'text/html', body: b })) store.merge(g);
  });
  return store;
}
const rpcOn = (reader: any, msg: unknown) => handleMessage(reader, msg) as any;
const callOn = (reader: any, name: string, args?: unknown) =>
  rpcOn(reader, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

const one = makeStore(['https://shop.example.com/p/aurora-table-lamp']);

test('tools/list advertises compare_offers fourth', () => {
  const { tools } = rpcOn(one, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  assert.deepEqual(tools.map((t: any) => t.name), ['get_product', 'search_products', 'price_history', 'compare_offers']);
  const t = tools[3];
  assert.deepEqual(t.inputSchema, {
    type: 'object', properties: { productId: { type: 'string', minLength: 1, maxLength: 500 } },
    required: ['productId'], additionalProperties: false,
  });
  assert.deepEqual(t.annotations, tools[0].annotations);
  assert.match(t.description, /latest offer per shop/);
  assert.match(t.description, /never converted/);
  assert.match(t.description, /capturedAt/);
  assert.match(tools[0].description, /'@id'.*canonical/);
});

test('initialize reports 0.6.0 and mentions compare_offers', () => {
  const r = rpcOn(one, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }).result;
  assert.equal(r.serverInfo.version, '0.6.0');
  assert.match(r.instructions, /compare_offers/);
});

test('compare_offers succeeds on the lamp', () => {
  const r = callOn(one, 'compare_offers', { productId: LAMP }).result;
  assert.equal(r.isError, undefined);
  const c = JSON.parse(r.content[0].text);
  assert.equal(c.productId, LAMP);
  assert.ok(c.currencies.length >= 1 && c.currencies[0].offers.length >= 1);
});

test('compare_offers rejects bad arguments and unknown ids', () => {
  const cases: [unknown, RegExp][] = [
    [{ productId: 'nope' }, /^product not found: nope$/],
    [{}, /productId/],
    [{ productId: '' }, /productId/],
    [{ productId: 'x'.repeat(501) }, /productId/],
    [{ productId: 5 }, /productId/],
    [{ productId: LAMP, extra: 1 }, /extra/],
    ['str', /object/],
  ];
  for (const [args, re] of cases) {
    const r = callOn(one, 'compare_offers', args).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, re);
  }
});

test('offers captured under different keys are both returned', () => {
  const two = makeStore(['https://shop.example.com/p/aurora-table-lamp', 'https://other.example.net/lamp']);
  const c = JSON.parse(callOn(two, 'compare_offers', { productId: LAMP }).result.content[0].text);
  const ids = c.currencies.flatMap((x: any) => x.offers.map((o: any) => o.offerId));
  assert.ok(new Set(ids).size >= 2, `expected 2 offers, got ${ids.length}`);
});

test('non-validation exceptions are masked', () => {
  const boom = { ...one, getNode: () => { throw new Error('SELECT secret FROM nodes'); } };
  for (const name of ['get_product', 'compare_offers']) {
    const r = callOn(boom, name, { productId: 'x' }).result;
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, 'internal error');
    assert.ok(!r.content[0].text.includes('SELECT'));
  }
});

test('validation errors keep their message', () => {
  const bad = { ...one, findNodes: () => { throw new ValidationError('limit: must be a finite number'); } };
  const r = callOn(bad, 'search_products', { query: 'x' }).result;
  assert.equal(r.content[0].text, 'limit: must be a finite number');
});

test('compare_offers shows borrowedFrom for an offer taken from another extractor', () => {
  const MD = '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Shirt</span><meta itemprop="sku" content="S1"></div>';
  const OG = '<meta property="og:type" content="product"><meta property="og:title" content="Shirt | Shop"><meta property="product:price:amount" content="93.00"><meta property="product:price:currency" content="USD">';
  const store = openStore(join(tempDir('pg-cmp-'), 'b.db'));
  for (const g of captureToGraphs({ url: 'https://shop.example.com/p/shirt', capturedAt: '2026-12-01T10:00:00.000Z', contentType: 'text/html', body: `<html><head>${MD}${OG}</head></html>` })) store.merge(g);
  const id = store.findNodes({ type: 'Product' })[0]!.id;
  const text = callOn(store, 'compare_offers', { productId: id }).result.content[0].text;
  assert.match(text, /"borrowedFrom":"opengraph"/);
});
