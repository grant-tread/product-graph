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
| `compare_offers` | `productId` | latest offer per shop, cheapest first inside each currency (currencies are never converted); `capturedAt` shows how old each price is; error if unknown |

```sh
claude mcp add product-graph -- node /abs/path/src/cli.ts mcp --db /abs/path/data/products.db
```

Use absolute paths: MCP clients start the server from another directory.

## Cross-shop identity

Shops expose different identifiers for one product; offers still attach to one product.
Nothing is re-keyed: links are stored in a table and resolved at read time.

1. Keys of a record: GTIN, brand+MPN, shop SKU (a `product:url:` id is never a key).
2. Each weaker key links to the record's strongest key (gtin > brand+mpn > sku).
3. A GTIN never resolves to anything else; a brand+MPN claimed by two GTINs belongs to neither.
4. Any known id (old mpn or sku id included) returns the merged product; `@id` is the canonical id and the others are in `alternateIds`.
5. Result is independent of merge order; junk MPNs (`N/A`, under 3 characters, ...) never link.

Known limit: a weaker key never pulls a stronger one, so a shop that showed brand+MPN+SKU
once and GTIN+SKU later can end up as two products.

An existing database is upgraded by running any read-write command once, e.g.
`node src/cli.ts search ""`. Read-only servers (`mcp`, `mcp-http`) do not migrate.
`test/e2e-identity.test.ts` runs this with three shop fixtures.

## MCP over HTTP

```sh
node src/cli.ts mcp-http [--db <path>] [--host <ip>] [--port <n>]
```

Same tools as `mcp`, over Streamable HTTP at `/mcp`: stateless, POST only, JSON responses,
no SSE, no session id. The database is opened read-only.

| Env var | Default | Meaning |
| --- | --- | --- |
| `PRODUCT_GRAPH_HTTP_TOKEN` | unset | bearer token, 32 to 512 printable ASCII chars (`openssl rand -base64 32`); required for a non-loopback host |
| `PRODUCT_GRAPH_HTTP_HOST` | `127.0.0.1` | bind address (`--host` wins) |
| `PRODUCT_GRAPH_HTTP_PORT` | `3920` | port (`--port` wins; 0 picks one) |
| `PRODUCT_GRAPH_HTTP_ORIGINS` | unset | comma-separated extra allowed Origins |

The token comes from the environment only, never a flag. Status codes, first failing rule wins:

| Status | When |
| --- | --- |
| 403 | on a loopback bind, `Host` is not exactly `localhost`, `127.0.0.1` or `[::1]` with a port equal to `--port` (any port when `--port 0`), or is missing or duplicated (`host not allowed`); `Origin` not allowed |
| 401 | token set and `Authorization: Bearer` missing or wrong (`WWW-Authenticate` sent) |
| 404 | path is not exactly `/mcp` |
| 405 | method is not POST (`Allow: POST`) |
| 415 | content type is not `application/json` |
| 406 | `Accept` excludes `application/json` |
| 400 | unsupported `MCP-Protocol-Version`, bad `Content-Length`, duplicate `Origin`, `Authorization`, `Content-Type` or `Accept` headers, bad JSON, batch array |
| 413 | body over 1 MB |
| 202 | notification or client response (no body) |
| 500 | handler threw |

Behind a port-forward or a proxy that rewrites `Host` (for example to a public name or a different port), requests get 403 `host not allowed`; make the proxy pass a loopback `Host` with the server's port.

```sh
claude mcp add --transport http product-graph http://127.0.0.1:3920/mcp --header "Authorization: Bearer $PRODUCT_GRAPH_HTTP_TOKEN"
```

Limits: no TLS (put a reverse proxy in front for anything off loopback); no rate limiting;
any client can fill the 64 connection slots before auth; a static bearer token will not
satisfy hosted connectors that expect OAuth; do not expose a token-less loopback server
through a tunnel.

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
