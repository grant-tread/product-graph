import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { captureToGraphs } from '../src/pipeline.ts';
import { openStore } from '../src/store/sqlite.ts';
import { getProduct, searchProducts, priceHistory } from '../src/query.ts';
import { compareOffers } from '../src/compare.ts';
import { handleMessage } from '../src/mcp/server.ts';
import { createMcpHttpServer } from '../src/mcp/http.ts';
import { httpConfig } from '../src/mcp/http-policy.ts';
import type { LocalGraph } from '../src/types.ts';
import type { GraphReader } from '../src/types.ts';

const ROOT = new URL('..', import.meta.url);
const CANON = 'product:gtin:04006381333948';
const MPN = 'product:mpn:brewline:bk-200';
const SKU_A = 'product:sku:shop-a.example.com:a-77';
const GTIN_C = 'product:gtin:04006381333955';

const SHOPS = {
  A: { file: 'shop-a-kettle.html', url: 'https://shop-a.example.com/p/kettle', at: '2026-12-01T10:00:00.000Z' },
  B: { file: 'shop-b-kettle.html', url: 'https://shop-b.example.org/kettle', at: '2026-12-02T10:00:00.000Z' },
  C: { file: 'shop-c-kettle.html', url: 'https://shop-c.example.com/k', at: '2026-12-03T10:00:00.000Z' },
} as const;
type Shop = keyof typeof SHOPS;

const graphsOf = (s: Shop): LocalGraph[] =>
  captureToGraphs({
    url: SHOPS[s].url,
    capturedAt: SHOPS[s].at,
    contentType: 'text/html',
    body: readFileSync(new URL(`fixtures/${SHOPS[s].file}`, ROOT), 'utf8'),
  });

const permutations = <T,>(xs: readonly T[]): T[][] =>
  xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

function buildDb(order: readonly Shop[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'pg-e2e-id-')), 'p.db');
  const store = openStore(path);
  try {
    for (const s of order) for (const g of graphsOf(s)) store.merge(g);
  } finally {
    store.close();
  }
  return path;
}

/** Everything the identity feature affects, as plain data. */
function snapshot(r: GraphReader): unknown {
  return {
    canon: getProduct(r, CANON),
    byMpn: getProduct(r, MPN),
    bySku: getProduct(r, SKU_A),
    c: getProduct(r, GTIN_C),
    search: searchProducts(r, 'kettle'),
    history: priceHistory(r, CANON),
    compare: compareOffers(r, CANON),
  };
}

function withStore<T>(path: string, fn: (r: GraphReader) => T): T {
  const store = openStore(path, { readOnly: true });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

const dbAB = buildDb(['A', 'B']);
const dbBA = buildDb(['B', 'A']);

test('A then B equals B then A across every read path', () => {
  assert.deepEqual(withStore(dbAB, snapshot), withStore(dbBA, snapshot));
});

test('A and B merge into one gtin-keyed product with Shop B cheapest first', () => {
  withStore(dbAB, (r) => {
    const found = searchProducts(r, 'kettle');
    assert.equal(found.length, 1);
    assert.equal(found[0]!['@id'], CANON);
    const cmp = compareOffers(r, CANON)!;
    assert.equal(cmp.productId, CANON);
    assert.deepEqual(cmp.currencies.map((c) => c.priceCurrency), ['USD']);
    assert.deepEqual(
      cmp.currencies[0]!.offers.map((o) => [o.seller, o.price]),
      [['Shop B', '54.50'], ['Shop A', '59.00']],
    );
  });
});

test('old mpn and sku ids resolve to the merged product', () => {
  withStore(dbAB, (r) => {
    for (const id of [MPN, SKU_A]) {
      const p = getProduct(r, id)!;
      assert.equal(p['@id'], CANON);
      assert.ok(p.alternateIds!.includes(id));
      assert.equal(p.offers.length, 2);
    }
  });
});

test('adding C in every one of the 6 orders: three products, mpn id is Shop B alone, results identical', () => {
  const snaps = permutations<Shop>(['A', 'B', 'C']).map((order) => {
    return withStore(buildDb(order), (r) => {
      assert.equal(searchProducts(r, 'kettle').length, 3);
      const mpn = getProduct(r, MPN)!;
      assert.equal(mpn['@id'], MPN);
      assert.deepEqual(mpn.offers.map((o) => o.seller?.name), ['Shop B']);
      assert.equal(getProduct(r, CANON)!.offers.length, 1);
      assert.equal(getProduct(r, GTIN_C)!.offers.length, 1);
      return snapshot(r);
    });
  });
  for (const s of snaps.slice(1)) assert.deepEqual(s, snaps[0]);
});

test('merging everything a second time changes no output', () => {
  const path = buildDb(['A', 'B', 'C']);
  const before = withStore(path, snapshot);
  const store = openStore(path);
  for (const s of ['C', 'A', 'B'] as const) for (const g of graphsOf(s)) store.merge(g);
  store.close();
  assert.deepEqual(withStore(path, snapshot), before);
});

const TOKEN = 'e2e-identity-token-0123456789-abcdef'; // >= 32 characters
const servers: import('node:http').Server[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

test('compare_offers over HTTP on a read-only store matches the direct call', async () => {
  const store = openStore(dbAB, { readOnly: true });
  const server = createMcpHttpServer(store, httpConfig({ port: '0' }, { PRODUCT_GRAPH_HTTP_TOKEN: TOKEN }));
  servers.push(server);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  try {
    const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'compare_offers', arguments: { productId: MPN } } };
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(msg),
    });
    assert.equal(res.status, 200);
    const viaHttp = await res.json();
    assert.deepEqual(viaHttp, handleMessage(store, msg));
    const text = (viaHttp as any).result.content[0].text;
    assert.deepEqual(JSON.parse(text), compareOffers(store, CANON));
  } finally {
    store.close();
  }
});
