import type { GraphReader } from '../types.ts';
import { getProduct, searchProductsWithin, priceHistory } from '../query.ts';
import { compareOffers } from '../compare.ts';
import { ValidationError } from '../validate.ts';

export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MAX_LINE_BYTES = 1_000_000;

type Json = Record<string, unknown>;
const DEFAULT_LIMIT = 20;

const ANNOTATIONS = { readOnlyHint: true, openWorldHint: false };
const idProp = { type: 'string', minLength: 1, maxLength: 500 };
const TOOLS = [
  {
    name: 'get_product',
    description: "Get one product (schema.org JSON) with its latest offer per seller. Any known id resolves; '@id' in the result is the canonical id.",
    inputSchema: { type: 'object', properties: { productId: idProp }, required: ['productId'], additionalProperties: false },
    annotations: ANNOTATIONS,
  },
  {
    name: 'search_products',
    description:
      'Search products by name text. Returns {products, truncated}: products are schema.org products (use their ids with the other tools); truncated: true means the search stopped at its read budget, so narrow the query or lower limit.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 0, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: DEFAULT_LIMIT },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: ANNOTATIONS,
  },
  {
    name: 'price_history',
    description: 'Every observed price for a product, oldest first.',
    inputSchema: { type: 'object', properties: { productId: idProp }, required: ['productId'], additionalProperties: false },
    annotations: ANNOTATIONS,
  },
  {
    name: 'compare_offers',
    description:
      'Compare offers for a product across shops: the latest offer per shop, cheapest first inside each currency. Currencies are never converted. capturedAt shows how old each price is.',
    inputSchema: { type: 'object', properties: { productId: idProp }, required: ['productId'], additionalProperties: false },
    annotations: ANNOTATIONS,
  },
];

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneLine = (s: string, n: number): string => s.replace(/\s+/g, ' ').trim().slice(0, n);
const fail = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const ok = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const textResult = (text: string, isError = false) => ({
  content: [{ type: 'text', text }],
  ...(isError && { isError: true }),
});
const toolError = (m: string) => textResult(oneLine(m, 300), true);

function checkKeys(args: Json, allowed: readonly string[]): string | null {
  const extra = Object.keys(args).find((k) => !allowed.includes(k));
  return extra === undefined ? null : `unexpected argument: ${extra}`;
}

function strArg(args: Json, key: string, min: number, max: number): string | null {
  const v = args[key];
  if (typeof v !== 'string') return null;
  return v.length >= min && v.length <= max ? v : null;
}

function callTool(reader: GraphReader, name: string, rawArgs: unknown): object {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isObj(args)) return toolError('arguments must be an object');
  if (name === 'search_products') {
    const bad = checkKeys(args, ['query', 'limit']);
    if (bad) return toolError(bad);
    const query = strArg(args, 'query', 0, 200);
    if (query === null) return toolError('query must be a string of 0..200 characters');
    const limit = 'limit' in args ? args.limit : DEFAULT_LIMIT;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return toolError('limit must be an integer 1..100');
    }
    const { products, truncated } = searchProductsWithin(reader, query, limit);
    return textResult(JSON.stringify({ products, truncated }));
  }
  const bad = checkKeys(args, ['productId']);
  if (bad) return toolError(bad);
  const productId = strArg(args, 'productId', 1, 500);
  if (productId === null) return toolError('productId must be a string of 1..500 characters');
  const notFound = () => toolError(`product not found: ${productId}`);
  if (name === 'get_product') {
    const p = getProduct(reader, productId);
    return p === null ? notFound() : textResult(JSON.stringify(p));
  }
  if (name === 'compare_offers') {
    const c = compareOffers(reader, productId);
    return c === null ? notFound() : textResult(JSON.stringify(c));
  }
  if (name === 'price_history') {
    // an unknown product is an error, not an empty list
    if (getProduct(reader, productId) === null) return notFound();
    return textResult(JSON.stringify(priceHistory(reader, productId)));
  }
  return toolError(`Unknown tool: ${name.slice(0, 100)}`); // fail safe: never reached for listed tools
}

/** Pure: one parsed JSON value in, the response object out, or null when no response is due. */
export function handleMessage(reader: GraphReader, msg: unknown): object | null {
  try {
    if (!isObj(msg)) return fail(null, -32600, 'Invalid Request'); // includes batch arrays
    if (typeof msg.method === 'string' && !('id' in msg)) return null; // notification
    const id = typeof msg.id === 'string' || Number.isInteger(msg.id) ? msg.id : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || id === null) {
      return fail(id, -32600, 'Invalid Request');
    }
    const params = isObj(msg.params) ? msg.params : {};
    switch (msg.method) {
      case 'initialize': {
        const v = params.protocolVersion;
        const protocolVersion = typeof v === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(v) ? v : SUPPORTED_PROTOCOL_VERSIONS[0];
        return ok(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'product-graph', version: '0.6.0' },
          instructions: 'Read-only product graph; product ids come from search_products; compare_offers lists shop prices.',
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: TOOLS });
      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string' || !TOOLS.some((t) => t.name === name)) {
          return fail(id, -32602, `Unknown tool: ${typeof name === 'string' ? name.slice(0, 100) : typeof name}`);
        }
        try {
          return ok(id, callTool(reader, name, params.arguments));
        } catch (e) {
          // only validation messages are safe to show; anything else may leak SQL or internals
          return ok(id, toolError(e instanceof ValidationError ? e.message : 'internal error'));
        }
      }
      default:
        return fail(id, -32601, 'Method not found');
    }
  } catch {
    return fail(null, -32603, 'Internal error');
  }
}

function handleLine(reader: GraphReader, line: string): object | null {
  if (line.trim() === '') return null;
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return fail(null, -32700, 'Parse error');
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, 'Parse error');
  }
  return handleMessage(reader, msg);
}

/** Reads newline-delimited JSON from input, writes one JSON response per line to output. */
export async function serveStdio(reader: GraphReader, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<void> {
  let closed = false; // output failed (e.g. EPIPE): stop serving quietly
  output.on('error', () => {
    closed = true;
    (input as { destroy?: () => void }).destroy?.(); // ends the read loop
  });
  // Resolves when the write buffer drains; also on error/close so we never hang.
  const drained = () => new Promise<void>((res) => {
    const done = () => { output.off('drain', done); output.off('close', done); output.off('error', done); res(); };
    output.once('drain', done); output.once('close', done); output.once('error', done);
  });
  const send = async (r: object | null) => {
    if (r === null || closed) return;
    if (!output.write(JSON.stringify(r) + '\n')) await drained(); // backpressure: pauses reading
  };
  let buf = '';
  let overflow = false; // inside an oversized line: drop until its newline
  input.setEncoding('utf8');
  try {
    for await (const chunk of input) {
      if (closed) break;
      buf += chunk as string;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (overflow) overflow = false;
        else await send(handleLine(reader, line));
      }
      if (!overflow && buf.length > MAX_LINE_BYTES) {
        await send(fail(null, -32700, 'Parse error'));
        overflow = true;
      }
      if (overflow) buf = '';
    }
    if (!overflow && buf !== '') await send(handleLine(reader, buf));
  } catch (e) {
    if (!closed) throw e;
  }
}
