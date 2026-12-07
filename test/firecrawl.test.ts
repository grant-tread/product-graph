import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { captureLive, CaptureError, firecrawlConfigFromEnv } from '../src/capture/firecrawl.ts';
import type { FirecrawlConfig } from '../src/capture/firecrawl.ts';
import { captureToGraphs } from '../src/pipeline.ts';
import { run } from '../src/cli.ts';

const URL_ = 'https://shop.example.com/p/aurora-table-lamp';
const KEY = 'sekret-key-123';
const CFG: FirecrawlConfig = { baseUrl: 'http://127.0.0.1:3002', timeoutMs: 1000 };
const NOW = () => new Date('2026-11-01T10:00:00.000Z');
const LAMP = readFileSync(new URL('../fixtures/lamp-2026-11-01.html', import.meta.url), 'utf8');

interface Call { url: string; init: RequestInit }
function fake(res: Response | Error, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (res instanceof Error) throw res;
    return res;
  }) as unknown as typeof fetch;
}
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });

async function msgOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof CaptureError, String(e));
    return e.message;
  }
  assert.fail('expected CaptureError');
}

test('success: rawHtml becomes a capture that yields the lamp product', async () => {
  const input = await captureLive(URL_, CFG, fake(ok({ rawHtml: LAMP, metadata: { statusCode: 200 } })), NOW);
  assert.deepEqual(input, { url: URL_, capturedAt: '2026-11-01T10:00:00.000Z', contentType: 'text/html', body: LAMP });
  const graphs = captureToGraphs(input);
  assert.equal(graphs.length, 1);
  assert.ok(graphs[0]!.nodes.some((n) => n.type === 'Product'));
  assert.match(JSON.stringify(graphs[0]), /Aurora Table Lamp/);
});

test('request: exact body, endpoint, header with and without key', async () => {
  const calls: Call[] = [];
  await captureLive(URL_, { ...CFG, apiKey: KEY }, fake(ok({ rawHtml: LAMP }), calls), NOW);
  assert.equal(calls[0]!.url, 'http://127.0.0.1:3002/v2/scrape');
  assert.equal(calls[0]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0]!.init.body as string), {
    url: URL_, formats: ['rawHtml'], onlyMainContent: false, timeout: 1000,
  });
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.equal(h.Authorization, `Bearer ${KEY}`);
  assert.equal(h['Content-Type'], 'application/json');

  const calls2: Call[] = [];
  await captureLive(URL_, CFG, fake(ok({ rawHtml: LAMP }), calls2), NOW);
  assert.equal('Authorization' in (calls2[0]!.init.headers as object), false);
});

test('failure responses become CaptureError', async () => {
  const cfg = { ...CFG, apiKey: KEY };
  const cases: [string, Response | Error, RegExp][] = [
    ['status 500', new Response('{}', { status: 500 }), /HTTP 500/],
    ['non-JSON', new Response('<html>', { status: 200 }), /non-JSON/],
    ['success false', new Response(JSON.stringify({ success: false, error: 'boom '.repeat(100) }), { status: 200 }), /failure: boom/],
    ['rawHtml missing', ok({ markdown: 'x' }), /rawHtml/],
    ['page 404', ok({ rawHtml: LAMP, metadata: { statusCode: 404 } }), /404/],
    ['oversized header', new Response('{}', { status: 200, headers: { 'content-length': '99999999' } }), /too large/],
    ['oversized text', new Response('x'.repeat(10 * 1024 * 1024 + 1), { status: 200 }), /too large/],
    ['network error', new TypeError(`fetch failed ${KEY}`), /unreachable at http:\/\/127\.0\.0\.1:3002/],
    ['timeout', new DOMException('aborted', 'AbortError'), /unreachable.*timed out/],
  ];
  for (const [label, res, re] of cases) {
    const m = await msgOf(captureLive(URL_, cfg, fake(res), NOW));
    assert.match(m, re, label);
    assert.ok(!m.includes(KEY), `${label}: key leaked`);
  }
});

test('error text from firecrawl is clipped to 200 chars', async () => {
  const res = new Response(JSON.stringify({ success: false, error: 'e'.repeat(1000) }), { status: 200 });
  const m = await msgOf(captureLive(URL_, CFG, fake(res), NOW));
  assert.ok(m.length < 260);
});

