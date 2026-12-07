import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GraphReader } from '../src/types.ts';
import { MAX_GROUP_SCAN, MAX_TARGETS, canonicalId, keyKind, productGroup } from '../src/graph/identity.ts';

type Pair = readonly [alias: string, target: string];

interface Fake extends GraphReader {
  readonly calls: { from: number; to: number; toLimits: number[] };
}

/** In-memory reader over [alias, target] rows. sorted=false keeps arrival order (to prove order independence). */
function fake(pairs: readonly Pair[], sorted = true): Fake {
  const from = new Map<string, string[]>();
  const to = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, k: string, v: string) => {
    const list = m.get(k) ?? [];
    if (!list.includes(v)) list.push(v);
    m.set(k, list);
  };
  for (const [a, t] of pairs) { add(from, a, t); add(to, t, a); }
  const read = (m: Map<string, string[]>, k: string, limit: number) => {
    const list = [...(m.get(k) ?? [])];
    return (sorted ? list.sort() : list).slice(0, limit);
  };
  const calls = { from: 0, to: 0, toLimits: [] as number[] };
  return {
    calls,
    getNode: () => null,
    findNodes: () => [],
    edgesFrom: () => [],
    edgesTo: () => [],
    stats: () => ({ nodes: 0, edges: 0 }),
    linksFrom: (id, limit) => { calls.from++; return read(from, id, limit); },
    linksTo: (id, limit) => { calls.to++; calls.toLimits.push(limit); return read(to, id, limit); },
  };
}

const g = (n: number | string) => `product:gtin:${String(n).padStart(14, '0')}`;
const m = (n: number | string) => `product:mpn:acme:m${n}`;
const s = (n: number | string) => `product:sku:shop.example.com:s${n}`;
const url = 'product:url:shop.example.com:abc';

test('keyKind by prefix', () => {
  assert.equal(keyKind(g(1)), 'gtin');
  assert.equal(keyKind(m(1)), 'mpn');
  assert.equal(keyKind(s(1)), 'sku');
  assert.equal(keyKind(url), 'other');
  assert.equal(keyKind('offer:x'), 'other');
});

test('gtin and other kinds resolve to themselves even when rows claim otherwise', () => {
  const r = fake([[g(1), g(2)], [g(1), m(1)], [url, g(1)], [url, m(1)]]);
  assert.equal(canonicalId(r, g(1)), g(1));
  assert.equal(canonicalId(r, url), url);
  assert.equal(r.calls.from, 0);
});

test('mpn: one gtin target, two, more than MAX_TARGETS', () => {
  assert.equal(canonicalId(fake([[m(1), g(1)]]), m(1)), g(1));
  assert.equal(canonicalId(fake([[m(1), g(1)], [m(1), g(2)]]), m(1)), m(1));
  // one gtin plus sku rows: only the target count decides (sku targets are otherwise ignored)
  const withSkus = (n: number): Pair[] =>
    [[m(1), g(1)], ...Array.from({ length: n }, (_, i): Pair => [m(1), `product:sku:h:${i}`])];
  assert.equal(canonicalId(fake(withSkus(MAX_TARGETS)), m(1)), m(1), '9 targets is ambiguous');
  assert.equal(canonicalId(fake(withSkus(MAX_TARGETS - 1)), m(1)), g(1), 'exactly 8 targets still resolves');
  // non-gtin targets are ignored
  assert.equal(canonicalId(fake([[m(1), g(1)], [m(1), s(9)], [m(1), m(2)]]), m(1)), g(1));
});

