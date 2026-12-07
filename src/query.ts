import type {
  EdgeType, GraphNode, GraphReader, PriceObservation, ProductGroup, SchemaOrgOffer, SchemaOrgProduct,
} from './types.ts';
import { canonicalId, productGroup } from './graph/identity.ts';
import { observationsOf, type Observation } from './observations.ts';

const str = (n: GraphNode | null | undefined, key: string): string | undefined => {
  const v = n?.props[key];
  return typeof v === 'string' ? v : undefined;
};

const targets = (r: GraphReader, id: string, type: EdgeType): readonly GraphNode[] =>
  r.edgesFrom(id, type).map((e) => r.getNode(e.to)).filter((n): n is NonNullable<typeof n> => n !== null);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byTimeThenId = (a: Observation, b: Observation): number =>
  cmp(a.observedAt, b.observedAt) || cmp(a.offerId, b.offerId);

function toOffer(o: Observation): SchemaOrgOffer {
  return {
    '@type': 'Offer',
    '@id': o.offerId,
    price: o.price,
    priceCurrency: o.priceCurrency,
    ...(o.availability !== null && { availability: `https://schema.org/${o.availability}` }),
    ...(o.seller !== null && { seller: { '@type': 'Organization' as const, name: o.seller } }),
    ...(o.url !== null && { url: o.url }),
    observedAt: o.observedAt,
  };
}

interface Merged { readonly group: ProductGroup; readonly nodes: readonly GraphNode[] } // nodes: Product members, canonical first

function resolve(reader: GraphReader, id: string): Merged | null {
  const group = productGroup(reader, id);
  const canonical = reader.getNode(group.canonical);
  if (canonical === null || canonical.type !== 'Product') return null;
  const rest = group.members.slice(1)
    .map((m) => reader.getNode(m))
    .filter((n): n is GraphNode => n !== null && n.type === 'Product');
  return { group, nodes: [canonical, ...rest] };
}

const firstDefined = <T>(items: readonly GraphNode[], pick: (n: GraphNode) => T | undefined): T | undefined => {
  for (const n of items) {
    const v = pick(n);
    if (v !== undefined) return v;
  }
  return undefined;
};

function toProduct(reader: GraphReader, { group, nodes }: Merged): SchemaOrgProduct {
  const canonical = nodes[0];
  // latest observation per seller (offers without a seller edge each stand alone)
  const latest = new Map<string, Observation>();
  for (const o of observationsOf(reader, nodes.map((n) => n.id))) latest.set(o.sellerId ?? o.offerId, o);
  const offers = [...latest.values()]
    .sort((a, b) => cmp(a.seller ?? '', b.seller ?? '') || byTimeThenId(a, b))
    .map(toOffer);

  const brand = firstDefined(nodes, (n) => str(targets(reader, n.id, 'brand')[0], 'name'));
  const category = firstDefined(nodes, (n) => str(targets(reader, n.id, 'category')[0], 'name'));
  const image = firstDefined(nodes, (n) => {
    const urls = targets(reader, n.id, 'image').map((i) => str(i, 'url')).filter((u): u is string => u !== undefined);
    return urls.length > 0 ? urls : undefined;
  });
  const fill = (key: string) => {
    const v = firstDefined(nodes, (n) => str(n, key));
    return v === undefined ? {} : { [key]: v };
  };
  const own = (key: string) => {
    const v = str(canonical, key);
    return v === undefined ? {} : { [key]: v };
  };
  const alternateIds = group.members.slice(1);

  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    '@id': canonical.id,
    name: str(canonical, 'name') ?? '',
    ...fill('description'), ...own('sku'), ...own('gtin'), ...fill('mpn'), ...own('url'),
    ...(brand !== undefined && { brand: { '@type': 'Brand' as const, name: brand } }),
    ...(category !== undefined && { category }),
    ...(image !== undefined && { image }),
    ...(alternateIds.length > 0 && { alternateIds }),
    offers,
    firstSeen: nodes.reduce((m, n) => (n.firstSeen < m ? n.firstSeen : m), canonical.firstSeen),
    lastSeen: nodes.reduce((m, n) => (n.lastSeen > m ? n.lastSeen : m), canonical.lastSeen),
  };
}

export function getProduct(reader: GraphReader, productId: string): SchemaOrgProduct | null {
  const merged = resolve(reader, productId);
  return merged === null ? null : toProduct(reader, merged);
}

export function searchProducts(reader: GraphReader, text: string, limit = 20): readonly SchemaOrgProduct[] {
  const canonicals = new Set(reader.findNodes({ type: 'Product', text, limit }).map((n) => canonicalId(reader, n.id)));
  return [...canonicals]
    .map((id) => getProduct(reader, id))
    .filter((p): p is SchemaOrgProduct => p !== null);
}

export function priceHistory(reader: GraphReader, productId: string): readonly PriceObservation[] {
  const merged = resolve(reader, productId);
  if (merged === null) return [];
  return observationsOf(reader, merged.nodes.map((n) => n.id)).map((o) => ({
    offerId: o.offerId,
    observedAt: o.observedAt,
    price: o.price,
    priceCurrency: o.priceCurrency,
    availability: o.availability,
    seller: o.seller,
    url: o.url,
  }));
}
