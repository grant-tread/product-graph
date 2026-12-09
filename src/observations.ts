import type { GraphNode, GraphReader } from './types.ts';

export interface Observation {
  readonly offerId: string; readonly productId: string; // productId = the member node the offer hangs on
  readonly observedAt: string; readonly price: string; readonly priceCurrency: string; // '' when the prop is missing
  readonly availability: string | null; readonly url: string | null;
  readonly sellerId: string | null; readonly seller: string | null;
  readonly borrowedFrom: string | null;
}

const str = (n: GraphNode | null | undefined, key: string): string | null => {
  const v = n?.props[key];
  return typeof v === 'string' ? v : null;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Offers hanging on any of productIds, de-duplicated by offer id (first product wins), observedAt asc then offerId asc. */
export function observationsOf(reader: GraphReader, productIds: readonly string[]): readonly Observation[] {
  const seen = new Map<string, Observation>();
  for (const productId of productIds) {
    for (const e of reader.edgesFrom(productId, 'offers')) {
      const node = reader.getNode(e.to);
      if (node === null || node.type !== 'Offer' || seen.has(node.id)) continue;
      let org: GraphNode | null = null;
      for (const s of reader.edgesFrom(node.id, 'seller')) {
        org = reader.getNode(s.to);
        if (org !== null) break;
      }
      seen.set(node.id, {
        offerId: node.id,
        productId,
        observedAt: str(node, 'observedAt') ?? '',
        price: str(node, 'price') ?? '',
        priceCurrency: str(node, 'priceCurrency') ?? '',
        availability: str(node, 'availability'),
        url: str(node, 'url'),
        sellerId: org?.id ?? null,
        seller: str(org, 'name'),
        borrowedFrom: str(node, 'borrowedFrom'),
      });
    }
  }
  return [...seen.values()].sort((a, b) => cmp(a.observedAt, b.observedAt) || cmp(a.offerId, b.offerId));
}
