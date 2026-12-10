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

// Round half-up to 2 fraction digits on the digit string; a carry may add a digit (9.995 -> 10.00).
function roundToCents(s: string): string {
  const [whole, fraction = ''] = s.split('.');
  if (fraction.length <= 2) return s;
  const digits = (whole + fraction.slice(0, 2)).split('');
  if (fraction[2] >= '5') {
    let i = digits.length - 1;
    while (i >= 0 && digits[i] === '9') digits[i--] = '0';
    if (i < 0) digits.unshift('1');
    else digits[i] = String(Number(digits[i]) + 1);
  }
  const all = digits.join('');
  return `${all.slice(0, -2)}.${all.slice(-2)}`;
}

/** True when both prices are equal after rounding any price with more than 2 fraction digits half-up to 2. */
export function pricesAgree(a: string, b: string): boolean {
  if (!isPrice(a) || !isPrice(b)) throw new TypeError('pricesAgree: both arguments must be decimal price strings');
  return comparePrice(roundToCents(a), roundToCents(b)) === 0;
}
