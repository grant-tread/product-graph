import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { captureToGraphs } from './pipeline.ts';
import { captureLive, firecrawlConfigFromEnv } from './capture/firecrawl.ts';
import { fetchPlain } from './capture/plain.ts';
import { saveLocalGraph, loadLocalGraph } from './graph/file.ts';
import { serveStdio } from './mcp/server.ts';
import { ConfigError, httpConfig, isLoopbackHost, type HttpConfig } from './mcp/http-policy.ts';
import { createMcpHttpServer } from './mcp/http.ts';
import type { Server } from 'node:http';
import { openStore } from './store/sqlite.ts';
import { SCHEMA_VERSION } from './store/schema.ts';
import { schemaVersionOf } from './store/version.ts';
import { getProduct, searchProducts, priceHistory } from './query.ts';
import type { CaptureInput } from './types.ts';
import { AuditInputError, runAudit } from './audit/run.ts';
import { renderJson, renderText } from './audit/report.ts';
import { benchOutput } from './bench/run.ts';
import { collect } from './audit/collect.ts';
import { renderReviewText, review } from './audit/review.ts';

class UsageError extends Error {}

/** Pre-rendered stdout text plus an exit code; main writes it raw. */
export class TextOutput {
  readonly text: string;
  readonly exitCode: 0 | 1;
  constructor(text: string, exitCode: 0 | 1) {
    this.text = text;
    this.exitCode = exitCode;
  }
}

const USAGE = `usage:
  capture <file.html|file.json> --url <url> [--at <iso>] [--out <dir>]
  capture-url <url> [--out <dir>] [--fetch plain|firecrawl]
  merge <graph.json>... [--db <path>]
  get <productId> [--db <path>]
  search <text> [--db <path>]
  history <productId> [--db <path>]
  audit <dir> [--manifest <file>] [--baseline <file>] [--min-score <0-100>] [--format text|json]
  collect <dir> --list <file> [--fetch plain|firecrawl]
  review <dir> [--review <file>] [--write] [--format text|json]
  bench [--format text|json]
  mcp [--db <path>]
  mcp-http [--db <path>] [--host <ip>] [--port <n>]   (token: PRODUCT_GRAPH_HTTP_TOKEN)`;
const MCP_DONE = Symbol('mcp-done'); // run() result meaning "stdout already used by the server"

const CONTENT_TYPES: Record<string, CaptureInput['contentType']> = {
  '.html': 'text/html',
  '.json': 'application/json',
};

function openDb(path: string | undefined) {
  const p = path ?? process.env.PRODUCT_GRAPH_DB ?? 'data/products.db';
  mkdirSync(dirname(p), { recursive: true });
  return openStore(p);
}

/** S7: refuse a newer schema, warn once on version 0, silent otherwise. */
function checkSchemaNotice(cmd: string, path: string): void {
  const v = schemaVersionOf(path);
  if (v > SCHEMA_VERSION) throw new Error(`${cmd}: database schema is newer than this program`);
  if (v < 1) {
    console.error(`warning: ${cmd}: database has no identity links (schema version 0); products from different shops are not merged. Upgrade once with: node src/cli.ts search "" --db ${path}`);
  }
}

