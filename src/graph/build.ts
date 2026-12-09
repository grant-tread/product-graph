import type { EdgeType, GraphEdge, GraphNode, JsonValue, LocalGraph, NodeType, ProductRecord } from '../types.ts';
import { validateLocalGraph, validateProductRecord } from '../validate.ts';
import { canonicalUrl, hash16, productId, slug } from './ids.ts';

type Props = { readonly [key: string]: JsonValue };

const node = (id: string, type: NodeType, props: Props): GraphNode => ({ id, type, props });
const edge = (from: string, type: EdgeType, to: string): GraphEdge => ({ id: `${from}|${type}|${to}`, type, from, to });
/** Drops null/undefined values so props never hold them. */
const clean = (props: { readonly [key: string]: JsonValue | undefined }): Props =>
  Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined && v !== null)) as Props;
const dedupe = <T extends { readonly id: string }>(items: readonly T[]): readonly T[] =>
  [...new Map(items.map((i) => [i.id, i])).values()];

export function buildLocalGraph(input: ProductRecord): LocalGraph {
  const r = validateProductRecord(input);
  const { url: sourceUrl, capturedAt, extractor } = r.source;
  const canonical = canonicalUrl(sourceUrl);
  const host = new URL(canonical).hostname;
  const pid = productId(r);
  const pageId = `page:${hash16(canonical)}`;
  const captureId = `capture:${hash16(pid + '|' + sourceUrl + '|' + capturedAt)}`;

  const nodes: GraphNode[] = [
    node(pid, 'Product', clean({
      name: r.name, description: r.description, sku: r.sku, gtin: r.gtin, mpn: r.mpn, url: canonical,
    })),
    node(pageId, 'WebPage', { url: canonical, host }),
    node(captureId, 'CaptureEvent', {
      capturedAt, extractor, sourceUrl, record: r as unknown as JsonValue,
    }),
  ];
  const edges: GraphEdge[] = [
    edge(pid, 'mainEntityOfPage', pageId),
    edge(captureId, 'observed', pid),
    edge(captureId, 'capturedFrom', pageId),
  ];

  if (r.brand) {
    const id = `brand:${slug(r.brand)}`;
    nodes.push(node(id, 'Brand', { name: r.brand }));
    edges.push(edge(pid, 'brand', id));
  }
  if (r.category.length > 0) {
    const id = `category:${r.category.map(slug).join('/')}`;
    nodes.push(node(id, 'Category', { name: r.category.join(' > ') }));
    edges.push(edge(pid, 'category', id));
  }
  for (const url of r.images) {
    const id = `image:${hash16(url)}`;
    nodes.push(node(id, 'ImageObject', { url }));
    edges.push(edge(pid, 'image', id));
  }
  for (const o of r.offers) {
    const sellerName = o.seller ?? host;
    const orgId = `org:${slug(sellerName)}`;
    const offerId = `offer:${hash16([pid, orgId, o.price, o.priceCurrency, capturedAt].join('|'))}`;
    nodes.push(
      node(orgId, 'Organization', { name: sellerName }),
      node(offerId, 'Offer', clean({
        price: o.price, priceCurrency: o.priceCurrency, availability: o.availability,
        url: o.url ?? canonical, observedAt: capturedAt, borrowedFrom: o.borrowedFrom,
      })),
    );
    edges.push(edge(pid, 'offers', offerId), edge(offerId, 'seller', orgId), edge(captureId, 'observed', offerId));
  }

  return validateLocalGraph({
    version: 1, capturedAt, sourceUrl, nodes: dedupe(nodes), edges: dedupe(edges),
  });
}
