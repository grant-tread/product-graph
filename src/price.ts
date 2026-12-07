// Decimal price strings are compared digit by digit; they never go through Number or BigInt.
const PRICE_PATTERN = /^\d+(\.\d+)?$/;

export function isPrice(s: unknown): s is string {
  return typeof s === 'string' && PRICE_PATTERN.test(s);
}

// Digit strings with no leading zeros (or a single '0'): length decides first, then lexicographic order.
function compareDigits(a: string, b: string): -1 | 0 | 1 {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function comparePrice(a: string, b: string): -1 | 0 | 1 {
  if (!isPrice(a) || !isPrice(b)) throw new TypeError('comparePrice: both arguments must be decimal price strings');
  const [wholeA, fractionA = ''] = a.split('.');
  const [wholeB, fractionB = ''] = b.split('.');
  const whole = compareDigits(wholeA.replace(/^0+(?=\d)/, ''), wholeB.replace(/^0+(?=\d)/, ''));
  if (whole !== 0) return whole;
  const width = Math.max(fractionA.length, fractionB.length);
  return compareDigits(fractionA.padEnd(width, '0'), fractionB.padEnd(width, '0'));
}
