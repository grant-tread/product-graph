# product-graph

Offline pipeline: a saved product page (`.html`) or JSON file (`.json`) becomes a normalized
product record, then a local graph file, then merges into a persistent SQLite graph that
answers queries as schema.org JSON. No network access, no dependencies. Needs Node 24+.

## Commands

```sh
node src/cli.ts capture <file.html|file.json> --url <url> [--at <iso>] [--out <dir>]
node src/cli.ts merge <graph.json>... [--db <path>]
node src/cli.ts get <productId> [--db <path>]
node src/cli.ts search <text> [--db <path>]
node src/cli.ts history <productId> [--db <path>]
node src/cli.ts mcp [--db <path>]
```

- `capture` writes one `<capture hash>.graph.json` per product (default `--out data/graphs`,
  default `--at` now) and prints the paths.
- Database path: `--db`, else env `PRODUCT_GRAPH_DB`, else `data/products.db`.
- Output is JSON on stdout. Errors go to stderr: exit 1 on failure, 2 on bad usage.

## Fixture walk-through

```sh
node src/cli.ts capture fixtures/lamp-2026-11-01.html --url https://shop.example.com/p/aurora-table-lamp --at 2026-11-01T10:00:00.000Z
node src/cli.ts capture fixtures/lamp-2026-11-15.html --url "https://shop.example.com/p/aurora-table-lamp?utm_source=news#reviews" --at 2026-11-15T10:00:00.000Z
node src/cli.ts merge data/graphs/*.graph.json
node src/cli.ts get product:gtin:04006381333931
node src/cli.ts history product:gtin:04006381333931   # 49.99 then 39.99
node src/cli.ts search lamp
```

`test/e2e.test.ts` runs this flow, plus the chair JSON fixture and the no-product page.

## Live capture (self-hosted Firecrawl)

```
node src/cli.ts capture-url <url> [--out <dir>]
```

Fetches the page through your own Firecrawl server (HTTP only, `rawHtml` format; our JSON-LD
extractor does the parsing, no LLM or paid API) and writes the same graph files as `capture`.
The Firecrawl stack must already be running; if it is not, the command exits 1 with
"firecrawl unreachable". Firecrawl is AGPL-3.0; we only call it over HTTP.

| Env var | Default | Meaning |
| --- | --- | --- |
| `FIRECRAWL_API_URL` | `http://127.0.0.1:3002` | http(s) base URL of the server |
| `FIRECRAWL_API_KEY` | unset | sent as a Bearer token only when set (self-host needs none) |
| `FIRECRAWL_TIMEOUT_MS` | `60000` | scrape timeout; the request aborts 5 s later |

## MCP server

`mcp` serves the graph to an agent over stdio (newline-delimited JSON-RPC). It opens the
database read-only, so nothing a client sends can change it, and it never creates the file.

| Tool | Arguments | Returns |
|---|---|---|
| `get_product` | `productId` | schema.org Product with the latest offer per seller; error if unknown |
| `search_products` | `query`, `limit?` (1-100, default 20) | array of schema.org Products |
| `price_history` | `productId` | oldest-first array of price observations; error if unknown |

```sh
claude mcp add product-graph -- node /abs/path/src/cli.ts mcp --db /abs/path/data/products.db
```

Use absolute paths: MCP clients start the server from another directory.

## Risks and open questions

1. Terms of service and legal: calling a site's private APIs, or scraping at all, can
   breach its terms and in some places the law. Iteration 1 touches no site. Before
   iteration 2: which sites, and is personal, low-volume use the only use?
2. Secrets: a generated live-capture client may hardcode cookies and tokens, and a default
   provider may drive your real, logged-in browser. Use logged-out sessions, a gitignored
   output directory, and never commit it.
3. Write endpoints: a generated client is not read-only by default (it may include
   add-to-cart calls). Only call methods you have read.
4. Anti-bot measures: replayed headers go stale or get blocked. Expect per-site upkeep;
   JSON-LD from a page you saved yourself avoids this.
5. Personal data: HAR files hold cookies, account and address data. We store only
   whitelisted product fields; HARs stay out of the repo.
6. Cost: each live-capture run is an agentic LLM session. It is a per-site, one-off cost,
   with re-runs when a site changes.
7. `node:sqlite` still prints an ExperimentalWarning on Node 24; its API could change.
8. Open: which tool and which three sites matter most for iteration 2? Is a local MCP
   server or an HTTP endpoint the preferred agent surface?
