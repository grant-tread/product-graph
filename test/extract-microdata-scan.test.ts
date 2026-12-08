import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CaptureInput } from '../src/types.ts';
import { microdataExtractor } from '../src/extract/microdata.ts';

const base: CaptureInput = { url: 'https://shop.example.com/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body: '' };
const run = (body: string) => microdataExtractor.extract({ ...base, body });
const names = (body: string): Array<string | null> => run(body).map((p) => p.name);
const P = '<div itemscope itemtype="https://schema.org/Product">';
const NAME = '<b itemprop="name">A</b>';
const META = '<meta itemprop="name" content="A">';

test('70 void elements of each kind take no depth', () => {
  for (const t of ['area', 'base', 'br', 'col', 'embed', 'hr', 'input', 'link', 'param', 'source', 'track', 'wbr']) {
    assert.deepEqual(names(`${`<${t}>`.repeat(70)}${P}${NAME}</div>`), ['A'], t);
  }
});

test('70 unclosed implied-end openers do not nest', () => {
  for (const t of ['p', 'li', 'option', 'optgroup', 'dt', 'dd', 'tr', 'td', 'th']) {
    assert.deepEqual(names(`${`<${t}>`.repeat(70)}${P}${NAME}</div>`), ['A'], t);
  }
  assert.deepEqual(names(`<li>${P}${NAME}</div>`), ['A']);
});

test('style and template bodies are skipped', () => {
  assert.deepEqual(names(`${P}<b itemprop="name">A<style>x>${P}</style>B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<template>x>${P}<i itemprop="sku">Z</i></template>B</b></div>`), ['AB']);
  assert.deepEqual(names(`<style>x>${P}${NAME}</div></style>`), []);
});

test('script body is dropped from text and skipped', () => {
  assert.deepEqual(names(`${P}<b itemprop="name">A<script>x</script>B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<script>x>${P}</script>B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<script/>B</b></div>`), ['A']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<script/>x</script>B</b></div>`), ['AB']);
});

test('unterminated script keeps earlier records', () => {
  assert.deepEqual(names(`${P}${NAME}</div><script>var x = 1;`), ['A']);
  assert.deepEqual(names(`${P}${NAME}</div><script>var x = 1;</script`), ['A']);
});

test('doctype is not a comment', () => {
  assert.deepEqual(names(`<!DOCTYPE html>${P}${NAME}</div>`), ['A']);
});

test('comments inside text and edge forms', () => {
  assert.deepEqual(names(`${P}<b itemprop="name">A<!-- c -->B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<!-->B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<!--->B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<!-- a --><!-- b -->B</b></div>`), ['AB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<!---->B</b></div>`), ['AB']);
  assert.deepEqual(names(`<!-- x ${P}${NAME}</div> -->`), []);
  assert.deepEqual(names(`<!-- ${P}${NAME}</div> -->${P}<b itemprop="name">C</b></div>`), ['C']);
});

test('unterminated comment keeps earlier records', () => {
  assert.deepEqual(names(`${P}${NAME}</div><!-- never closed`), ['A']);
  assert.deepEqual(names(`${P}${NAME}</div><!--`), ['A']);
});

test('end tags: spaces, no leakage, unterminated', () => {
  assert.deepEqual(names(`${P}<b itemprop="name">A<i>x</i >B</b></div>`), ['AxB']);
  assert.deepEqual(names(`${P}<b itemprop="name">A</b ></div>`), ['A']);
  assert.deepEqual(names(`${P}${NAME}</div></div`), ['A']);
});

test('stray and mismatched end tags', () => {
  assert.deepEqual(names(`${P}</span><b itemprop="name">A</b></div>`), ['A']);
  assert.deepEqual(names(`${P}<p itemprop="name">A<i>x</p><b itemprop="sku">S</b></div>`), ['Ax']);
  const r = run(`${P}${NAME}</div><b itemprop="sku">LEAK</b>`);
  assert.equal(r[0]!.sku, null);
  assert.equal(run(`${P}${NAME}</div><b itemprop="name">B</b>`)[0]!.name, 'A');
});

test('depth: product inside 63 divs is found, inside 64 is not', () => {
  assert.deepEqual(names(`${'<div>'.repeat(63)}${P}${META}</div>`), ['A']);
  assert.deepEqual(names(`${'<div>'.repeat(64)}${P}${META}</div>`), []);
});

test('overflow counter pairs open and close tags', () => {
  const full = `${'<div>'.repeat(63)}${P}`; // stack is 64
  assert.deepEqual(names(`${full}<span></span>${META}</div>`), ['A']);
  assert.deepEqual(names(`${full}<span><span></span>${META}</div>`), []);
  assert.deepEqual(names(`${full}<span><br></span>${META}</div>`), ['A']);
  assert.deepEqual(names(`${full}<span><span></span></span>${META}</div>`), ['A']);
  assert.deepEqual(names(`${full}<span><span><span></span></span>${META}</div>`), []);
});

