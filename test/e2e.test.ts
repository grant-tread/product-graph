import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { captureToGraphs } from '../src/pipeline.ts';
import { saveLocalGraph, loadLocalGraph } from '../src/graph/file.ts';
import { openStore } from '../src/store/sqlite.ts';
import { getProduct, searchProducts, priceHistory } from '../src/query.ts';

test('cli runs through a symlinked path and is inert when imported', async () => {
  const link = join(mkdtempSync(join(tmpdir(), 'pg-link-')), 'repo');
  symlinkSync(fileURLToPath(ROOT), link);
  const r = spawnSync('node', [join(link, 'src/cli.ts'), 'bogus'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage:/);

  const imp = spawnSync('node', ['-e', "await import('./src/cli.ts')"], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(imp.status, 0);
  assert.equal(imp.stderr.replace(/.*ExperimentalWarning.*\n|.*trace-warnings.*\n/g, ''), '');
  assert.equal(imp.stdout, '');
});

const LAMP ='product:gtin:04006381333931';
const ROOT = new URL('..', import.meta.url);
const fixture = (n: string) => readFileSync(new URL(`fixtures/${n}`, ROOT), 'utf8');

test('end to end: fixtures -> graph files -> sqlite -> schema.org', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-e2e-'));
  const dbPath = join(dir, 'p.db');

  const roundTrip = (
    name: string,
    url: string,
    capturedAt: string,
    contentType: 'text/html' | 'application/json',
    tag: string,
  ) =>
    captureToGraphs({ url, capturedAt, contentType, body: fixture(name) }).map((g, i) => {
      const p = join(dir, `${tag}-${i}.graph.json`);
      saveLocalGraph(g, p);
      return loadLocalGraph(p);
    });

  const lamp1 = roundTrip('lamp-2026-11-01.html', 'https://shop.example.com/p/aurora-table-lamp', '2026-11-01T10:00:00.000Z', 'text/html', 'l1');
  const lamp2 = roundTrip('lamp-2026-11-15.html', 'https://shop.example.com/p/aurora-table-lamp?utm_source=news#reviews', '2026-11-15T10:00:00.000Z', 'text/html', 'l2');
  assert.equal(lamp1.length, 1);
  assert.equal(lamp2.length, 1);

  let store = openStore(dbPath);
  for (const g of [...lamp1, ...lamp2]) store.merge(g);
  store.close();

  store = openStore(dbPath); // reopened
  try {
    const p = getProduct(store, LAMP)!;
    assert.equal(p.name, 'Aurora Table Lamp');
    assert.equal(p.brand?.name, 'Lumina');
    assert.equal(p.category, 'Lighting > Table Lamps');
    assert.equal(p.image?.length, 2);
    assert.equal(p.offers.length, 1);
    assert.equal(p.offers[0]!.price, '39.99');
    assert.equal(p.offers[0]!.seller?.name, 'Example Home');

    assert.deepEqual(priceHistory(store, LAMP).map((o) => o.price), ['49.99', '39.99']);
    assert.equal(store.findNodes({ type: 'WebPage' }).length, 1);

    const before = store.stats();
    for (const g of [...lamp1, ...lamp2]) store.merge(g);
    assert.deepEqual(store.stats(), before);

    const chair = roundTrip('chair-client-output.json', 'https://chairs.example.org/products/fjord', '2026-11-20T09:00:00.000Z', 'application/json', 'c');
    for (const g of chair) store.merge(g);
    const found = searchProducts(store, 'fjord');
    assert.equal(found.length, 1);
    assert.equal(found[0]!['@id'], 'product:mpn:nordsit:fj900-blk');
    assert.equal(found[0]!.offers[0]!.seller?.name, 'chairs.example.org');
    assert.equal(found[0]!.offers[0]!.price, '199');
  } finally {
    store.close();
  }

  const none = captureToGraphs({
    url: 'https://shop.example.com/blog/lighting-tips',
    capturedAt: '2026-11-01T10:00:00.000Z',
    contentType: 'text/html',
    body: fixture('no-product.html'),
  });
  assert.equal(none.length, 0);

  const out = execFileSync('node', ['src/cli.ts', 'history', LAMP, '--db', dbPath], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.equal(JSON.parse(out).length, 2);
});
