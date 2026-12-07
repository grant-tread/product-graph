import type { GraphReader, ProductGroup } from '../types.ts';

export const MAX_TARGETS = 8;
export const MAX_GROUP_SCAN = 200;

export type KeyKind = 'gtin' | 'mpn' | 'sku' | 'other';

export function keyKind(id: string): KeyKind {
  if (id.startsWith('product:gtin:')) return 'gtin';
  if (id.startsWith('product:mpn:')) return 'mpn';
  if (id.startsWith('product:sku:')) return 'sku';
  return 'other';
}

const only = (s: ReadonlySet<string>, fallback: string): string => (s.size === 1 ? [...s][0] : fallback);

/** The id `id` resolves to. Pure; at most 1 + MAX_TARGETS linksFrom calls. */
export function canonicalId(reader: GraphReader, id: string): string {
  const kind = keyKind(id);
  if (!reader.linksFrom || kind === 'gtin' || kind === 'other') return id;
  const targets = reader.linksFrom(id, MAX_TARGETS + 1);
  if (targets.length > MAX_TARGETS) return id; // ambiguous
  const gtins = new Set(targets.filter((t) => keyKind(t) === 'gtin'));
  if (kind === 'mpn') return only(gtins, id);
  const mpns = new Set(targets.filter((t) => keyKind(t) === 'mpn'));
  for (const m of mpns) {
    const c = canonicalId(reader, m);
    if (keyKind(c) === 'gtin') gtins.add(c);
  }
  if (gtins.size > 0) return only(gtins, id);
  return only(mpns, id);
}

/** Every id that resolves to the same canonical id, bounded by MAX_GROUP_SCAN link rows. */
export function productGroup(reader: GraphReader, id: string): ProductGroup {
  const c = canonicalId(reader, id);
  if (!reader.linksTo) return { canonical: c, members: [c], truncated: false };
  const linksTo = reader.linksTo;
  const members = new Set([c]);
  let budget = MAX_GROUP_SCAN;
  let truncated = false;

  const scan = (target: string): string[] => {
    const rows = linksTo(target, budget + 1);
    if (rows.length > budget) truncated = true;
    const read = rows.slice(0, budget);
    budget -= read.length;
    const joined = read.filter((a) => !members.has(a) && canonicalId(reader, a) === c);
    for (const a of joined) members.add(a);
    return joined;
  };

  const level1 = scan(c);
  if (keyKind(c) === 'gtin') {
    const mpns = level1.filter((a) => keyKind(a) === 'mpn').sort();
    for (const m of mpns) {
      if (budget === 0) { truncated = true; break; }
      scan(m);
    }
  }
  return { canonical: c, members: [c, ...[...members].slice(1).sort()], truncated };
}