test('stray end tag before many siblings, and recovery by a matching end tag', () => {
  assert.deepEqual(names(`</x>${'<li>'.repeat(70)}${P}${NAME}</div>`), ['A']);
  assert.deepEqual(names(`<section>${'<div>'.repeat(63)}<span><span></section>${P}${NAME}</div>`), ['A']);
});

test('unterminated tag after a complete product keeps it', () => {
  assert.deepEqual(names(`${P}${NAME}</div><div class="x`), ['A']);
  assert.deepEqual(names(`${P}${NAME}</div><div class=`), ['A']);
});

test('top-level product with itemprop; meta outside any scope', () => {
  assert.deepEqual(names(`<div itemprop="x" itemscope itemtype="https://schema.org/Product">${NAME}</div>`), ['A']);
  assert.deepEqual(names(`<meta itemprop="name" content="Z">${P}${META}</div>`), ['A']);
  assert.deepEqual(names(`<b itemprop="name">Z</b>${P}${NAME}</div>`), ['A']);
});

test('nested products: property of Product is not a record', () => {
  const inner = '<div itemprop="isRelatedTo" itemscope itemtype="https://schema.org/Product"><b itemprop="name">B</b></div>';
  assert.deepEqual(names(`${P}${NAME}${inner}</div>`), ['A']);
  const person = '<div itemscope itemtype="https://schema.org/Person"><div itemprop="x" itemscope itemtype="https://schema.org/Product"><b itemprop="name">B</b></div></div>';
  assert.deepEqual(names(person), ['B']);
  const plain = '<div itemscope itemtype="https://schema.org/Product"><div itemscope itemtype="https://schema.org/Product"><b itemprop="name">B</b></div><b itemprop="name">A</b></div>';
  assert.deepEqual(names(plain).sort(), ['A', 'B']);
});

test('candidate cap is exact at 10000', () => {
  const nameless = '<div itemscope itemtype="https://schema.org/Product"></div>';
  assert.deepEqual(names(`${nameless.repeat(9999)}${P}${NAME}</div>`), ['A']);
  assert.deepEqual(names(`${nameless.repeat(10000)}${P}${NAME}</div>`), []);
});

test('meta without content keeps the record with null brand', () => {
  const r = run(`${P}${NAME}<meta itemprop="brand"></div>`);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.brand, null);
});

test('name text is cut at 10000 characters', () => {
  const r = run(`${P}<b itemprop="name">${'a'.repeat(10000)}<i>x</i>bbbbbbbbbb</b></div>`);
  assert.equal(r[0]!.name, 'a'.repeat(10000));
});

test('element open at end of input still stores its text', () => {
  assert.deepEqual(names(`${P}<span itemprop="name">Open`), ['Open']);
});

test('text after a tag is attached to the right frame only', () => {
  const r = run(`${P}<b itemprop="name">A</b>tail<i itemprop="sku">S</i></div>`);
  assert.equal(r[0]!.name, 'A');
  assert.equal(r[0]!.sku, 'S');
});

test('nested text frames pop in order', () => {
  const r = run(`${P}<b itemprop="name">A<i itemprop="sku">B</i>C</b></div>`);
  assert.equal(r[0]!.name, 'ABC');
  assert.equal(r[0]!.sku, 'B');
});

test('raw-text end tag needs a delimiter after the name', () => {
  assert.deepEqual(names(`${P}<b itemprop="name">A<script>1</scriptx>2</script>B</b></div>`), ['AB']);
});

test('cut-off input keeps the text of a name element still open', () => {
  assert.deepEqual(names(`${P}<b itemprop="name">A<!-- never`), ['A']);
  assert.deepEqual(names(`${P}<b itemprop="name">A</i`), ['A']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<i class="x`), ['A']);
  assert.deepEqual(names(`${P}<b itemprop="name">A<script>x</script`), ["A"]);
  assert.deepEqual(names(`${P}<b itemprop="name">A<script>x</script `), ["A"]);
  assert.deepEqual(names(`${P}<b itemprop="name">A<script>x`), ['A']);
});

test('self-closing raw-text tags open raw text', () => {
  for (const t of ['script', 'style', 'template']) {
    assert.deepEqual(names(`<${t}/>${P}${NAME}</div></${t}>`), [], t);
  }
});

test('slash on a non-void tag opens a frame', () => {
  assert.deepEqual(names(`${P}<span itemprop="name"/>X</span></div>`), ['X']);
  assert.deepEqual(names(`${'<div/>'.repeat(63)}${P}${META}</div>`), ['A']);
  assert.deepEqual(names(`${'<div/>'.repeat(64)}${P}${META}</div>`), []);
});

test('slash inside svg stays open until the svg closes', () => {
  assert.deepEqual(names(`${P}<svg>${'<path d="x"/>'.repeat(70)}</svg>${NAME}</div>`), ['A']);
});

test('slash on void tags still takes no depth', () => {
  assert.deepEqual(names(`${P}<meta itemprop="name" content="A"/></div>`), ['A']);
  assert.deepEqual(names(`${'<br/>'.repeat(70)}${P}${NAME}</div>`), ['A']);
});