test('non-http url is rejected with zero fetch calls', async () => {
  const calls: Call[] = [];
  for (const bad of ['ftp://x.example/a', 'not a url', 'file:///etc/passwd']) {
    await msgOf(captureLive(bad, CFG, fake(ok({ rawHtml: LAMP }), calls), NOW));
  }
  assert.equal(calls.length, 0);
});

test('env parsing: defaults, overrides, rejects non-http url', () => {
  assert.deepEqual(firecrawlConfigFromEnv({}), { baseUrl: 'http://127.0.0.1:3002', timeoutMs: 60000 });
  assert.deepEqual(
    firecrawlConfigFromEnv({ FIRECRAWL_API_URL: 'https://fc.local:3002/', FIRECRAWL_API_KEY: 'k', FIRECRAWL_TIMEOUT_MS: '5000' }),
    { baseUrl: 'https://fc.local:3002', apiKey: 'k', timeoutMs: 5000 },
  );
  assert.throws(() => firecrawlConfigFromEnv({ FIRECRAWL_API_URL: 'ftp://x' }), CaptureError);
  assert.throws(() => firecrawlConfigFromEnv({ FIRECRAWL_API_URL: 'nonsense' }), CaptureError);
  assert.throws(() => firecrawlConfigFromEnv({ FIRECRAWL_TIMEOUT_MS: 'abc' }), CaptureError);
});

test('cli capture-url without a url is a usage error', () => {
  assert.throws(() => run(['capture-url']), /expected one url/);
});

test('api key is redacted from error body, statusText and network errors', async () => {
  const cfg = { ...CFG, apiKey: KEY };
  const cases = [
    new Response(JSON.stringify({ success: false, error: `bad token Bearer ${KEY}` }), { status: 401 }),
    new Response('{}', { status: 502, statusText: `gw ${KEY}` }),
    new TypeError(`connect failed with ${KEY}`),
  ];
  for (const res of cases) {
    const m = await msgOf(captureLive(URL_, cfg, fake(res), NOW));
    assert.ok(!m.includes(KEY), m);
    assert.ok(m.includes('***') || m.includes('HTTP 502'), m);
  }
});

test('timeout env range is 1000..600000', () => {
  for (const bad of ['0', '-1', 'NaN', '1e20', '600001', '999', '1.5', '2147483000']) {
    assert.throws(() => firecrawlConfigFromEnv({ FIRECRAWL_TIMEOUT_MS: bad }), CaptureError, bad);
  }
  assert.equal(firecrawlConfigFromEnv({ FIRECRAWL_TIMEOUT_MS: '1000' }).timeoutMs, 1000);
  assert.equal(firecrawlConfigFromEnv({ FIRECRAWL_TIMEOUT_MS: '600000' }).timeoutMs, 600000);
  assert.equal(firecrawlConfigFromEnv({}).timeoutMs, 60000);
});

test('multi-line firecrawl error becomes one line', async () => {
  const res = new Response(JSON.stringify({ success: false, error: 'a\nb\r\nc\t\td' }), { status: 200 });
  const m = await msgOf(captureLive(URL_, CFG, fake(res), NOW));
  assert.ok(!/[\r\n]/.test(m));
  assert.match(m, /a b c d$/);
});

test('streamed body without content-length is cut off near 10 MB', async () => {
  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024);
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled++;
      if (pulled > 100) c.close();
      else c.enqueue(chunk);
    },
  });
  const m = await msgOf(captureLive(URL_, CFG, fake(new Response(stream, { status: 200 })), NOW));
  assert.match(m, /too large/);
  assert.ok(pulled <= 14, `pulled ${pulled} chunks`);
});

test('an AbortSignal is passed to fetch', async () => {
  const calls: Call[] = [];
  await captureLive(URL_, CFG, fake(ok({ rawHtml: LAMP }), calls), NOW);
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
});

test('api url: query/fragment rejected, trailing slash fine', async () => {
  for (const bad of ['http://h:3002/?x=1', 'http://h:3002/#f', 'http://h:3002?x=1']) {
    assert.throws(() => firecrawlConfigFromEnv({ FIRECRAWL_API_URL: bad }), CaptureError, bad);
  }
  const cfg = firecrawlConfigFromEnv({ FIRECRAWL_API_URL: 'http://h:3002/' });
  const calls: Call[] = [];
  await captureLive(URL_, cfg, fake(ok({ rawHtml: LAMP }), calls), NOW);
  assert.equal(calls[0]!.url, 'http://h:3002/v2/scrape');
});
