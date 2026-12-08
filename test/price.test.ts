import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrice, comparePrice } from '../src/price.ts';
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
