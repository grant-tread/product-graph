```text
  ██████╗ ██████╗  ██████╗ ██████╗ ██╗   ██╗ ██████╗████████╗
  ██╔══██╗██╔══██╗██╔═══██╗██╔══██╗██║   ██║██╔════╝╚══██╔══╝
  ██████╔╝██████╔╝██║   ██║██║  ██║██║   ██║██║        ██║
  ██╔═══╝ ██╔══██╗██║   ██║██║  ██║██║   ██║██║        ██║
  ██║     ██║  ██║╚██████╔╝██████╔╝╚██████╔╝╚██████╗   ██║
  ╚═╝     ╚═╝  ╚═╝ ╚═════╝ ╚═════╝  ╚═════╝  ╚═════╝   ╚═╝
   ██████╗ ██████╗  █████╗ ██████╗ ██╗  ██╗
  ██╔════╝ ██╔══██╗██╔══██╗██╔══██╗██║  ██║
  ██║  ███╗██████╔╝███████║██████╔╝███████║
  ██║   ██║██╔══██╗██╔══██║██╔═══╝ ██╔══██║
  ╚██████╔╝██║  ██║██║  ██║██║     ██║  ██║
   ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝  ╚═╝
```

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
node src/cli.ts audit <dir> [--manifest <file>] [--baseline <file>] [--min-score <0-100>] [--format text|json]
node src/cli.ts collect <dir> --list <file>
node src/cli.ts review <dir> [--review <file>] [--write] [--format text|json]
node src/cli.ts bench [--format text|json]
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
node src/cli.ts capture-url <url> [--out <dir>] [--fetch plain|firecrawl]
```

`--fetch plain` skips Firecrawl and fetches the page itself (see the kill test, step 2); the default is
`firecrawl`. Otherwise it fetches the page through your own Firecrawl server (HTTP only, `rawHtml` format; our JSON-LD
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
| `search_products` | `query`, `limit?` (1-100, default 20) | `{products, truncated}`: `products` is an array of schema.org Products; `truncated: true` means the search stopped at its budget of 20 000 reader calls per request (the product being built is dropped), so narrow the query or lower `limit` |
| `price_history` | `productId` | oldest-first array of price observations; error if unknown |
| `compare_offers` | `productId` | latest offer per shop, cheapest first inside each currency (currencies are never converted); `capturedAt` shows how old each price is; an offer taken from another extractor carries `borrowedFrom: <extractor name>`; error if unknown |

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

Product ids, first match wins: `product:gtin:<gtin>`; `product:mpn:<brand>:<mpn>` when brand and MPN are set and the MPN is not junk; `product:sku:<host>:<sku>`; else `product:url:<hash>`.
So two listings with brand "Acme" and MPN "N/A" are two products. Older `product:mpn:<brand>:<junk>` ids keep resolving; no new capture writes them.
In JSON-LD a `sku`, `mpn` or `gtin` given as a whole non-negative number is read as its digits; other numbers are ignored.
When a Product has no usable `sku`, the `sku` of its single inline Offer (not an AggregateOffer or `@id` reference, and only when there is exactly one) is used.

Known limit: a weaker key never pulls a stronger one, so a shop that showed brand+MPN+SKU
once and GTIN+SKU later can end up as two products.

An existing database is upgraded by running any read-write command once, e.g.
`node src/cli.ts search ""`. Read-only servers (`mcp`, `mcp-http`) do not migrate: on a
database without identity links (schema version 0) they print
`warning: <cmd>: database has no identity links (schema version 0); products from different shops are not merged. Upgrade once with: node src/cli.ts search "" --db <path>`
(`<cmd>` is `mcp` or `mcp-http`) and serve anyway; on a database newer than the program they exit 1 with
`database schema is newer than this program`.
`test/e2e-identity.test.ts` runs this with three shop fixtures.

## Merge

Merging a node that already exists is per key, last writer wins: each prop key keeps the
value with the greatest `(capturedAt, JSON text of the value)`, so every merge order gives the same row.
Capture times are stored per key in `nodes.prop_times`, which is why the schema version is 2: an older
program must not write such a database. Approximation: a row written before this change treats
all its keys as written at its `last_seen`. Offers and capture events are append-only.

## MCP over HTTP

```sh
node src/cli.ts mcp-http [--db <path>] [--host <ip>] [--port <n>]
```

Same tools as `mcp`, over Streamable HTTP at `/mcp`: stateless, POST only, JSON responses,
no SSE, no session id. The database is opened read-only.

This is a legacy-era server (MCP 2025-11-25 and earlier). The 2026-07-28 revision (no `initialize`, version in
per-request `_meta`, `server/discover`) is not implemented. A client that speaks both falls back to
`initialize` when a modern request gets a 400 whose body is not a recognised modern error; ours is 400 with
code -32000, so the fallback works. An unsupported `MCP-Protocol-Version` stays 400 `unsupported protocol version`.

| Env var | Default | Meaning |
| --- | --- | --- |
| `PRODUCT_GRAPH_HTTP_TOKEN` | unset | bearer token, 32 to 512 printable ASCII chars (`openssl rand -base64 32`); required for a non-loopback host |
| `PRODUCT_GRAPH_HTTP_HOST` | `127.0.0.1` | bind address (`--host` wins) |
| `PRODUCT_GRAPH_HTTP_PORT` | `3920` | port (`--port` wins; 0 picks one) |
| `PRODUCT_GRAPH_HTTP_ORIGINS` | unset | comma-separated extra allowed Origins |

The token comes from the environment only, never a flag. Status codes, in the order the server checks them (first failing rule wins; the 429 `too many requests` is decided after the body is read):

| Status | When |
| --- | --- |
| 429 | `too many failed authentication attempts`: the address is in its 60 s block after 10 wrong tokens (closes the connection; `Retry-After`) |
| 431 | 64 or more raw header lines (`too many headers`); Node drops lines past its limit of 64, so exactly 64 legitimate headers also get 431 (closes the connection) |
| 403 | on a loopback bind, `Host` is not exactly `localhost`, `127.0.0.1`, `[::1]` or the bound host itself when it is an IP literal (`--host` or `PRODUCT_GRAPH_HTTP_HOST`), with a port equal to `--port` (any port when `--port 0`), or is missing or duplicated (`host not allowed`); `Origin` not allowed |
| 401 | token set and `Authorization: Bearer` missing or wrong (`WWW-Authenticate` sent) |
| 404 | path is not exactly `/mcp` |
| 405 | method is not POST (`Allow: POST`) |
| 415 | content type is not `application/json` |
| 406 | `Accept` excludes `application/json` |
| 400 | unsupported `MCP-Protocol-Version`, bad `Content-Length`, duplicate `Origin`, `Authorization`, `Content-Type`, `MCP-Protocol-Version` or `Content-Length` headers (repeated `Accept` lines are joined) |
| 413 | body over 1 MB (closes the connection) |
| 429 | `too many requests`: more than 300 requests in 60 s from the address that passed the checks above and whose body was fully received (`Retry-After`; the connection stays open) |
| 400 | bad JSON, batch array |
| 202 | notification or client response (no body) |
| 500 | handler threw |

401, 403, 413, 431 and the failed-authentication 429 close the connection (after a 2 s linger to drain input). Error bodies are `{"jsonrpc":"2.0","error":{"code":...,"message":...}}` with no `id`.

| Limit | Number | Result |
|---|---|---|
| Open sockets, total | 64 | extra connections dropped by Node, no response |
| Open sockets per address | 16 (lingering ones count) | the extra socket is destroyed on connect, no response |
| Request headers | 10 s | 408, closed |
| Whole request | 15 s | closed |
| Keep-alive / idle | 5 s / 30 s | closed |
| Body | 1 000 000 bytes | 413 `payload too large`, closed |
| Handled requests | 300 per 60 s per address (passed the checks, body fully received) | 429 `too many requests`, `Retry-After`, connection stays open |
| Wrong tokens | 10 per 60 s per address, then a 60 s block | 429 `too many failed authentication attempts`, `Retry-After`, closed; the token is not checked during the block |
| Tracked addresses | 10 000 | oldest evicted |

Only a request that carried an `Authorization` header and got 401 counts as a wrong token; 401 without the header, 403, 404, 405, 406, 415 and policy 400s count toward nothing.
IPv6 peers are keyed by their /64 and IPv4-mapped addresses by their IPv4. Limits are keyed by the TCP peer, so behind a reverse proxy all clients share one key.

Behind a port-forward or a proxy that rewrites `Host` (for example to a public name or a different port), requests get 403 `host not allowed`; make the proxy pass a loopback `Host` with the server's port.

```sh
claude mcp add --transport http product-graph http://127.0.0.1:3920/mcp --header "Authorization: Bearer $PRODUCT_GRAPH_HTTP_TOKEN"
```

Limits: no TLS (put a reverse proxy in front for anything off loopback); a static bearer token will not
satisfy hosted connectors that expect OAuth; do not expose a token-less loopback server
through a tunnel.

## audit

```sh
node src/cli.ts audit <dir> [--manifest <file>] [--baseline <file>] [--min-score <0-100>] [--format text|json]
```

An offline CI check of saved product pages: "unit tests for your product-page template". It runs the
extractors on each page and grades what an agent that does not render JavaScript sees, against your own
truth. No network. Real shop pages never go in this repo: keep them in a gitignored `corpus/` (it is in
`.gitignore`).

### Manifest

`<dir>/audit.json` (or `--manifest <file>`). Only the key `pages` is allowed, with 1 to 10,000 entries and at
least one `own` page.

```json
{
  "pages": [
    {
      "file": "shop-a-kettle.html",
      "url": "https://shop-a.example.com/p/kettle",
      "capturedAt": "2026-12-01T10:00:00.000Z",
      "role": "own",
      "expected": { "name": "Brewline Electric Kettle", "gtin": "4006381333948", "price": "59.00",
                    "priceCurrency": "USD", "availability": "InStock", "variants": 1 }
    },
    { "file": "shop-b-kettle.html", "url": "https://shop-b.example.org/kettle", "role": "competitor" }
  ]
}
```

- `file`: relative path ending `.html`, no control or bidi characters, no duplicates. `url`: absolute http(s).
- `capturedAt`: optional ISO 8601 with milliseconds. `role`: `own` or `competitor`.
- `expected` (optional): `name`, `brand`, `gtin`, `mpn`, `sku`, `price`, `priceCurrency`, `availability`
  (non-empty strings; `price` like `59.00`), and `variants` (positive integer).

`fixtures/audit-manifest.json` is a working example over the three kettle fixtures.

### Checks

Page checks run on every page. Only `own` pages are scored; competitor pages are reported but not scored.

| id | weight | rule |
|---|---|---|
| `extract.found` | 3 | pass if at least one product is found, else fail |
| `identity.key` | 3 | strongest id of the first product: gtin pass, mpn or sku warn, url fail; skip if no product |
| `identity.gtin` | 1 | pass if the GS1 check digit is right, else fail; skip if no gtin |
| `offer.price` | 3 | pass if the product has an offer with a price, else fail |
| `offer.availability` | 2 | pass if every offer states availability, warn if some, fail if none |
| `sources.agree` | 3 | each extractor that finds a product is compared with the first one on price, currency, gtin, availability: fail if price, currency or gtin differ, warn if only availability differs; skip with fewer than two sources. A price equal to any record's price of the first source is not a difference (a price with more than 2 fraction digits is first rounded half-up to 2, so 38.71 and 38.707901 agree), because variant pages list one record per variant and Open Graph shows the default one |
| `text.price` | 2 | checks the offer whose `url` is the page URL (first offer if none is); pass if its price appears in the visible text (found by number, `159.00` is not `59.00`; a number glued to a word, as in `PRTICR000 362,90`, is read from after the word's digits), else fail |
| `truth.match` | 4 | compares the page with `expected`: fail if gtin, price, currency or availability differ, warn if name, brand, mpn or sku differ; skip without expected values |
| `variants.count` | 2 | pass if the number of products equals `expected.variants`, else fail; skip without it |
| `tokens.ratio` | 1 | visible-text tokens divided by product-file tokens: pass up to 10, warn up to 40, else fail |
| `tokens.answerAt` | 1 | tokens of visible text before the price of the same offer as `text.price`: pass up to 2,000, warn up to 8,000, else fail |
| `jsonld.valid` | 1 | JSON-LD blocks (not those inside HTML comments or other script bodies) that fail `JSON.parse`: skip with none, pass when all parse, fail otherwise |
| `site.identity` | 3 | across all pages: fail if one valid gtin is claimed with two brand+mpn keys (own page involved); warn if one brand+mpn has two gtins (often variants) or an own page has no key; else pass |
| `site.pricePosition` | 0 | info only: for each own page, the lowest and highest competitor price for the same gtin and currency; skip if none |

Tokens are estimated as text length divided by 4, rounded up. `skip` and `info` results are not scored.

When `extract.found`, `offer.price` or `offer.availability` warns or fails, its message ends with `; dropped: …` naming how many JSON-LD and microdata Products (no name) and Offers (no usable price and currency) the extractors discarded; status and value do not change.

### Score

`round(100 * sum(weight * s) / sum(weight))` over the scored checks of own pages plus the site checks,
where s is 1 for pass, 0.5 for warn and 0 for fail. If nothing is scored the score is 100.

### Exit codes

- 0: clean.
- 1: any own-page `fail`, any site `fail`, a score below `--min-score`, or any baseline regression.
- 2: bad usage or input (unknown flag, bad manifest, missing page, file outside the dir, bad baseline), an
  internal error (`audit: internal error (<name>)`), or a flag the command does not take. Nothing is
  printed to stdout.

`--manifest`, `--baseline` and `--min-score` belong to `audit` only; `--format` to `audit`, `bench` and `review`;
`--list` to `collect`; `--review` and `--write` to `review`.

### CI with a baseline

```sh
# once, on a known-good commit: save a JSON report as the baseline and commit it
node src/cli.ts audit pages --format json > audit-baseline.json
# on every change: compare against it
node src/cli.ts audit pages --baseline audit-baseline.json --min-score 80
```

A regression is an own page check that got worse (pass, then warn, then fail) since the baseline, a page whose
visible tokens grew by more than 10%, or a worse site check. Competitor pages are never diffed, so a
competitor changing cannot fail your CI. Output is byte-identical between runs.

### Trust model

The manifest, the baseline and the pages are untrusted input.

- Every read is bounded: manifest 1 MiB, baseline 64 MiB, pages 10 MiB, at most 10,000 entries. FIFOs, devices and
  directories are rejected, never read.
- Pages must resolve, by real path, inside `<dir>`; `..`, absolute paths and symlinks pointing out exit 2. The
  default `<dir>/audit.json` is confined the same way. An explicit `--manifest` or `--baseline` path is the
  operator's choice and is not confined.
- Duplicate pages are detected by real path (`a.html` and `./a.html`, or `A.html` on a case-insensitive file system).
- Pages are read, audited and dropped one at a time.
- Known and accepted: a concurrent attacker swapping a parent directory while the audit runs, between the path check and the open.
- Known and accepted: a `url` containing a newline is normalised by URL parsing; the JSON report stores it raw
  and the text report never prints it.

### Known and accepted limits

- AggregateOffer pages often lack availability, so `offer.availability` fails, and `truth.match` compares the `lowPrice`.
- `variants.count` sees at most 50 products (the extractor cap).
- An offer without a currency is dropped by the extractor.
- Names are trimmed, not whitespace-collapsed.
- Manifest truth is matched to the first product on the page, not to a chosen variant.
- European formats (`59,00 €`, `1.299,00 €`, `1 299 €`) are found. Swiss `1'299.00` is not.
- Microdata: an offer with no `price` takes it from `priceSpecification`, by the same rule as JSON-LD.
- Microdata: `itemtype` may be `http://`, `https://`, `//` or bare `schema.org/Name`; other hosts do not count.
- JSON-LD: an offer with no `price` takes it from `priceSpecification`: the first of the first 10 entries that has no `priceType` and a valid price.
- JSON-LD: `@type` may be a full schema.org URL (`https://schema.org/Product`).
- JSON-LD: a product under `mainEntity` is found.
- Borrowed offers: when the first extractor that finds anything returns exactly one product with no offers, its offers are taken from the first later extractor that returns exactly one product with offers (not when both have a GTIN and they differ; at most 100 offers). Each borrowed offer carries `borrowedFrom: <extractor name>`. If that first product has no key (GTIN, brand plus MPN, or SKU) and the donor's product has one, the donor's product is returned whole instead, with its own offers and no `borrowedFrom`.
- JSON-LD: an `offers` entry that is only an `@id` reference is resolved to the node with that id, in the same block first, then the first block that defines it. Offers reached through a reference are capped at 100 per product (inline offers are not).
- JSON-LD scan: `<!-- -->` comments and whole script bodies are skipped; `--!>` does not end a comment, and `<script` or `<!--` inside an attribute, `<style>`, `<textarea>`, `<title>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noframes>`, `<noscript>`, `<plaintext>`, `<!x …>`, `<?x …>`, `</ …>`, a doctype, CDATA or double-escaped script content is read as markup.

