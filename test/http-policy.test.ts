import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, MAX_BODY_BYTES, checkRequest, httpConfig, isLoopbackHost, tokenMatches } from '../src/mcp/http-policy.ts';
import type { HttpConfig, RequestMeta } from '../src/mcp/http-policy.ts';

const TOKEN = 'abcdefghijklmnop1234567890ABCDEF'; // 32 characters
const VERSIONS = ['2025-06-18', '2024-11-05'];
const local: HttpConfig = { host: '127.0.0.1', port: 0, token: null, allowedOrigins: [] };
const secured: HttpConfig = { ...local, token: TOKEN };
const remote: HttpConfig = { host: '0.0.0.0', port: 0, token: TOKEN, allowedOrigins: ['https://app.example'] };

const req = (headers: RequestMeta['headers'] = {}, over: Partial<RequestMeta> = {}): RequestMeta => ({
  method: 'POST', url: '/mcp', headers: { host: '127.0.0.1:3920', 'content-type': 'application/json', ...headers }, ...over,
});
const status = (m: RequestMeta, cfg = local) => checkRequest(m, cfg, VERSIONS)?.status ?? null;
const auth = { authorization: `Bearer ${TOKEN}` };

test('isLoopbackHost', () => {
  for (const h of ['localhost', '::1', '127.0.0.1', '127.9.9.9']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '::', '::ffff:127.0.0.1', '10.0.0.1', 'example.com', '']) assert.equal(isLoopbackHost(h), false, h);
});

test('httpConfig defaults and flags beat env', () => {
  assert.deepEqual(httpConfig({}, {}), { host: '127.0.0.1', port: 3920, token: null, allowedOrigins: [] });
  const c = httpConfig({ host: 'localhost', port: '0' }, { PRODUCT_GRAPH_HTTP_HOST: '::1', PRODUCT_GRAPH_HTTP_PORT: '9' });
  assert.equal(c.host, 'localhost');
  assert.equal(c.port, 0);
  assert.equal(httpConfig({}, { PRODUCT_GRAPH_HTTP_PORT: '65535' }).port, 65535);
});

test('httpConfig rejects bad values without leaking the token', () => {
  const bad = (flags: object, env: Record<string, string>, name: string) =>
    assert.throws(() => httpConfig(flags, env), (e: Error) => e instanceof ConfigError && e.message.includes(name));
  bad({}, { PRODUCT_GRAPH_HTTP_HOST: 'example.com' }, 'PRODUCT_GRAPH_HTTP_HOST');
  bad({ port: '70000' }, {}, 'PRODUCT_GRAPH_HTTP_PORT');
  bad({ port: '-1' }, {}, 'PRODUCT_GRAPH_HTTP_PORT');
  bad({ port: '123456' }, {}, 'PRODUCT_GRAPH_HTTP_PORT');
  bad({}, { PRODUCT_GRAPH_HTTP_TOKEN: 'short' }, 'PRODUCT_GRAPH_HTTP_TOKEN');
  bad({}, { PRODUCT_GRAPH_HTTP_TOKEN: 'x'.repeat(31) }, 'openssl rand -base64 32');
  bad({}, { PRODUCT_GRAPH_HTTP_TOKEN: 'has space in it 1234567' }, 'PRODUCT_GRAPH_HTTP_TOKEN');
  bad({}, { PRODUCT_GRAPH_HTTP_TOKEN: 'x'.repeat(513) }, 'PRODUCT_GRAPH_HTTP_TOKEN');
  bad({}, { PRODUCT_GRAPH_HTTP_ORIGINS: 'http://a.example/path' }, 'PRODUCT_GRAPH_HTTP_ORIGINS');
  bad({}, { PRODUCT_GRAPH_HTTP_ORIGINS: 'nonsense' }, 'PRODUCT_GRAPH_HTTP_ORIGINS');
  bad({}, { PRODUCT_GRAPH_HTTP_ORIGINS: Array.from({ length: 21 }, (_, i) => `http://h${i}.example`).join(',') }, 'PRODUCT_GRAPH_HTTP_ORIGINS');
  bad({ host: '0.0.0.0' }, {}, 'refusing to bind 0.0.0.0 without PRODUCT_GRAPH_HTTP_TOKEN');
  bad({ host: '0.0.0.0' }, { PRODUCT_GRAPH_HTTP_TOKEN: '' }, 'PRODUCT_GRAPH_HTTP_TOKEN');
  assert.throws(() => httpConfig({}, { PRODUCT_GRAPH_HTTP_TOKEN: 'sekret-with space' }), (e: Error) => !e.message.includes('sekret'));
});