test('sku resolution rules', () => {
  assert.equal(canonicalId(fake([[s(1), g(1)]]), s(1)), g(1), 'direct gtin');
  assert.equal(canonicalId(fake([[s(1), m(1)], [m(1), g(1)]]), s(1)), g(1), 'via mpn, 2 hops');
  assert.equal(canonicalId(fake([[s(1), g(1)], [s(1), m(1)], [m(1), g(2)], [m(1), g(3)]]), s(1)), g(1),
    'gtin plus unresolved mpn gives the gtin');
  assert.equal(canonicalId(fake([[s(1), g(1)], [s(1), m(1)], [m(1), g(2)]]), s(1)), s(1),
    'direct gtin plus mpn resolving to a different gtin gives itself');
  assert.equal(canonicalId(fake([[s(1), g(1)], [s(1), m(1)], [m(1), g(1)]]), s(1)), g(1), 'same gtin both ways');
  assert.equal(canonicalId(fake([[s(1), m(1)]]), s(1)), m(1), 'one unresolved mpn gives the mpn');
  assert.equal(canonicalId(fake([[s(1), m(1)], [s(1), m(2)]]), s(1)), s(1), 'two unresolved mpns gives itself');
  assert.equal(canonicalId(fake([[s(1), s(2)], [s(1), url], [s(2), g(1)]]), s(1)), s(1), 'sku and other targets ignored');
  assert.equal(canonicalId(fake([]), s(1)), s(1));
});

test('canonicalId makes at most 1 + MAX_TARGETS linksFrom calls', () => {
  const pairs: Pair[] = [];
  for (let i = 0; i < MAX_TARGETS; i++) pairs.push([s(1), m(i)], [m(i), g(i)]);
  const r = fake(pairs);
  assert.equal(canonicalId(r, s(1)), s(1));
  assert.ok(r.calls.from <= 1 + MAX_TARGETS, `calls ${r.calls.from}`);
});

test('a reader without link methods', () => {
  const r: GraphReader = {
    getNode: () => null, findNodes: () => [], edgesFrom: () => [], edgesTo: () => [],
    stats: () => ({ nodes: 0, edges: 0 }),
  };
  assert.equal(canonicalId(r, s(1)), s(1));
  assert.deepEqual(productGroup(r, m(1)), { canonical: m(1), members: [m(1)], truncated: false });
  const onlyFrom = { ...r, linksFrom: fake([[m(1), g(1)]]).linksFrom };
  assert.deepEqual(productGroup(onlyFrom, m(1)), { canonical: g(1), members: [g(1)], truncated: false });
});

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

test('every permutation of a 4-link set gives the same canonicalId and productGroup for every id', () => {
  const links: Pair[] = [[m(1), g(1)], [s(1), g(1)], [s(2), m(1)], [s(1), m(1)]];
  const ids = [g(1), m(1), s(1), s(2), s(3)];
  const expected = ids.map((id) => [canonicalId(fake(links), id), productGroup(fake(links), id)]);
  assert.deepEqual(expected[0][1], { canonical: g(1), members: [g(1), m(1), s(1), s(2)], truncated: false });
  for (const p of permutations(links)) {
    for (const sorted of [true, false]) {
      const r = fake(p, sorted);
      assert.deepEqual(ids.map((id) => [canonicalId(r, id), productGroup(r, id)]), expected);
    }
  }
});

test('the group asked by any member id is the same group, canonical first then id asc', () => {
  const r = fake([[m(1), g(1)], [s(3), g(1)], [s(1), m(1)], [s(2), m(1)]]);
  const want = { canonical: g(1), members: [g(1), m(1), s(1), s(2), s(3)], truncated: false };
  for (const id of want.members) assert.deepEqual(productGroup(r, id), want);
});

test('level-2 members, de-duplication, and ambiguous aliases', () => {
  // s1 reaches g1 directly and through m1; m2 is claimed by g1 and g2 (ambiguous)
  const r = fake([[m(1), g(1)], [s(1), g(1)], [s(1), m(1)], [m(2), g(1)], [m(2), g(2)], [s(2), m(2)]]);
  const grp = productGroup(r, g(1));
  assert.deepEqual(grp, { canonical: g(1), members: [g(1), m(1), s(1)], truncated: false });
  // canonicalId(m1)=1, (m2)=1, (s1)=2; s1 seen again under m1 is not re-resolved
  assert.equal(r.calls.from, 4);
  assert.deepEqual(r.calls.toLimits, [MAX_GROUP_SCAN + 1, MAX_GROUP_SCAN - 3 + 1], 'm2 scanned at level 1 only');
  // ambiguous mpn: its own group is itself plus its sku
  assert.deepEqual(productGroup(r, m(2)), { canonical: m(2), members: [m(2), s(2)], truncated: false });
  assert.deepEqual(productGroup(r, g(2)), { canonical: g(2), members: [g(2)], truncated: false });
});

