import { isIP } from 'node:net';

export const RATE_WINDOW_MS = 60_000;
export const RATE_MAX_REQUESTS = 300;
export const AUTH_FAIL_MAX = 10;
export const AUTH_BLOCK_MS = 60_000;
export const MAX_TRACKED_ADDRESSES = 10_000;

export interface RateLimitOptions {
  readonly windowMs?: number; readonly maxRequests?: number;
  readonly authFailMax?: number; readonly authBlockMs?: number; readonly maxTracked?: number;
}

export interface RateLimiter {
  blockedFor(key: string, now: number): number; // seconds left in a block (>= 1), else 0; changes nothing
  take(key: string, now: number): number;       // 0 = allowed and counted; else seconds until the window ends (>= 1), not counted
  authFailed(key: string, now: number): void;
  readonly size: number;                        // tracked keys
}

const UNKNOWN_KEY = 'unknown';

// First four hextets of an IPv6 address, expanding "::"; an embedded IPv4 tail counts as two hextets.
function firstFourHextets(addr: string): string[] {
  const groups = (s: string): string[] => {
    if (s === '') return [];
    const parts = s.split(':');
    const last = parts[parts.length - 1]!;
    if (last.includes('.')) {
      const o = last.split('.').map(Number);
      parts.splice(parts.length - 1, 1,
        ((o[0]! << 8) | o[1]!).toString(16), ((o[2]! << 8) | o[3]!).toString(16));
    }
    return parts;
  };
  const gap = addr.indexOf('::');
  let full: string[];
  if (gap < 0) {
    full = groups(addr);
  } else {
    const head = groups(addr.slice(0, gap));
    const tail = groups(addr.slice(gap + 2));
    full = [...head, ...new Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  }
  return full.slice(0, 4).map((h) => parseInt(h, 16).toString(16));
}

export function addressKey(remoteAddress: string | undefined): string {
  if (remoteAddress === undefined) return UNKNOWN_KEY;
  const pct = remoteAddress.indexOf('%');
  const addr = pct < 0 ? remoteAddress : remoteAddress.slice(0, pct);
  const family = isIP(addr);
  if (family === 4) return addr;
  if (family !== 6) return UNKNOWN_KEY;
  // shortcut: hex form (::ffff:7f00:1) is not mapped and falls into the /64 rule, which S5 allows; Node reports IPv4 clients on a dual-stack listener in dotted form.
  const mapped =/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped !== null && isIP(mapped[1]!) === 4) return mapped[1]!;
  return `${firstFourHextets(addr).join(':')}::/64`;
}

interface Entry { start: number; count: number; fails: number; blockedUntil: number }

export function createRateLimiter(opts: RateLimitOptions = {}): RateLimiter {
  const windowMs = opts.windowMs ?? RATE_WINDOW_MS;
  const maxRequests = opts.maxRequests ?? RATE_MAX_REQUESTS;
  const authFailMax = opts.authFailMax ?? AUTH_FAIL_MAX;
  const authBlockMs = opts.authBlockMs ?? AUTH_BLOCK_MS;
  const maxTracked = opts.maxTracked ?? MAX_TRACKED_ADDRESSES;
  const entries = new Map<string, Entry>(); // Map keeps insertion order: first key is the oldest

  // Existing entry rolled to `now`, or a new one (evicting first when full).
  const entryFor = (key: string, now: number): Entry => {
    let e = entries.get(key);
    if (e === undefined) {
      if (entries.size >= maxTracked) {
        for (const [k, v] of entries) {
          if (now - v.start >= windowMs && v.blockedUntil <= now) entries.delete(k);
        }
        if (entries.size >= maxTracked) {
          const oldest = entries.keys().next();
          if (!oldest.done) entries.delete(oldest.value);
        }
      }
      e = { start: now, count: 0, fails: 0, blockedUntil: 0 };
      entries.set(key, e);
    } else if (now < e.start || now - e.start >= windowMs) {
      e.start = now; e.count = 0; e.fails = 0;
    }
    return e;
  };

  return {
    blockedFor(key, now) {
      const e = entries.get(key);
      if (e === undefined || e.blockedUntil <= now) return 0;
      return Math.max(1, Math.ceil((e.blockedUntil - now) / 1000));
    },
    take(key, now) {
      const e = entryFor(key, now);
      if (e.count >= maxRequests) return Math.max(1, Math.ceil((e.start + windowMs - now) / 1000));
      e.count++;
      return 0;
    },
    authFailed(key, now) {
      const e = entryFor(key, now);
      e.fails++;
      if (e.fails >= authFailMax) { e.blockedUntil = now + authBlockMs; e.fails = 0; }
    },
    get size() { return entries.size; },
  };
}