### Kill test on real pages

The kill test asks: on real shop pages, do at least 30% have a real defect that `audit` finds? These commands
build the corpus and print the tally. Keep everything in the gitignored `corpus/` folder.

1. Write a list file, one line per page: `URL` or `URL<TAB>FILE`. `FILE` is a page you saved from a browser,
   a relative `.html` name inside the folder. Blank lines and lines starting with `#` are ignored. The list is
   at most 1 MiB and 10,000 lines.
2. `node src/cli.ts collect corpus --list list.txt [--fetch plain|firecrawl]` creates the folder if needed and
   writes `corpus/audit.json` with every page as role `own`. A URL-only line is fetched and saved as
   `p-<12 hex of sha256(url)>.html`; the entry records `fetcher`. The default is `--fetch plain`: a plain HTTP
   GET with `User-Agent: product-graph-audit/1`, a 30 s limit per page (DNS, connect and body together) and a
   10 MiB limit on the page, compressed or decoded. It follows at most 5 redirects, accepts about 64 KiB of header names and values, in the header block and in chunked trailers (past it the fetch fails, with `fetch failed: HPE_HEADER_OVERFLOW` for headers) and refuses a `Location` over 16 KiB, and it runs no JavaScript
   and keeps no cookies, so a page that builds its product data in the browser is saved without a product. It
   uses no proxy and does not read robots.txt. `--fetch firecrawl` goes through your Firecrawl server instead
   (same `FIRECRAWL_*` variables as `capture-url`); the address check below applies only to plain fetching, because with `--fetch firecrawl` the Firecrawl server fetches the page and our check does not run. `collect` waits 2 s between fetches and resumes without
   refetching saved pages. Entries already in `audit.json` are kept unchanged.
