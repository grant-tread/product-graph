import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput } from '../src/types.ts';
import { microdataDrops, microdataExtractor } from '../src/extract/microdata.ts';

const U = 'https://shop.example.org/p/x';
const pg = (body: string, over: Partial<CaptureInput> = {}): CaptureInput =>
  ({ url: U, capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body, ...over });
const P = 'itemscope itemtype="https://schema.org/Product"';
const OFFER = 'itemprop="offers" itemscope itemtype="https://schema.org/Offer"';
const nameless = `<div ${P}><div ${OFFER}><meta itemprop="price" content="44"><meta itemprop="priceCurrency" content="CHF"><link itemprop="availability" href="https://schema.org/InStock"></div></div>`;
const withOffer = (o: string) => `<div ${P}><span itemprop="name">W</span>${o}</div>`;
const named = (n: number, o: string) => `<div ${P}><span itemprop="name">N${n}</span>${o}</div>`;
const bad = `<div ${OFFER}><meta itemprop="price" content=""><meta itemprop="priceCurrency" content="EUR"></div>`;
const good = `<div ${OFFER}><meta itemprop="price" content="5.00"><meta itemprop="priceCurrency" content="EUR"></div>`;

// [html, drops [products, offers], extractor [records, offers]]
const cases: ReadonlyArray<readonly [string, string, readonly [number, number], readonly [number, number]]> = [
  ['nameless Product with Offer', nameless, [1, 0], [0, 0]],
  ['empty price', withOffer(`<div ${OFFER}><meta itemprop="price" content=""><meta itemprop="priceCurrency" content="EUR"></div>`), [0, 1], [1, 0]],
  ['AggregateOffer with only currency', withOffer(`<div itemprop="offers" itemscope itemtype="https://schema.org/AggregateOffer"><meta itemprop="priceCurrency" content="EUR"></div>`), [0, 1], [1, 0]],
  ['good Offer', withOffer(good), [0, 0], [1, 1]],
  ['two nameless Products', nameless + nameless, [2, 0], [0, 0]],
  ['AggregateOffer with one priced and one priceless inner Offer', withOffer(`<div itemprop="offers" itemscope itemtype="https://schema.org/AggregateOffer"><div ${OFFER}><meta itemprop="price" content="5.00"><meta itemprop="priceCurrency" content="EUR"></div><div ${OFFER}><meta itemprop="priceCurrency" content="EUR"></div></div>`), [0, 1], [1, 1]],
  ['50 good Products then one nameless', Array.from({ length: 50 }, (_, i) => named(i, good)).join('') + nameless, [0, 0], [50, 50]],
  ['60 named Products each with one priceless Offer', Array.from({ length: 60 }, (_, i) => named(i, bad)).join(''), [0, 50], [50, 0]],
  ['nameless Product in template', `<template>${nameless}</template>`, [0, 0], [0, 0]],
];

for (const [label, html, drops, ext] of cases) {
  test(`microdataDrops: ${label}`, () => {
    assert.deepEqual({ ...microdataDrops(pg(html)) }, { products: drops[0], offers: drops[1] });
    const r = microdataExtractor.extract(pg(html));
    assert.deepEqual([r.length, r.reduce((n, p) => n + p.offers.length, 0)], [...ext]);
  });
}

test('microdataDrops: non-HTML input counts nothing', () => {
  const input = pg(nameless, { contentType: 'application/json' });
  assert.deepEqual({ ...microdataDrops(input) }, { products: 0, offers: 0 });
  assert.equal(microdataExtractor.extract(input).length, 0);
});

test('microdataDrops: hostile repeated nameless Product is fast and a number', () => {
  const input = pg(nameless.repeat(20000));
  const t = Date.now();
  const d = microdataDrops(input);
  assert.ok(Date.now() - t < 2000);
  assert.equal(typeof d.products, 'number');
  assert.equal(typeof d.offers, 'number');
  assert.equal(microdataExtractor.extract(input).length, 0);
});
