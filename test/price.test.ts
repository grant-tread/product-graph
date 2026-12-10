import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrice, comparePrice, pricesAgree } from '../src/price.ts';
import { cpuMs } from './cpu-time.ts';

test('isPrice accepts plain decimal strings', () => {
  for (const s of ['0', '9.99', '100', '0.10', '000']) assert.equal(isPrice(s), true, s);
});

test('isPrice rejects malformed strings and non-strings', () => {
  for (const s of ['', '1,5', '-1', '.5', '1.', ' 1', '1 ', '1e3', '1.2.3', '1\n']) assert.equal(isPrice(s), false, JSON.stringify(s));
  for (const v of [undefined, null, 1, 1.5, {}, ['1'], true]) assert.equal(isPrice(v), false, String(v));
});

test('comparePrice orders by value, not by string', () => {
  assert.equal(comparePrice('9.99', '10'), -1);
  assert.equal(comparePrice('10', '9.99'), 1);
  assert.equal(comparePrice('100', '99.999'), 1);
  assert.equal(comparePrice('0.10', '0.09'), 1);
});

test('comparePrice treats leading zeros and trailing fractional zeros as equal', () => {
  assert.equal(comparePrice('1.5', '1.50'), 0);
  assert.equal(comparePrice('1.5', '01.5'), 0);
  assert.equal(comparePrice('0', '0.0'), 0);
  assert.equal(comparePrice('0', '000'), 0);
  assert.equal(comparePrice('0.0', '000'), 0);
});

test('comparePrice distinguishes 40-digit integers differing in the last digit', () => {
  const base = '7'.repeat(39);
  assert.equal(comparePrice(base + '8', base + '7'), 1);
  assert.equal(comparePrice(base + '7', base + '8'), -1);
  assert.equal(comparePrice('0' + base + '7', base + '7'), 0);
});

test('comparePrice orders fractions of equal whole parts', () => {
  assert.equal(comparePrice('2.123', '2.12'), 1);
  assert.equal(comparePrice('2.1', '2.12'), -1);
});

test('comparePrice is fast on 200 000-digit values', () => {
  const a = '1'.repeat(200_000);
  const b = a.slice(0, -1) + '2';
  const ms = cpuMs(() => {
    assert.equal(comparePrice(a, b), -1);
    assert.equal(comparePrice(b, a), 1);
  });
  assert.ok(ms < 500, `comparison too slow: ${ms.toFixed(0)} ms of CPU`);
});

test('comparePrice throws TypeError for anything that is not a price', () => {
  for (const bad of ['', '1,5', '-1', '.5', '1.', 'abc', undefined, null, 1, 2.5]) {
    assert.throws(() => comparePrice(bad as string, '1'), TypeError, String(bad));
    assert.throws(() => comparePrice('1', bad as string), TypeError, String(bad));
  }
});

test('pricesAgree rounds half-up to 2 decimals before comparing', () => {
  const same: [string, string][] = [['38.71', '38.707901'], ['38.707901', '38.71'], ['38.7079', '38.707901'], ['38.7149', '38.71'], ['38.715', '38.72'], ['59', '59.00'], ['38.7', '38.70'], ['038.706', '38.71'],
    ['0.999', '1'], ['9.995', '10.00'], ['99.999', '100'], ['0.004', '0'], ['0.005', '0.01'], ['999999999999999999999999.995', '1000000000000000000000000']];
  for (const [a, b] of same) assert.equal(pricesAgree(a, b), true, `${a} ${b}`);
  const differ: [string, string][] = [['38.71', '38.704'], ['38.70', '38.705'], ['38.7', '38.71'], ['38', '38.4'], ['1.2345', '1.2399']];
  for (const [a, b] of differ) assert.equal(pricesAgree(a, b), false, `${a} ${b}`);
});

test('pricesAgree is fast on a 200 000-digit fraction', () => {
  const ms = cpuMs(() => assert.equal(pricesAgree('1.' + '9'.repeat(200_000), '2'), true));
  assert.ok(ms < 1000, `too slow: ${ms.toFixed(0)} ms of CPU`);
});

test('pricesAgree throws TypeError for anything that is not a price', () => {
  assert.throws(() => pricesAgree('abc', '1'), TypeError);
  assert.throws(() => pricesAgree(1 as unknown as string, '1'), TypeError);
});

test('pricesAgree throws a pricesAgree TypeError for an invalid string with a long fraction, in both orders', () => {
  const named = (e: unknown) => e instanceof TypeError && e.message.includes('pricesAgree');
  assert.throws(() => pricesAgree('1.2345x', '1.23'), named);
  assert.throws(() => pricesAgree('1.23', '1.2345x'), named);
});
