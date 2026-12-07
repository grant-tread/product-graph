import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { ValidationError, validateCaptureInput, validateLocalGraph, validateProductRecord } from '../src/validate.ts';

const fixture = (name: string): string => new URL(`../fixtures/${name}`, import.meta.url).pathname;

const capture = {
  url: 'https://shop.example.com/p/aurora-table-lamp',
  capturedAt: '2026-11-01T10:00:00.000Z',
  contentType: 'text/html',
  body: '<html></html>',
};

const record = {
  name: 'Aurora Table Lamp',
  description: null,
  sku: 'AUR-TL-01',
  gtin: '04006381333931',
  mpn: null,
  brand: 'Lumina',
  category: ['Lighting', 'Table Lamps'],
  images: ['https://shop.example.com/img/aurora-1.jpg'],
  offers: [{ price: '49.99', priceCurrency: 'USD', availability: 'InStock', seller: null, url: null }],
  source: { url: capture.url, capturedAt: capture.capturedAt, extractor: 'jsonld' },
};

const graph = {
  version: 1,
  capturedAt: capture.capturedAt,
  sourceUrl: capture.url,
  nodes: [
    { id: 'product:gtin:04006381333931', type: 'Product', props: { name: 'Aurora Table Lamp' } },
    { id: 'brand:lumina', type: 'Brand', props: { name: 'Lumina' } },
  ],
  edges: [
    {
      id: 'product:gtin:04006381333931|brand|brand:lumina',
      type: 'brand',
      from: 'product:gtin:04006381333931',
      to: 'brand:lumina',
    },
  ],
};

const rejects = (fn: () => unknown, field: string): void =>
  assert.throws(fn, (e: unknown) => e instanceof ValidationError && e.message.includes(field));

test('accepts valid inputs and returns the same object', () => {
  assert.equal(validateCaptureInput(capture), capture);
  assert.equal(validateProductRecord(record), record);
  assert.equal(validateLocalGraph(graph), graph);
});

test('CaptureInput rejects bad capturedAt and non-http url', () => {
  rejects(() => validateCaptureInput({ ...capture, capturedAt: '2026-11-01T10:00:00Z' }), 'capturedAt');
  rejects(() => validateCaptureInput({ ...capture, url: 'ftp://shop.example.com/x' }), 'url');
  rejects(() => validateCaptureInput({ ...capture, contentType: 'text/plain' }), 'contentType');
});

test('ProductRecord rejects price 49,99 and 13-digit gtin', () => {
  const badPrice = { ...record, offers: [{ ...record.offers[0], price: '49,99' }] };
  rejects(() => validateProductRecord(badPrice), 'offers[0].price');
  rejects(() => validateProductRecord({ ...record, gtin: '4006381333931' }), 'gtin');
});

test('LocalGraph rejects missing edge target, wrong prefix, duplicates, bad edge id', () => {
  rejects(() => validateLocalGraph({ ...graph, edges: [{ ...graph.edges[0], id: 'product:gtin:04006381333931|brand|brand:nope', to: 'brand:nope' }] }), 'missing node');
  const wrongPrefix = { ...graph, nodes: [{ ...graph.nodes[0] }, { ...graph.nodes[1], id: 'org:lumina' }] };
  rejects(() => validateLocalGraph({ ...wrongPrefix, edges: [] }), 'must start with');
  rejects(() => validateLocalGraph({ ...graph, nodes: [graph.nodes[0], graph.nodes[0]] }), 'duplicate node id');
  rejects(() => validateLocalGraph({ ...graph, edges: [{ ...graph.edges[0], id: 'wrong' }] }), 'from|type|to');
});

test('LocalGraph rejects unknown/duplicate edges, bad version, null props, __proto__ type', () => {
  const e = graph.edges[0];
  rejects(() => validateLocalGraph({ ...graph, edges: [{ ...e, type: 'bogus', id: `${e.from}|bogus|${e.to}` }] }), 'EdgeType');
  rejects(() => validateLocalGraph({ ...graph, edges: [e, e] }), 'duplicate edge id');
  rejects(() => validateLocalGraph({ ...graph, version: '1' }), 'version');
  rejects(
    () => validateLocalGraph({ ...graph, nodes: [{ ...graph.nodes[0], props: { name: null } }, graph.nodes[1]] }),
    'props.name',
  );
  const proto = { id: '[object Object]x', type: '__proto__', props: {} };
  rejects(() => validateLocalGraph({ ...graph, nodes: [proto], edges: [] }), 'NodeType');
});

test('ProductRecord rejects missing field and duplicate images; non-objects throw ValidationError', () => {
  const { sku: _sku, ...noSku } = record;
  rejects(() => validateProductRecord(noSku), 'sku');
  const img = record.images[0];
  rejects(() => validateProductRecord({ ...record, images: [img, img] }), 'images');
  for (const bad of [null, 'x']) {
    rejects(() => validateCaptureInput(bad), 'CaptureInput');
    rejects(() => validateProductRecord(bad), 'ProductRecord');
    rejects(() => validateLocalGraph(bad), 'LocalGraph');
  }
});

test('fixtures exist and lamps carry the GTIN', () => {
  for (const f of ['lamp-2026-11-01.html', 'lamp-2026-11-15.html', 'chair-client-output.json', 'no-product.html']) {
    assert.ok(existsSync(fixture(f)), f);
  }
  for (const f of ['lamp-2026-11-01.html', 'lamp-2026-11-15.html']) {
    assert.ok(readFileSync(fixture(f), 'utf8').includes('4006381333931'), f);
  }
});