test('httpConfig token, origins, non-loopback with token', () => {
  const c = httpConfig({ host: '0.0.0.0' }, { PRODUCT_GRAPH_HTTP_TOKEN: TOKEN, PRODUCT_GRAPH_HTTP_ORIGINS: ' HTTPS://App.Example , ,http://b.example:8080' });
  assert.equal(c.token, TOKEN);
  assert.deepEqual(c.allowedOrigins, ['https://app.example', 'http://b.example:8080']);
  assert.equal(httpConfig({}, { PRODUCT_GRAPH_HTTP_TOKEN: '' }).token, null);
  assert.equal(httpConfig({}, { PRODUCT_GRAPH_HTTP_TOKEN: 'x'.repeat(32) }).token, 'x'.repeat(32));
});

test('tokenMatches', () => {
  assert.equal(tokenMatches(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(tokenMatches(`bEaReR ${TOKEN}`, TOKEN), true);
  assert.equal(tokenMatches(`Bearer ${TOKEN.replace('a', 'b')}`, TOKEN), false);
  assert.equal(tokenMatches('Bearer short', TOKEN), false);
  assert.equal(tokenMatches(undefined, TOKEN), false);
  assert.equal(tokenMatches(`Bearer ${TOKEN} `, TOKEN), false);
  assert.equal(tokenMatches(TOKEN, TOKEN), false);
});

test('checkRequest passes a good request', () => {
  assert.equal(checkRequest(req(), local, VERSIONS), null);
  assert.equal(checkRequest(req(auth), secured, VERSIONS), null);
});

test('rule 0: Host on a loopback bind', () => {
  const fixed: HttpConfig = { ...local, port: 3920 };
  for (const host of ['127.0.0.1:3920', 'localhost:3920', 'LOCALHOST:3920', '[::1]:3920', '[::1]']) {
    assert.equal(status(req({ host }), local), null, host); // port 0: any port
  }
  for (const host of ['127.0.0.1:3920', 'localhost:3920', 'LocalHost:3920', '[::1]:3920']) assert.equal(status(req({ host }), fixed), null, host);
  for (const host of ['127.0.0.1:3921', 'localhost', '[::1]', '::1:3920', 'attacker.example:3920', 'localhost.attacker.example:3920',
    '127.0.0.2:3920', 'localhost:3920/x', 'user@localhost:3920', '']) {
    assert.equal(status(req({ host }), fixed), 403, host);
  }
  assert.equal(status(req({ host: 'attacker.example:3920' })), 403);
  assert.equal(status({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' } }, fixed), 403);
  assert.equal(status(req({ host: ['127.0.0.1:3920', '127.0.0.1:3920'] }), fixed), 403);
  const rej = checkRequest(req({ host: 'attacker.example:3920', origin: 'http://evil.example' }), fixed, VERSIONS);
  assert.deepEqual(rej, { status: 403, message: 'host not allowed' }); // before the Origin rule
  assert.equal(status(req({ ...auth, host: 'attacker.example:3920' }), remote), null); // off-loopback: unchanged
});

test('rule 1: origin', () => {
  assert.equal(status(req({ origin: 'http://localhost:5555' })), null);
  assert.equal(status(req({ origin: 'http://127.0.0.1:1' })), null);
  assert.equal(status(req({ origin: 'http://[::1]:2' })), null);
  assert.equal(status(req({ origin: 'http://evil.example' })), 403);
  assert.equal(status(req({ origin: 'null' })), 403);
  assert.equal(status(req({ origin: 'garbage' })), 403);
  assert.equal(status(req({ origin: 'https://localhost' })), 403);
  assert.equal(status(req({ origin: 'http://localhost.evil.example' })), 403);
  assert.equal(status(req({ ...auth, origin: 'https://APP.example' }), remote), null);
  assert.equal(status(req({ ...auth, origin: 'http://localhost:1' }), remote), 403);
  assert.equal(status(req({ origin: ['http://localhost', 'http://localhost'] })), 400);
});

test('rule 2: token', () => {
  const rej = checkRequest(req(), secured, VERSIONS);
  assert.equal(rej?.status, 401);
  assert.equal(rej?.headers?.['WWW-Authenticate'], 'Bearer realm="product-graph"');
  assert.equal(status(req({ authorization: `Bearer ${TOKEN}x` }), secured), 401);
  assert.equal(status(req({ authorization: 'Bearer abc' }), secured), 401);
  assert.equal(status(req({ authorization: `Bearer ${TOKEN} ` }), secured), 401);
  assert.equal(status(req({ authorization: [`Bearer ${TOKEN}`, 'x'] }), secured), 400);
});

test('rule 3-4: path and method', () => {
  assert.equal(status(req({}, { url: '/mcp?x=1' })), null);
  assert.equal(status(req({}, { url: '/mcp/' })), 404);
  assert.equal(status(req({}, { url: '/other' })), 404);
  assert.equal(status(req({}, { url: undefined })), 404);
  const rej = checkRequest(req({}, { method: 'GET' }), local, VERSIONS);
  assert.equal(rej?.status, 405);
  assert.equal(rej?.headers?.Allow, 'POST');
  assert.equal(status(req({}, { method: undefined })), 405);
  assert.equal(status(req({}, { method: 'GET', url: '/nope' })), 404);
});

test('rule 5: content-type', () => {
  assert.equal(status(req({ 'content-type': 'Application/JSON; charset=utf-8' })), null);
  assert.equal(status(req({ 'content-type': 'text/plain' })), 415);
  assert.equal(status({ method: 'POST', url: '/mcp', headers: { host: 'localhost' } }), 415);
});

test('rule 6: accept', () => {
  assert.equal(status(req({ accept: 'text/event-stream' })), 406);
  assert.equal(status(req({ accept: 'text/event-stream, application/json;q=0.5' })), null);
  assert.equal(status(req({ accept: 'application/*' })), null);
  assert.equal(status(req({ accept: '*/*' })), null);
  assert.equal(status(req({ accept: 'text/html' })), 406);
});

test('rules 7-9: version and length', () => {
  assert.equal(status(req({ 'mcp-protocol-version': '2025-06-18' })), null);
  assert.equal(status(req({ 'mcp-protocol-version': '1999-01-01' })), 400);
  assert.equal(status(req({ 'content-length': '12x' })), 400);
  assert.equal(status(req({ 'content-length': '-1' })), 400);
  assert.equal(status(req({ 'content-length': String(MAX_BODY_BYTES) })), null);
  assert.equal(status(req({ 'content-length': String(MAX_BODY_BYTES + 1) })), 413);
});

test('order: first failing rule wins', () => {
  const all = { origin: 'http://evil.example', authorization: 'Bearer nope', 'content-type': 'text/plain', accept: 'text/html', 'mcp-protocol-version': 'x', 'content-length': 'z' };
  assert.equal(status(req(all, { method: 'GET', url: '/x' }), secured), 403);
  const { origin: _o, ...noOrigin } = all;
  assert.equal(status(req(noOrigin, { method: 'GET', url: '/x' }), secured), 401);
  const { authorization: _a, ...rest } = noOrigin;
  assert.equal(status(req(rest, { method: 'GET', url: '/x' })), 404);
  assert.equal(status(req(rest, { method: 'GET' })), 405);
  assert.equal(status(req(rest)), 415);
  assert.equal(status(req({ ...rest, 'content-type': 'application/json' })), 406);
  assert.equal(status(req({ ...rest, 'content-type': 'application/json', accept: '*/*' })), 400);
  assert.equal(status(req({ 'mcp-protocol-version': 'x', 'content-length': '99999999' })), 400);
});

test('rejection messages never echo header values', () => {
  const rej = checkRequest(req({ origin: 'http://evil.example' }), local, VERSIONS);
  assert.ok(!rej!.message.includes('evil'));
});
