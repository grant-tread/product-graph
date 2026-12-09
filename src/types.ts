export type JsonValue =
  | string | number | boolean | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Raw captured content. The only thing an extractor ever sees. */
export interface CaptureInput {
  readonly url: string;        // absolute http(s) URL the body came from
  readonly capturedAt: string; // ISO 8601 UTC with milliseconds, e.g. 2026-11-01T10:00:00.000Z
  readonly contentType: 'text/html' | 'application/json';
  readonly body: string;
}

export interface OfferRecord {
  readonly price: string;               // decimal string, /^\d+(\.\d+)?$/
  readonly priceCurrency: string;       // ISO 4217, /^[A-Z]{3}$/
  readonly availability: string | null; // schema.org local name, e.g. "InStock"
  readonly seller: string | null;       // seller display name
  readonly url: string | null;          // absolute http(s) URL
  readonly borrowedFrom?: string;       // extractor name when the offer came from another extractor than the record's
}

export interface ProductRecord {
  readonly name: string;                // non-empty, trimmed
  readonly description: string | null;  // at most 2000 chars
  readonly sku: string | null;
  readonly gtin: string | null;         // exactly 14 digits (left-padded with zeros)
  readonly mpn: string | null;
  readonly brand: string | null;
  readonly category: readonly string[]; // path, root first; [] when unknown
  readonly images: readonly string[];   // absolute http(s) URLs, de-duplicated
  readonly offers: readonly OfferRecord[];
  readonly source: {
    readonly url: string;               // CaptureInput.url, unchanged
    readonly capturedAt: string;        // CaptureInput.capturedAt, unchanged
    readonly extractor: string;         // Extractor.name
  };
}

/** Adapter interface. Synchronous and pure. Returns [] when nothing is found. Never throws on bad content. */
export interface Extractor {
  readonly name: string;
  extract(input: CaptureInput): readonly ProductRecord[];
}

export type NodeType =
  | 'Product' | 'Brand' | 'Organization' | 'Category'
  | 'ImageObject' | 'WebPage' | 'Offer' | 'CaptureEvent';

export type EdgeType =
  | 'brand' | 'category' | 'image' | 'offers' | 'seller'
  | 'mainEntityOfPage' | 'observed' | 'capturedFrom';

export interface GraphNode {
  readonly id: string;
  readonly type: NodeType;
  readonly props: { readonly [key: string]: JsonValue }; // no top-level null values: omit the key
}

export interface GraphEdge {
  readonly id: string;   // `${from}|${type}|${to}`
  readonly type: EdgeType;
  readonly from: string; // node id
  readonly to: string;   // node id
}

/** One capture of one product. */
export interface LocalGraph {
  readonly version: 1;
  readonly capturedAt: string; // = record.source.capturedAt
  readonly sourceUrl: string;  // = record.source.url
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

export interface StoredNode extends GraphNode {
  readonly firstSeen: string; // earliest capturedAt of a graph containing this node
  readonly lastSeen: string;  // latest capturedAt of a graph containing this node
}

export interface MergeResult {
  readonly nodesInserted: number;
  readonly nodesUpdated: number; // existing entity nodes touched; Offer/CaptureEvent never count
  readonly edgesInserted: number;
}

export interface FindQuery {
  readonly type?: NodeType;
  readonly text?: string;  // case-insensitive substring of props.name
  readonly limit?: number; // default 20, clamped to 1..100
}

export interface GraphReader {
  getNode(id: string): StoredNode | null;
  findNodes(query: FindQuery): readonly StoredNode[];              // order: lastSeen desc, id asc
  edgesFrom(id: string, type?: EdgeType): readonly GraphEdge[];    // order: id asc
  edgesTo(id: string, type?: EdgeType): readonly GraphEdge[];      // order: id asc
  stats(): { readonly nodes: number; readonly edges: number };
  readonly linksFrom?: (aliasId: string, limit: number) => readonly string[]; // target ids, asc, at most limit
  readonly linksTo?: (targetId: string, limit: number) => readonly string[];  // alias ids, asc, at most limit
}

export interface GraphStore extends GraphReader {
  merge(graph: LocalGraph): MergeResult; // validates, one transaction, idempotent
  close(): void;
}

/** What agents get back: schema.org JSON-LD. Optional keys are omitted, never null. */
export interface SchemaOrgOffer {
  readonly '@type': 'Offer';
  readonly '@id': string;
  readonly price: string;
  readonly priceCurrency: string;
  readonly availability?: string; // `https://schema.org/${localName}`
  readonly seller?: { readonly '@type': 'Organization'; readonly name: string };
  readonly url?: string;
  readonly observedAt: string;    // extension key: when we saw this price
}

export interface SchemaOrgProduct {
  readonly '@context': 'https://schema.org';
  readonly '@type': 'Product';
  readonly '@id': string;         // graph node id
  readonly name: string;
  readonly description?: string;
  readonly sku?: string;
  readonly gtin?: string;
  readonly mpn?: string;
  readonly url?: string;
  readonly brand?: { readonly '@type': 'Brand'; readonly name: string };
  readonly category?: string;     // "Lighting > Table Lamps"
  readonly image?: readonly string[];
  readonly offers: readonly SchemaOrgOffer[]; // latest observation per seller
  readonly alternateIds?: readonly string[]; // group members other than '@id', id asc
  readonly firstSeen: string;     // extension key
  readonly lastSeen: string;      // extension key
}

export interface ProductLink { readonly alias: string; readonly target: string } // both are product ids

export interface ProductGroup {
  readonly canonical: string;          // id every member resolves to
  readonly members: readonly string[]; // canonical first, then the others id asc; ids, not necessarily nodes
  readonly truncated: boolean;         // scan budget ran out; members may be incomplete
}

export interface ComparedOffer {
  readonly offerId: string;
  readonly seller: string | null;
  readonly price: string;
  readonly priceCurrency: string;
  readonly availability: string | null; // local name, e.g. "InStock"
  readonly url: string | null;
  readonly capturedAt: string;          // the offer's observedAt
  readonly borrowedFrom?: string;       // extractor name, only when the offer was taken from another extractor
}
export interface OfferComparison {
  readonly productId: string;                 // canonical id
  readonly name: string;
  readonly alternateIds: readonly string[];   // [] when none
  readonly truncated: boolean;                // group truncated, or a currency list was cut
  readonly currencies: readonly { readonly priceCurrency: string; readonly offers: readonly ComparedOffer[] }[];
}

export interface PriceObservation {
  readonly offerId: string;
  readonly observedAt: string;
  readonly price: string;
  readonly priceCurrency: string;
  readonly availability: string | null;
  readonly seller: string | null;
  readonly url: string | null;
}
