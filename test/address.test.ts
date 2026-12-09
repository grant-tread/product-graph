import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress } from '../src/capture/address.ts';

// [address, expected public?]; every expectation is a hand-computed literal.
const table: [string, boolean][] = [
  // 0.0.0.0/8
  ['0.0.0.0', false], ['0.255.255.255', false], ['1.0.0.0', true],
  // 10.0.0.0/8
  ['9.255.255.255', true], ['10.0.0.0', false], ['10.255.255.255', false], ['11.0.0.0', true],
  // 100.64.0.0/10
  ['100.63.255.255', true], ['100.64.0.0', false], ['100.127.255.255', false], ['100.128.0.0', true],
  // 127.0.0.0/8
  ['126.255.255.255', true], ['127.0.0.0', false], ['127.255.255.255', false], ['128.0.0.0', true],
  // 169.254.0.0/16
  ['169.253.255.255', true], ['169.254.0.0', false], ['169.254.169.254', false],
  ['169.254.255.255', false], ['169.255.0.0', true],
  // 172.16.0.0/12
  ['172.15.255.255', true], ['172.16.0.0', false], ['172.31.255.255', false], ['172.32.0.0', true],
  // 192.0.0.0/24
  ['191.255.255.255', true], ['192.0.0.0', false], ['192.0.0.255', false], ['192.0.1.0', true],
  // 192.0.2.0/24
  ['192.0.1.255', true], ['192.0.2.0', false], ['192.0.2.255', false], ['192.0.3.0', true],
  // 192.88.99.0/24
  ['192.88.98.255', true], ['192.88.99.0', false], ['192.88.99.255', false], ['192.88.100.0', true],
  // 192.168.0.0/16
  ['192.167.255.255', true], ['192.168.0.0', false], ['192.168.255.255', false], ['192.169.0.0', true],
  // 198.18.0.0/15
  ['198.17.255.255', true], ['198.18.0.0', false], ['198.19.255.255', false], ['198.20.0.0', true],
  // 198.51.100.0/24
  ['198.51.99.255', true], ['198.51.100.0', false], ['198.51.100.255', false], ['198.51.101.0', true],
  // 203.0.113.0/24
  ['203.0.112.255', true], ['203.0.113.0', false], ['203.0.113.255', false], ['203.0.114.0', true],
  // 224.0.0.0/4 and 240.0.0.0/4
  ['223.255.255.255', true], ['224.0.0.0', false], ['239.255.255.255', false],
  ['240.0.0.0', false], ['255.255.255.254', false], ['255.255.255.255', false],
  // public controls
  ['8.8.8.8', true], ['1.1.1.1', true], ['2606:4700::1111', true],
  ['2001:4860:4860::8888', true], ['2a00:1450::1', true],
  // IPv6 outside 2000::/3
  ['::', false], ['::1', false], ['::ffff:8.8.8.8', false], ['::ffff:808:808', false],
  ['::ffff:127.0.0.1', false], ['::127.0.0.1', false], ['::ffff:169.254.169.254', false],
  ['::ffff:a9fe:a9fe', false], ['64:ff9b::7f00:1', false], ['64:ff9b::a9fe:a9fe', false],
  ['64:ff9b::808:808', false], ['fc00::', false], ['fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false],
  ['fd00:ec2::254', false], ['fe80::1', false], ['febf:ffff::1', false], ['ff00::1', false],
  ['ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false],
  ['1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false], ['1fff:ffff::', false], ['4000::', false],
  // 2000::/3 edges
  ['2000::', true], ['3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
  // 2001::/23
  ['2000:ffff::', true], ['2001::', false], ['2001:0:a9fe:a9fe::', false],
  ['2001:1ff:ffff::', false], ['2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff', false], ['2001:200::', true],
  // 2001:db8::/32
  ['2001:db7:ffff::', true], ['2001:db8::', false], ['2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', false],
  ['2001:db9::', true],
  // 2002::/16
  ['2001:ffff::', true], ['2002::', false], ['2002:a9fe:a9fe::', false], ['2002:7f00:1::', false],
  ['2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false], ['2003::', true],
  // 3fff::/20
  ['3ffe:ffff::', true], ['3fff::', false], ['3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff', false],
  ['3fff:1000::', true],
  // case and expansion
  ['2606:4700::1111'.toUpperCase(), true], ['2606:4700:0000:0000:0000:0000:0000:1111', true],
  ['FD00:EC2::254', false], ['FE80:0000:0000:0000:0000:0000:0000:0001', false],
  ['2001:DB8::1', false], ['2002:A9FE:A9FE:0:0:0:0:0', false],
  // not IP literals
  ['', false], ['localhost', false], ['1.2.3.4 ', false], [' 1.2.3.4', false], ['01.2.3.4', false],
  ['0x7f.1', false], ['2130706433', false], ['127.1', false], ['[::1]', false],
  ['fe80::1%lo0', false], ['2606:4700::1%en0', false], ['8.8.8.8%1', false],
  ['1.2.3.256', false], ['1.2.3', false], ['example.com', false],
];

for (const [address, expected] of table) {
  test(`isPublicAddress(${JSON.stringify(address)}) is ${expected}`, () => {
    assert.equal(isPublicAddress(address), expected);
  });
}

test('non-string input returns false and never throws', () => {
  const rule = isPublicAddress as (address: unknown) => boolean;
  for (const value of [undefined, null, 123, {}, []]) {
    assert.equal(rule(value), false);
  }
});

test('hostile: very long strings are refused fast', () => {
  for (const s of ['a'.repeat(10_000), '1.'.repeat(5_000), ':'.repeat(10_000), '8.8.8.8' + ' '.repeat(10_000)]) {
    assert.equal(isPublicAddress(s), false);
  }
});