3. `collect` prints `added`, `kept` and `skipped` (line number and reason) as JSON. It exits 0 with no skips and
   1 with any. A skipped line never stops the run. Reasons include a malformed line, an invalid or duplicate URL, a page that looks like Shopify and a failed fetch; the `skipped` list in the output gives each one. `--fetch plain` never connects to a loopback, private, link-local or other non-public address, on the first request or on a redirect (`address not allowed`); it refuses a redirect from https to http (`redirect from https to http`), more than 5 redirects (`too many redirects`), a redirect with no usable `Location` (`bad redirect`), any status other than 200 (`target page returned status <n>`), a page that is not HTML (`not an HTML page`), an unsupported or broken `Content-Encoding` (`unsupported content-encoding`, `could not decode the page`), a page over 10 MiB (`page is larger than 10485760 bytes`), a failed name lookup (`dns lookup failed`), a timeout (`timed out`) and a network error (`fetch failed: <code>`). So local test pages go in with a `URL<TAB>FILE` line. The manifest stops at
   1 MiB and 10,000 entries; later lines are skipped and say why.
4. `node src/cli.ts audit corpus` as above. It also prints `fetched pages with a product: plain 31 of 47`
   (one item per fetcher in the manifest), the pages fetched without a browser that had a product on them.
5. `node src/cli.ts review corpus --write` writes `corpus/review.json` (or `--review <file>`) with one entry
   per finding, where a finding is a failed check of an own page. Edit each `verdict` by hand: `"real"`,
   `"not-real"` or `null`. `--write` keeps existing verdicts and notes. An entry that matches no current finding
   (the file, check id or message changed) is stale and is counted as such; a stale entry with a verdict is
   kept, a stale entry without one is dropped. A page that came back with status 200 but is a bot challenge
   ("checking your browser" or similar) also shows as no product; mark those findings `not-real` by hand.
