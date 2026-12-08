import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, present, scoreArms } from '../src/bench/score.ts';
import type { Arm, ArmId, ArmResult, Page, Task, TaskFamily } from '../src/bench/types.ts';

test('present: boundaries', () => {
  const yes: [string, string][] = [
    ['$59.00', '59.00'], ['59.00.', '59.00'], ['59.00. Next', '59.00'], ['59.00 USD', '59.00'],
    ['59.00', '59.00'], ['59.00x', '59.00x'], ['IN STOCK', 'in stock'], ['In Stock', 'IN STOCK'],
    ['a 59.00', '59.00'], ['59.00 b', '59.00'], ['x 159.00 and 59.00', '59.00'],
    ['59.00,', '59.00'], ['(59.00)', '59.00'], ['$59.00/mo', '59.00'],
    ['59.00.x', '59.00'], ['59.00,In stock', '59.00'], ['1.1.1 ', '1.1'],
  ];
  for (const [t, n] of yes) assert.equal(present(t, n), true, `${t} / ${n}`);
  const no: [string, string][] = [
    ['159.00', '59.00'], ['59.001', '59.00'], ['59.00,5', '59.00'], ['59.00.5', '59.00'],
    ['é59.00', '59.00'], ['59.00é', '59.00'], ['A59.00', '59.00'], ['59.00a', '59.00'],
    ['5x00', '5.00'], ['İ59.00', '59.00'], ['𝟓59.00', '59.00'], ['𝐀59.00', '59.00'], ['59.00𝐀', '59.00'],
    ['٣59.00', '59.00'], ['²59.00', '59.00'], ['x', ''], ['', ''], ['', 'a'], ['abc', 'abcd'],
  ];
  for (const [t, n] of no) assert.equal(present(t, n), false, `${t} / ${n}`);
});

test('present: start, end, and a later valid occurrence', () => {
  assert.equal(present('59.00 is the price', '59.00'), true);
  assert.equal(present('price 59.00', '59.00'), true);
  assert.equal(present('159.00 vs 59.00', '59.00'), true); // first occurrence invalid, second valid
  assert.equal(present('159.00 vs 259.00', '59.00'), false);
  assert.equal(present('59.001 59.00', '59.00'), true);
});

const task = (over: Partial<Task>): Task => ({
  id: 't', family: 'price', question: 'q', productKey: 'k', graphId: 'g', pageIds: [],
  expected: [['59.00']], distractors: [], ...over,
});
const arm = (id: ArmId, ctx: (t: Task) => string, log: string[] = [], seen: unknown[] = []): Arm => ({
  id, prepare: (p) => { log.push(id); seen.push(p); return ctx; },
});
const pages: Page[] = [];

test('evaluate: correct needs every group and no distractor', () => {
  const two = { expected: [['59.00'], ['In stock', 'in_stock']] };
  const cases: [Partial<Task>, string, boolean][] = [
    [{}, 'now 59.00', true],
    [{}, 'nothing', false],
    [two, '59.00 in stock', true],
    [two, '59.00 only', false],
    [two, 'in_stock 59.00', true],
    [{ expected: [['59.00'], ['In stock']], distractors: ['69.00'] }, '59.00 In stock 69.00', false],
    [{ distractors: ['69.00'] }, '59.00', true],
    [{ distractors: ['69.00', '79.00'] }, '59.00 79.00', false],
    [{ expected: [] }, '', true],
  ];
  for (const [over, ctx, want] of cases) {
    const [r] = evaluate([arm('A', () => ctx)], pages, [task(over)]);
    assert.equal(r!.correct, want, `${JSON.stringify(over)} / ${ctx}`);
  }
});

test('evaluate: order, one prepare per arm, tokens', () => {
  const log: string[] = [];
  const tasks = [task({ id: 't1' }), task({ id: 't2', family: 'gtin' })];
  const out = evaluate([arm('B', () => 'abcde', log), arm('A', () => '', log)], pages, tasks);
  assert.deepEqual(log, ['B', 'A']);
  assert.deepEqual(out.map((r) => [r.arm, r.taskId, r.family, r.tokens]),
    [['B', 't1', 'price', 2], ['B', 't2', 'gtin', 2], ['A', 't1', 'price', 0], ['A', 't2', 'gtin', 0]]);
  assert.deepEqual(evaluate([], pages, tasks), []);
});

