import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DESCRIPTION, absUrl, availabilityOf, categoryOf, clipDescription, currencyOf, decodeEntities,
  gtinFrom, htmlText, isObj, own, priceOf, str,
} from '../src/extract/normalize.ts';
import { cpuMs } from './cpu-time.ts';

test('isObj / own / str', () => {
  assert.equal(isObj({}), true);
  assert.equal(isObj([]), false);
  assert.equal(isObj(null), false);
  assert.equal(own({ a: 1 }, 'a'), 1);
  assert.equal(own({}, 'toString'), undefined);
  assert.equal(str('  x '), 'x');
  assert.equal(str('  '), null);
  assert.equal(str(5), null);
});

test('decodeEntities', () => {
  assert.equal(decodeEntities('a &amp; b &lt;&gt; &quot;&apos;&#39; x&nbsp;y'), `a & b <> "'' x y`);
  assert.equal(decodeEntities('&#65;&#x42;&#X43;'), 'ABC');
  assert.equal(decodeEntities('&amp;amp;'), '&amp;');
  for (const s of ['&#0;', '&#xD800;', '&#x110000;', '&foo;', '&#99999999999;', '&amp']) assert.equal(decodeEntities(s), s);
});

test('decodeEntities: 1 MB of entities is linear', () => {
  const big = '&amp;'.repeat(200_000); // 1 MB
  const ms = cpuMs(() => assert.equal(decodeEntities(big).length, 200_000));
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms of CPU`);
});

test('htmlText', () => {
  assert.equal(htmlText('  a &amp;\n\t b  &nbsp; c '), 'a & b c');
  assert.equal(htmlText(' &nbsp; '), null);
  assert.equal(htmlText(3), null);
});

test('absUrl', () => {
  assert.equal(absUrl('/a', 'https://x.example.com/p/q'), 'https://x.example.com/a');
  assert.equal(absUrl('ftp://x/y', 'https://x.example.com'), null);
  assert.equal(absUrl(5, 'https://x.example.com'), null);
});

test('gtinFrom', () => {
  assert.equal(gtinFrom('12345670'), '00000012345670');
  assert.equal(gtinFrom(4006381333931), '04006381333931');
  assert.equal(gtinFrom('4006-3813-33931'), '04006381333931');
  assert.equal(gtinFrom('123'), null);
  assert.equal(gtinFrom(null), null);
  assert.equal(gtinFrom({ toString: 1 }), null);
  assert.equal(gtinFrom(['12345670']), null);
  assert.equal(gtinFrom(NaN), null);
});

test('priceOf', () => {
  assert.equal(priceOf('1,299.00'), '1299.00');
  assert.equal(priceOf(5), '5');
  assert.equal(priceOf('12,34'), null);
  assert.equal(priceOf(NaN), null);
  assert.equal(priceOf('abc'), null);
});

test('currencyOf', () => {
  assert.equal(currencyOf(' usd '), 'USD');
  assert.equal(currencyOf('EUR'), 'EUR');
  assert.equal(currencyOf('US'), null);
  assert.equal(currencyOf(840), null);
});

test('availabilityOf', () => {
  for (const n of ['InStock', 'OutOfStock', 'PreOrder', 'BackOrder', 'Discontinued', 'LimitedAvailability', 'OnlineOnly', 'InStoreOnly', 'SoldOut', 'PreSale', 'MadeToOrder', 'Reserved']) {
    assert.equal(availabilityOf(n), n);
    assert.equal(availabilityOf(`https://schema.org/${n}`), n);
    assert.equal(availabilityOf(`http://schema.org/${n}`), n);
  }
  assert.equal(availabilityOf('in stock'), 'InStock');
  assert.equal(availabilityOf('out_of-stock'), 'OutOfStock');
  assert.equal(availabilityOf('OOS'), 'OutOfStock');
  assert.equal(availabilityOf('Available for order'), 'BackOrder');
  assert.equal(availabilityOf('https://schema.org/Maybe'), null);
  assert.equal(availabilityOf(''), null);
  assert.equal(availabilityOf(7), null);
});

test('categoryOf / clipDescription', () => {
  assert.deepEqual(categoryOf('A > B >  '), ['A', 'B']);
  assert.deepEqual(categoryOf([' A ', 1, 'B']), ['A', 'B']);
  assert.deepEqual(categoryOf(null), []);
  assert.equal(clipDescription(null), null);
  assert.equal(clipDescription('a'.repeat(3000))!.length, MAX_DESCRIPTION);
});
