import type { CaptureInput, EdgeType, LocalGraph, NodeType, ProductRecord } from './types.ts';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const ISO_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PRICE = /^\d+(\.\d+)?$/;
const CURRENCY = /^[A-Z]{3}$/;
const GTIN14 = /^\d{14}$/;
const MAX_DESCRIPTION = 2000;

const ID_PREFIX: Readonly<Record<NodeType, string>> = {
  Product: 'product:',
  Brand: 'brand:',
  Organization: 'org:',
  Category: 'category:',
  ImageObject: 'image:',
  WebPage: 'page:',
  Offer: 'offer:',
  CaptureEvent: 'capture:',
};
const EDGE_TYPES: ReadonlySet<string> = new Set<EdgeType>([
  'brand', 'category', 'image', 'offers', 'seller', 'mainEntityOfPage', 'observed', 'capturedFrom',
]);

function fail(path: string, rule: string): never {
  throw new ValidationError(`${path}: ${rule}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function object(v: unknown, path: string): Record<string, unknown> {
  return isObject(v) ? v : fail(path, 'must be an object');
}

function array(v: unknown, path: string): readonly unknown[] {
  return Array.isArray(v) ? v : fail(path, 'must be an array');
}

function string(v: unknown, path: string): string {
  return typeof v === 'string' ? v : fail(path, 'must be a string');
}

function nullableString(v: unknown, path: string): void {
  if (v !== null) string(v, path);
}

function httpUrl(v: unknown, path: string): void {
  const s = string(v, path);
  let protocol: string;
  try {
    protocol = new URL(s).protocol;
  } catch {
    return fail(path, 'must be an absolute URL');
  }
  if (protocol !== 'http:' && protocol !== 'https:') fail(path, 'must be http(s)');
}

function timestamp(v: unknown, path: string): void {
  if (!ISO_UTC_MS.test(string(v, path))) fail(path, 'must be ISO 8601 UTC with milliseconds');
}

export function validateCaptureInput(value: unknown): CaptureInput {
  const o = object(value, 'CaptureInput');
  httpUrl(o.url, 'CaptureInput.url');
  timestamp(o.capturedAt, 'CaptureInput.capturedAt');
  if (o.contentType !== 'text/html' && o.contentType !== 'application/json') {
    fail('CaptureInput.contentType', "must be 'text/html' or 'application/json'");
  }
  string(o.body, 'CaptureInput.body');
  return value as CaptureInput;
}

function validateOffer(value: unknown, path: string): void {
  const o = object(value, path);
  if (!PRICE.test(string(o.price, `${path}.price`))) fail(`${path}.price`, 'must be a decimal string like "49.99"');
  if (!CURRENCY.test(string(o.priceCurrency, `${path}.priceCurrency`))) {
    fail(`${path}.priceCurrency`, 'must be 3 uppercase letters');
  }
  nullableString(o.availability, `${path}.availability`);
  nullableString(o.seller, `${path}.seller`);
  if (o.url !== null) httpUrl(o.url, `${path}.url`);
  if (o.borrowedFrom !== undefined && string(o.borrowedFrom, `${path}.borrowedFrom`).length === 0) {
    fail(`${path}.borrowedFrom`, 'must be a non-empty string when present');
  }
}

export function validateProductRecord(value: unknown): ProductRecord {
  const p = 'ProductRecord';
  const o = object(value, p);
  const name = string(o.name, `${p}.name`);
  if (name.length === 0 || name !== name.trim()) fail(`${p}.name`, 'must be non-empty and trimmed');
  if (o.description !== null && string(o.description, `${p}.description`).length > MAX_DESCRIPTION) {
    fail(`${p}.description`, `must be at most ${MAX_DESCRIPTION} chars`);
  }
  nullableString(o.sku, `${p}.sku`);
  if (o.gtin !== null && !GTIN14.test(string(o.gtin, `${p}.gtin`))) fail(`${p}.gtin`, 'must be exactly 14 digits');
  nullableString(o.mpn, `${p}.mpn`);
  nullableString(o.brand, `${p}.brand`);
  array(o.category, `${p}.category`).forEach((c, i) => string(c, `${p}.category[${i}]`));
  const images = array(o.images, `${p}.images`);
  images.forEach((u, i) => httpUrl(u, `${p}.images[${i}]`));
  if (new Set(images).size !== images.length) fail(`${p}.images`, 'must be de-duplicated');
  array(o.offers, `${p}.offers`).forEach((of, i) => validateOffer(of, `${p}.offers[${i}]`));
  const s = object(o.source, `${p}.source`);
  httpUrl(s.url, `${p}.source.url`);
  timestamp(s.capturedAt, `${p}.source.capturedAt`);
  string(s.extractor, `${p}.source.extractor`);
  return value as ProductRecord;
}

function validateNodes(value: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  array(value, 'LocalGraph.nodes').forEach((n, i) => {
    const path = `LocalGraph.nodes[${i}]`;
    const node = object(n, path);
    const id = string(node.id, `${path}.id`);
    if (typeof node.type !== 'string' || !Object.hasOwn(ID_PREFIX, node.type)) {
      fail(`${path}.type`, 'must be a known NodeType');
    }
    const prefix = ID_PREFIX[node.type as NodeType];
    if (!id.startsWith(prefix)) fail(`${path}.id`, `must start with '${prefix}' for type ${String(node.type)}`);
    if (ids.has(id)) fail(`${path}.id`, `duplicate node id ${id}`);
    ids.add(id);
    const props = object(node.props, `${path}.props`);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined) fail(`${path}.props.${k}`, 'must not be null (omit the key)');
    }
  });
  return ids;
}

function validateEdges(value: unknown, nodeIds: ReadonlySet<string>): void {
  const ids = new Set<string>();
  array(value, 'LocalGraph.edges').forEach((e, i) => {
    const path = `LocalGraph.edges[${i}]`;
    const edge = object(e, path);
    const id = string(edge.id, `${path}.id`);
    const type = string(edge.type, `${path}.type`);
    const from = string(edge.from, `${path}.from`);
    const to = string(edge.to, `${path}.to`);
    if (!EDGE_TYPES.has(type)) fail(`${path}.type`, 'must be a known EdgeType');
    if (id !== `${from}|${type}|${to}`) fail(`${path}.id`, 'must equal from|type|to');
    if (!nodeIds.has(from)) fail(`${path}.from`, `references missing node ${from}`);
    if (!nodeIds.has(to)) fail(`${path}.to`, `references missing node ${to}`);
    if (ids.has(id)) fail(`${path}.id`, `duplicate edge id ${id}`);
    ids.add(id);
  });
}

export function validateLocalGraph(value: unknown): LocalGraph {
  const o = object(value, 'LocalGraph');
  if (o.version !== 1) fail('LocalGraph.version', 'must be 1');
  timestamp(o.capturedAt, 'LocalGraph.capturedAt');
  httpUrl(o.sourceUrl, 'LocalGraph.sourceUrl');
  validateEdges(o.edges, validateNodes(o.nodes));
  return value as LocalGraph;
}