test('evaluate: passes the same pages to prepare; tokens use the untrimmed context', () => {
  const seen: unknown[] = [];
  const some: Page[] = [{ id: 'p' } as Page];
  const [r] = evaluate([arm('A', () => ' abcd ', [], seen)], some, [task({})]);
  assert.equal(seen[0], some);
  assert.equal(r!.tokens, 2);
});

const res = (a: ArmId, tokens: number, correct = true, family: TaskFamily = 'price'): ArmResult =>
  ({ arm: a, taskId: `${a}${tokens}`, family, tokens, correct });

test('scoreArms: median odd, even, single', () => {
  const med = (ts: number[]) => scoreArms(ts.map((t) => res('A', t)))[0]!.medianTokens;
  assert.equal(med([5, 1, 3]), 3);
  assert.equal(med([4, 1, 2, 10]), 3); // mean of 2 and 4
  assert.equal(med([1, 2]), 2); // ceil(1.5)
  assert.equal(med([7]), 7);
});

test('scoreArms: accuracy rounding, totals, families', () => {
  const [row] = scoreArms([res('C', 1, true, 'price'), res('C', 2, true, 'gtin'), res('C', 3, false, 'gtin')]);
  assert.equal(row!.accuracy, 0.667);
  assert.equal(row!.tasks, 3);
  assert.equal(row!.correct, 2);
  assert.equal(row!.totalTokens, 6);
  assert.deepEqual(row!.families, {
    price: { tasks: 1, correct: 1 }, availability: { tasks: 0, correct: 0 },
    gtin: { tasks: 2, correct: 1 }, compare: { tasks: 0, correct: 0 },
  });
  const eighth = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => res('A', n, n === 1));
  assert.equal(scoreArms(eighth)[0]!.accuracy, 0.125);
  assert.equal(scoreArms([res('A', 1, false)])[0]!.accuracy, 0);
  const third = [1, 2, 3].map((n) => res('A', n, n === 1));
  assert.equal(scoreArms(third)[0]!.accuracy, 0.333);
  const of80 = Array.from({ length: 80 }, (_, n) => res('A', n, n < 3));
  assert.equal(scoreArms(of80)[0]!.accuracy, 0.038);
});

test('scoreArms: ARM_IDS order, absent arms omitted', () => {
  const rows = scoreArms([res('D', 1), res('A', 1), res('R', 1), res('A', 2)]);
  assert.deepEqual(rows.map((r) => r.arm), ['A', 'R', 'D']);
  assert.deepEqual(scoreArms([]), []);
});

test('present: a price glued to an ISO currency code in capitals is found', () => {
  for (const t of ['USD59.00', '(EUR59.00)', '-CHF59.00', 'Price:JPY59.00', 'TOP59.00', 'ALL59.00', 'TRY59.00']) {
    assert.equal(present(t, '59.00'), true, t);
  }
  assert.equal(present('USD1,299.00', '1,299.00'), true);
});

test('present: letters, digits or lowercase codes glued in front still disqualify', () => {
  const no = ['usd59.00', 'Usd59.00', 'XUSD59.00', 'éUSD59.00', '𝐀USD59.00', '1USD59.00', 'SKU59.00', 'EAN59.00',
    'MPN59.00', 'A59.00', 'US59.00', '𝐀59.00', 'USD59.001', 'USD59.00,5', 'USD159.00'];
  for (const t of no) assert.equal(present(t, '59.00'), false, t);
  assert.equal(present('USDInStock', 'InStock'), false);
});

test('present: a code outside the common few is accepted, and a needle not starting with a digit gets no exception', () => {
  assert.equal(present('GBP59.00', '59.00'), true);
  assert.equal(present('USDA1 x', 'A1'), false);
});
