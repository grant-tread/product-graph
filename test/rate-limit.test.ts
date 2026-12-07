import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressKey, createRateLimiter } from '../src/mcp/rate-limit.ts';

const T0 = 1_000_000;

test('300 takes pass, the 301st reports seconds left, window end allows again', () => {
  const rl = createRateLimiter();
  for (let i = 0; i < 300; i++) assert.equal(rl.take('a', T0), 0);
  assert.equal(rl.take('a', T0 + 1), 60);
  assert.equal(rl.take('a', T0 + 59_001), 1);
  assert.equal(rl.take('a', T0 + 60_000), 0);
});

test('keys are independent', () => {
  const rl = createRateLimiter({ maxRequests: 1 });
  assert.equal(rl.take('a', T0), 0);
  assert.equal(rl.take('a', T0), 60);
  assert.equal(rl.take('b', T0), 0);
});

test('9 failures do not block, the 10th blocks for 60 s', () => {
  const rl = createRateLimiter();
  for (let i = 0; i < 9; i++) rl.authFailed('a', T0);
  assert.equal(rl.blockedFor('a', T0), 0);
  rl.authFailed('a', T0);
  assert.equal(rl.blockedFor('a', T0), 60);
  assert.equal(rl.blockedFor('a', T0 + 59_000), 1);
  assert.equal(rl.blockedFor('a', T0 + 60_000), 0);
});

test('failures are forgotten when the window rolls', () => {
  const rl = createRateLimiter();
  for (let i = 0; i < 9; i++) rl.authFailed('a', T0);
  rl.authFailed('a', T0 + 60_000);
  assert.equal(rl.blockedFor('a', T0 + 60_000), 0);
});

test('blockedFor on an unknown key is 0 and creates nothing', () => {
  const rl = createRateLimiter();
  assert.equal(rl.blockedFor('nobody', T0), 0);
  assert.equal(rl.size, 0);
});

test('take is not affected by a block', () => {
  const rl = createRateLimiter();
  for (let i = 0; i < 10; i++) rl.authFailed('a', T0);
  assert.ok(rl.blockedFor('a', T0) > 0);
  assert.equal(rl.take('a', T0), 0);
});

test('now going backwards rolls the window', () => {
  const rl = createRateLimiter({ maxRequests: 1 });
  assert.equal(rl.take('a', T0), 0);
  assert.equal(rl.take('a', T0), 60);
  assert.equal(rl.take('a', T0 - 5), 0);
});

test('maxTracked: expired keys are evicted first, otherwise the oldest', () => {
  const rl = createRateLimiter({ maxTracked: 3, maxRequests: 1 });
  rl.take('a', T0); rl.take('b', T0 + 50_000); rl.take('c', T0 + 55_000);
  assert.equal(rl.size, 3);
  rl.take('d', T0 + 60_000); // only a has expired, so only a goes
  assert.equal(rl.size, 3);
  assert.equal(rl.take('b', T0 + 60_001), 60 - 10); // b survived with its count
  rl.take('e', T0 + 60_002); // nothing expired: oldest (b) goes
  assert.equal(rl.size, 3);
  assert.equal(rl.take('b', T0 + 60_003), 0); // b is new again
  assert.equal(rl.size, 3);
});

test('addressKey', () => {
  assert.equal(addressKey('127.0.0.1'), '127.0.0.1');
  assert.equal(addressKey('::ffff:10.1.2.3'), '10.1.2.3');
  assert.equal(addressKey('::FFFF:10.1.2.3'), '10.1.2.3');
  assert.equal(addressKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:DB8::1'), '2001:db8:0:0::/64');
  assert.equal(addressKey('::1'), '0:0:0:0::/64');
  assert.equal(addressKey('fe80::1%en0'), 'fe80:0:0:0::/64');
  assert.equal(addressKey('2001:0db8:0001:0002::9'), '2001:db8:1:2::/64');
  assert.equal(addressKey('garbage'), 'unknown');
  assert.equal(addressKey(''), 'unknown');
  assert.equal(addressKey(undefined), 'unknown');
});

test('blockedFor rounds up and the block lasts the full authBlockMs', () => {
  const rl = createRateLimiter();
  for (let i = 0; i < 10; i++) rl.authFailed('a', T0);
  assert.equal(rl.blockedFor('a', T0 + 1), 60);
  assert.equal(rl.blockedFor('a', T0 + 59_999), 1);
});

test('failure count restarts after a block begins', () => {
  const rl = createRateLimiter({ authBlockMs: 1000 });
  for (let i = 0; i < 10; i++) rl.authFailed('a', T0);
  rl.authFailed('a', T0 + 1000);
  assert.equal(rl.blockedFor('a', T0 + 1000), 0);
});

test('eviction drops an expired key before the oldest, expiry at exactly windowMs', () => {
  const rl = createRateLimiter({ maxTracked: 3, maxRequests: 1 });
  rl.take('a', T0); rl.take('b', T0 + 1000); rl.take('c', T0 + 2000);
  rl.take('a', T0 + 60_000); // a's window restarts
  rl.take('d', T0 + 61_000); // b is expired and goes, not the oldest-inserted a
  assert.equal(rl.size, 3);
  assert.equal(rl.take('a', T0 + 61_001), 59); // a kept its count
});

test('eviction keeps a key whose block has not ended', () => {
  const rl = createRateLimiter({ maxTracked: 2, authBlockMs: 120_000 });
  for (let i = 0; i < 10; i++) rl.authFailed('a', T0);
  rl.take('b', T0 + 1);
  rl.take('c', T0 + 60_001); // both windows ended; only b may go
  assert.ok(rl.blockedFor('a', T0 + 60_001) > 0);
  assert.equal(rl.size, 2);
});

test('addressKey fills "::" fully, expands an IPv4 tail, strips zones from mapped addresses', () => {
  assert.equal(addressKey('2001:db8::4:5:6:7:8'), '2001:db8:0:4::/64');
  assert.equal(addressKey('1:2::3:4:5:1.2.3.4'), '1:2:0:3::/64');
  assert.equal(addressKey('::ffff:10.1.2.3%en0'), '10.1.2.3');
});
