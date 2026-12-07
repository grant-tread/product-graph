import type {
  EdgeType, GraphNode, GraphReader, PriceObservation, SchemaOrgOffer, SchemaOrgProduct,
} from './types.ts';

const str = (n: GraphNode | null | undefined, key: string): string | undefined => {
  const v = n?.props[key];
  return typeof v === 'string' ? v : undefined;
};

const targets = (r: GraphReader, id: string, type: EdgeType): readonly GraphNode[] =>
  r.edgesFrom(id, type).map((e) => r.getNode(e.to)).filter((n): n is NonNullable<typeof n> => n !== null);

interface Obs { readonly offerId: string; readonly node: GraphNode; readonly sellerId: string | null; readonly seller: string | null }

function observations(r: GraphReader, productId: string): readonly Obs[] {
  return targets(r, productId, 'offers')
    .filter((n) => n.type === 'Offer')
    .map((node) => {
      const org = targets(r, node.id, 'seller')[0];
      return { offerId: node.id, node, sellerId: org?.id ?? null, seller: str(org, 'name') ?? null };
    });
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byTimeThenId = (a: Obs, b: Obs): number =>
  cmp(str(a.node, 'observedAt') ?? '', str(b.node, 'observedAt') ?? '') || cmp(a.offerId, b.offerId);

function toOffer(o: Obs): SchemaOrgOffer {
  const availability = str(o.node, 'availability');
  const url = str(o.node, 'url');
  return {
    '@type': 'Offer',
    '@id': o.offerId,
    price: str(o.node, 'price') ?? '',
    priceCurrency: str(o.node, 'priceCurrency') ?? '',
    ...(availability !== undefined && { availability: `https://schema.org/${availability}` }),
    ...(o.seller !== null && { seller: { '@type': 'Organization' as const, name: o.seller } }),
    ...(url !== undefined && { url }),
    observedAt: str(o.node, 'observedAt') ?? '',
  };
}

export function getProduct(reader: GraphReader, productId: string): SchemaOrgProduct | null {
  const node = reader.getNode(productId);
  if (node === null || node.type !== 'Product') return null;

  // latest observation per seller (offers without a seller edge each stand alone)
  const latest = new Map<string, Obs>();
  for (const o of [...observations(reader, productId)].sort(byTimeThenId)) {
    latest.set(o.sellerId ?? o.offerId, o);
  }
  const offers = [...latest.values()]
    .sort((a, b) => cmp(a.seller ?? '', b.seller ?? '') || byTimeThenId(a, b))
    .map(toOffer);

  const brand = str(targets(reader, productId, 'brand')[0], 'name');
  const category = str(targets(reader, productId, 'category')[0], 'name');
  const image = targets(reader, productId, 'image')
    .map((n) => str(n, 'url'))
    .filter((u): u is string => u !== undefined);
  const opt = (key: string) => {
    const v = str(node, key);
    return v === undefined ? {} : { [key]: v };
  };

  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    '@id': node.id,
    name: str(node, 'name') ?? '',
    ...opt('description'), ...opt('sku'), ...opt('gtin'), ...opt('mpn'), ...opt('url'),
    ...(brand !== undefined && { brand: { '@type': 'Brand' as const, name: brand } }),
    ...(category !== undefined && { category }),
    ...(image.length > 0 && { image }),
    offers,
    firstSeen: node.firstSeen,
    lastSeen: node.lastSeen,
  };
}

export function searchProducts(reader: GraphReader, text: string, limit = 20): readonly SchemaOrgProduct[] {
  return reader.findNodes({ type: 'Product', text, limit })
    .map((n) => getProduct(reader, n.id))
    .filter((p): p is SchemaOrgProduct => p !== null);
}

export function priceHistory(reader: GraphReader, productId: string): readonly PriceObservation[] {
  const node = reader.getNode(productId);
  if (node === null || node.type !== 'Product') return [];
  return [...observations(reader, productId)].sort(byTimeThenId).map((o) => ({
    offerId: o.offerId,
    observedAt: str(o.node, 'observedAt') ?? '',
    price: str(o.node, 'price') ?? '',
    priceCurrency: str(o.node, 'priceCurrency') ?? '',
    availability: str(o.node, 'availability') ?? null,
    seller: o.seller,
    url: str(o.node, 'url') ?? null,
  }));
}