test('canonical mpn group has no level 2', () => {
  const r = fake([[s(1), m(1)], [s(2), m(1)]]);
  assert.deepEqual(productGroup(r, s(2)), { canonical: m(1), members: [m(1), s(1), s(2)], truncated: false });
  assert.equal(r.calls.to, 1);
});

test('an id resolving to itself with no links is a group of one', () => {
  assert.deepEqual(productGroup(fake([]), url), { canonical: url, members: [url], truncated: false });
});

test('fan-in: one mpn claimed by 5000 GTINs', () => {
  const pairs = Array.from({ length: 5000 }, (_, i): Pair => [m(1), g(i)]);
  const r = fake(pairs);
  const before = r.calls.from + r.calls.to;
  assert.equal(canonicalId(r, m(1)), m(1));
  assert.ok(r.calls.from + r.calls.to - before <= 2, `calls ${r.calls.from + r.calls.to - before}`);
  for (const i of [0, 1, 2500, 4999]) {
    const c0 = r.calls.from + r.calls.to;
    assert.equal(canonicalId(r, g(i)), g(i));
    assert.ok(r.calls.from + r.calls.to - c0 <= 2);
    assert.deepEqual(productGroup(r, g(i)), { canonical: g(i), members: [g(i)], truncated: false });
  }
});

test('fan-in: one GTIN with 5000 mpn aliases is truncated and bounded', () => {
  const pairs = Array.from({ length: 5000 }, (_, i): Pair => [m(String(i).padStart(4, '0')), g(1)]);
  const r = fake(pairs);
  const grp = productGroup(r, g(1));
  assert.equal(grp.truncated, true);
  assert.equal(grp.members.length, MAX_GROUP_SCAN + 1);
  assert.equal(grp.members[1], m('0000'));
  const calls = r.calls.from + r.calls.to;
  assert.ok(calls <= MAX_GROUP_SCAN * (1 + MAX_TARGETS) + 2, `calls ${calls}`);
  assert.equal(calls, 201);
});

test('300 skus under one mpn under one GTIN: budget honoured across levels', () => {
  const pairs: Pair[] = [[m(1), g(1)]];
  for (let i = 0; i < 300; i++) pairs.push([s(String(i).padStart(3, '0')), m(1)]);
  const r = fake(pairs);
  const grp = productGroup(r, g(1));
  assert.equal(grp.truncated, true);
  assert.deepEqual(r.calls.toLimits, [MAX_GROUP_SCAN + 1, MAX_GROUP_SCAN]);
  assert.equal(grp.members.length, 1 + 1 + (MAX_GROUP_SCAN - 1)); // g, m, 199 skus
  assert.equal(grp.members.at(-1), s('198'));
});

test('budget exactly spent at level 1 with unread mpn referrers is truncated', () => {
  const pairs: Pair[] = Array.from({ length: MAX_GROUP_SCAN - 1 }, (_, i): Pair => [s(String(i).padStart(3, '0')), g(1)]);
  pairs.push([m(1), g(1)]);
  const r = fake(pairs);
  const grp = productGroup(r, g(1));
  assert.equal(grp.members.length, MAX_GROUP_SCAN + 1);
  assert.equal(grp.truncated, true);
  assert.equal(r.calls.to, 1);
  // with no mpn member, exactly MAX_GROUP_SCAN rows is not truncated
  const r2 = fake(Array.from({ length: MAX_GROUP_SCAN }, (_, i): Pair => [s(String(i).padStart(3, '0')), g(1)]));
  assert.equal(productGroup(r2, g(1)).truncated, false);
});