6. `node src/cli.ts review corpus [--format text|json]` prints the tally and exits 0. A page is
   confirmed when it has at least one `real` finding. The verdict is `pass` when confirmed pages are at least
   30% of pages, `stop` when even confirming every unreviewed page cannot reach 30%, otherwise `open`. Fewer
   than 50 pages adds a note. The text output never prints notes.

## bench

```sh
node src/cli.ts bench [--format text|json]
```

An offline harness over a synthetic catalog (`bench/catalog.json`, 3 shops, no real data). It renders the
catalog into pages in five styles (JSON-LD, microdata, Open Graph only, bloated, broken), asks questions
about them, and for each way of giving pages to an agent (an "arm") measures tokens read and whether the
answer is in that context. No LLM and no network. It tests the harness, not the product claim.

### Arms

- A: the raw HTML.
- B: the visible text, as a non-rendering agent sees it.
- C: the JSON-LD blocks only.
- R: lexical retrieval over all pages: 800-character windows of visible text, the top 5 by question-term overlap.
- P: the product file (the extractor's records as compact JSON) per page.
- D: today's graph query: pages merged into an in-memory graph, answered from `getProduct` / `compareOffers`.

### Tasks

Four families on the shipped catalog: price 30, availability 30, gtin 12, compare 12, 84 in all.

### Output

```
arm tasks correct accuracy median_tokens total_tokens
A      84      78    0.929           236       211202
B      84      72    0.857            44       178817
C      84      37    0.440           121         6878
R      84      72    0.857           221        25388
P      84      78    0.929           113        10770
D      84      58    0.690           283        22271

accuracy by family
A  price 0.900 (30)  availability 1.000 (30)  gtin 1.000 (12)  compare 0.750 (12)
B  price 1.000 (30)  availability 1.000 (30)  gtin 0.000 (12)  compare 1.000 (12)
C  price 0.433 (30)  availability 0.533 (30)  gtin 0.667 (12)  compare 0.000 (12)
R  price 1.000 (30)  availability 1.000 (30)  gtin 0.000 (12)  compare 1.000 (12)
P  price 0.900 (30)  availability 1.000 (30)  gtin 1.000 (12)  compare 0.750 (12)
D  price 0.667 (30)  availability 0.767 (30)  gtin 1.000 (12)  compare 0.250 (12)
```

The gaps mostly come from corpus design: Open Graph pages carry no GTIN, 3 pages are deliberately broken
(stale JSON-LD price), and visible text never shows the GTIN. The table tests the harness; it is not evidence
for a product claim.

Columns: `arm` is the arm id; `tasks` the number of tasks asked; `correct` how many were graded correct;
`accuracy` is correct divided by tasks, 3 decimals; `median_tokens` and `total_tokens` are the estimated tokens
of the context given to the arm per task (median, and sum over all tasks). The header labels are right-aligned
over their columns. Under `accuracy by family`, each arm has one line of entries `<family> <accuracy> (<tasks>)`,
where the number in parentheses is the number of tasks in that family; a family with no tasks prints `-`.

`--format json` prints `{"rows": [...]}`. Two runs are byte-identical. Any error exits 2 with `bench: internal error (<name>)`.

### What it proves, and what it does not

Grading is string presence: a task is correct when every expected value appears in the context and no
known-wrong value does. Matches are whole numbers or words, case-insensitive.

- A single-shop price or availability task counts as correct for an arm whose context also shows other shops'
  values (R retrieves several pages, D returns every offer). It measures "the answer is in context and no
  known-wrong value is", not attribution to the right shop.
- Compare tasks grade that all offer prices are present, not which shop is cheapest. That is why R and B score 1.000 on compare.
- Availability tasks have no distractors; they grade presence only.
- Visible text never shows the GTIN, so B and R score 0 on gtin. That comes from the corpus design, not an arm bug.
- A context that mixes a right value with a known-wrong one is graded wrong by design. A and P lose the
  broken-page price tasks (3 each) and broken-page compare tasks (3 each) because the stale JSON-LD price is
  the distractor. D loses those too: it returns the stale JSON-LD price.
- D's misses (measured on the shipped catalog) have two sources. Open Graph pages carry no GTIN and drop out of
  the graph: 7 price tasks, 7 availability tasks and 6 compare tasks. Broken pages: 3 price tasks and 3 compare
  tasks, where D returns the stale price.
- A price glued to an ISO 4217 currency code in capitals, such as `USD59.00`, is found. Other letters glued in front (`SKU59`, `usd59`) still disqualify it. `TOP59` and `ALL59` count, because TOP and ALL are currency codes.
- Arm C skips JSON-LD inside comments or `<template>` elements, or after an unclosed `<svg>` or `<style>`, while
  the extractor still reads it, so C can differ from P and D on such pages.
- Visible text keeps `<title>` text and treats `<textarea>` as an ordinary tag, and
  `<del>69.00</del><ins>59.00</ins>` with nothing between them reads `69.0059.00`.
- Token counts are length divided by 4, rounded up: relative only.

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

## License

Apache-2.0. See [LICENSE](LICENSE). Use it, change it, and build it into your own products.