function listen(server: Server, cfg: HttpConfig): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => {
      server.off('error', reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

async function serveHttp(path: string, host: string | undefined, port: string | undefined): Promise<symbol> {
  let cfg: HttpConfig;
  try {
    cfg = httpConfig({ host, port }, process.env);
  } catch (e) {
    if (e instanceof ConfigError) throw new Error(`mcp-http: ${e.message}`);
    throw e;
  }
  if (!existsSync(path)) throw new Error(`mcp-http: database not found: ${path}`);
  checkSchemaNotice('mcp-http', path);
  const store = openStore(path, { readOnly: true });
  const server = createMcpHttpServer(store, cfg);
  let actual: number;
  try {
    actual = await listen(server, cfg);
  } catch (e) {
    store.close();
    throw new Error(`mcp-http: ${(e as Error).message}`);
  }
  return new Promise((resolve) => {
    // Handlers come first: a signal sent on seeing the listening line must not hit the default action.
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      server.close(() => { store.close(); resolve(MCP_DONE); });
      server.closeAllConnections();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const shown = cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host;
    if (cfg.token === null) console.error('warning: no token set; any local process can read the graph');
    if (!isLoopbackHost(cfg.host)) console.error('warning: plain HTTP on a non-loopback address; put TLS in front');
    console.error(`product-graph mcp-http listening on http://${shown}:${actual}/mcp (auth: ${cfg.token === null ? 'none' : 'bearer'})`);
  });
}

function writeGraphs(input: CaptureInput, out: string): string[] {
  return captureToGraphs(input).map((g) => {
    const captureNode = g.nodes.find((n) => n.type === 'CaptureEvent');
    const hash = (captureNode?.id ?? '').replace(/^capture:/, '');
    const path = join(out, `${hash}.graph.json`);
    saveLocalGraph(g, path);
    return path;
  });
}

function capture(file: string, url: string | undefined, at: string | undefined, out: string): unknown {
  const contentType = CONTENT_TYPES[extname(file).toLowerCase()];
  if (!contentType) throw new UsageError('capture: file must end in .html or .json');
  if (!url) throw new UsageError('capture: --url is required');
  const body = readFileSync(file, 'utf8');
  return writeGraphs({ url, capturedAt: at ?? new Date().toISOString(), contentType, body }, out);
}

export function run(argv: readonly string[]): unknown {
  // capture-url returns a Promise; main awaits it.
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        url: { type: 'string' },
        at: { type: 'string' },
        out: { type: 'string' },
        db: { type: 'string' },
        host: { type: 'string' },
        port: { type: 'string' },
        manifest: { type: 'string' },
        baseline: { type: 'string' },
        'min-score': { type: 'string' },
        format: { type: 'string' },
        list: { type: 'string' },
        fetch: { type: 'string' },
        review: { type: 'string' },
        write: { type: 'boolean' },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values, positionals } = parsed;
  const [cmd, ...args] = positionals;
  const auditOnly = (['manifest', 'baseline', 'min-score'] as const).find((k) => values[k] !== undefined);
  if (auditOnly && cmd !== 'audit') throw new UsageError(`${cmd ?? 'command'}: --${auditOnly} is only for audit`);
  if (values.format !== undefined && cmd !== 'audit' && cmd !== 'bench' && cmd !== 'review') throw new UsageError(`${cmd ?? 'command'}: --format is only for audit, bench and review`);
  if (values.list !== undefined && cmd !== 'collect') throw new UsageError(`${cmd ?? 'command'}: --list is only for collect`);
  if (values.fetch !== undefined && cmd !== 'collect' && cmd !== 'capture-url') throw new UsageError(`${cmd ?? 'command'}: --fetch is only for collect and capture-url`);
  if (values.fetch !== undefined && values.fetch !== 'plain' && values.fetch !== 'firecrawl') throw new UsageError(`${cmd}: --fetch must be plain or firecrawl`);
  const reviewOnly = (['review', 'write'] as const).find((k) => values[k] !== undefined);
  if (reviewOnly && cmd !== 'review') throw new UsageError(`${cmd ?? 'command'}: --${reviewOnly} is only for review`);
  const foreign = (['db', 'url', 'at', 'out', 'host', 'port'] as const).find((k) => values[k] !== undefined);
  if (foreign && (cmd === 'audit' || cmd === 'bench' || cmd === 'collect' || cmd === 'review')) throw new UsageError(`${cmd}: --${foreign} is not accepted`);
  if (cmd === 'capture') {
    if (args.length !== 1) throw new UsageError('capture: expected one file');
    return capture(args[0]!, values.url, values.at, values.out ?? 'data/graphs');
  }
  if (cmd === 'capture-url') {
    if (args.length !== 1) throw new UsageError('capture-url: expected one url');
    const out = values.out ?? 'data/graphs';
    const capturePage = values.fetch === 'plain' ? fetchPlain(args[0]!) : captureLive(args[0]!, firecrawlConfigFromEnv());
    return capturePage.then((input) => writeGraphs(input, out));
  }
  if (cmd === 'mcp') {
    if (args.length !== 0) throw new UsageError('mcp: takes no arguments');
    const path = values.db ?? process.env.PRODUCT_GRAPH_DB ?? 'data/products.db';
    if (!existsSync(path)) throw new Error(`mcp: database not found: ${path}`);
    checkSchemaNotice('mcp', path);
    const store = openStore(path, { readOnly: true });
    return serveStdio(store, process.stdin, process.stdout).finally(() => store.close()).then(() => MCP_DONE);
  }
  if (cmd === 'mcp-http') {
    if (args.length !== 0) throw new UsageError('mcp-http: takes no arguments');
    return serveHttp(values.db ?? process.env.PRODUCT_GRAPH_DB ?? 'data/products.db', values.host, values.port);
  }
  if (cmd === 'audit') {
    if (args.length !== 1) throw new UsageError('audit: expected one directory');
    const format = values.format ?? 'text';
    if (format !== 'text' && format !== 'json') throw new UsageError('audit: --format must be text or json');
    const ms = values['min-score'];
    if (ms !== undefined && !(/^\d{1,3}$/.test(ms) && Number(ms) <= 100)) {
      throw new UsageError('audit: --min-score must be an integer 0-100');
    }
    try {
      const { report, exitCode } = runAudit({
        dir: args[0]!, manifest: values.manifest, baseline: values.baseline,
        minScore: ms === undefined ? undefined : Number(ms),
      });
      return new TextOutput(format === 'json' ? renderJson(report) : renderText(report), exitCode);
    } catch (e) {
      if (e instanceof UsageError) throw e;
      // Anything else is a bug or a race, never "the audit found problems": exit 2, no paths in the message.
      throw new UsageError(`audit: ${e instanceof AuditInputError ? e.message : `internal error (${e instanceof Error ? e.name : 'Error'})`}`);
    }
  }
  if (cmd === 'collect') {
    if (args.length !== 1) throw new UsageError('collect: expected one directory');
    if (values.list === undefined) throw new UsageError('collect: --list is required');
    return collect({ dir: args[0]!, list: values.list, fetcher: values.fetch as 'plain' | 'firecrawl' | undefined }).then(
      (r) => new TextOutput(`${JSON.stringify(r, null, 2)}\n`, r.skipped.length > 0 ? 1 : 0),
      (e) => { throw new UsageError(`collect: ${e instanceof AuditInputError ? e.message : `internal error (${e instanceof Error ? e.name : 'Error'})`}`); },
    );
  }
  if (cmd === 'review') {
    if (args.length !== 1) throw new UsageError('review: expected one directory');
    const format = values.format ?? 'text';
    if (format !== 'text' && format !== 'json') throw new UsageError('review: --format must be text or json');
    try {
      const tally = review({ dir: args[0]!, reviewFile: values.review, write: values.write });
      return new TextOutput(format === 'json' ? `${JSON.stringify(tally, null, 2)}\n` : renderReviewText(tally), 0);
    } catch (e) {
      throw new UsageError(`review: ${e instanceof AuditInputError ? e.message : `internal error (${e instanceof Error ? e.name : 'Error'})`}`);
    }
  }
  if (cmd === 'bench') {
    if (args.length !== 0) throw new UsageError('bench: takes no arguments');
    const format = values.format ?? 'text';
    if (format !== 'text' && format !== 'json') throw new UsageError('bench: --format must be text or json');
    try {
      return new TextOutput(benchOutput(format), 0);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  }
  if (cmd === 'merge' || cmd === 'get' || cmd === 'search' || cmd === 'history') {
    if (cmd === 'merge' ? args.length < 1 : args.length !== 1) {
      throw new UsageError(`${cmd}: wrong number of arguments`);
    }
    const store = openDb(values.db);
    try {
      if (cmd === 'merge') return args.map((f) => store.merge(loadLocalGraph(f)));
      if (cmd === 'get') return getProduct(store, args[0]!);
      if (cmd === 'search') return searchProducts(store, args[0]!);
      return priceHistory(store, args[0]!);
    } finally {
      store.close();
    }
  }
  throw new UsageError(cmd ? `unknown command: ${cmd}` : 'no command given');
}

if (import.meta.main) {
  try {
    const result = await run(process.argv.slice(2));
    if (result instanceof TextOutput) {
      process.stdout.write(result.text);
      process.exitCode = result.exitCode;
    } else if (result !== MCP_DONE) console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    const usage = e instanceof UsageError;
    console.error(`error: ${(e as Error).message}${usage ? `\n${USAGE}` : ''}`);
    process.exitCode = usage ? 2 : 1;
  }
}
