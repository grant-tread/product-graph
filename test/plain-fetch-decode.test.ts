import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { fetchPlain } from '../src/capture/plain.ts';
import { CaptureError } from '../src/capture/firecrawl.ts';

const servers: http.Server[] = [];
const sockets = new Set<import('node:net').Socket>();
after(() => { for (const s of sockets) s.destroy(); for (const s of servers) s.close(); });

/** Serve one fixed response and fetch it with the loopback-only rule. */
async function get(contentType: string | undefined, body: Buffer | string, encoding?: string): Promise<string> {
  const server = http.createServer((_q, res) => {
    if (contentType) res.setHeader('Content-Type', contentType);
    if (encoding) res.setHeader('Content-Encoding', encoding);
    res.end(body);
  });
  server.on('connection', (s) => { sockets.add(s); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return (await fetchPlain(`http://127.0.0.1:${port}/`, {}, { allow: (a) => a === '127.0.0.1' })).body;
}
const rejectsWith = (p: Promise<unknown>, message: string) =>
  assert.rejects(p, (e) => e instanceof CaptureError && e.message === message);
const HTML = 'text/html';
const text = '<p>café €</p>';

test('gzip, x-gzip, deflate and br round-trip; identity passes', async () => {
  const raw = Buffer.from(text);
  assert.equal(await get(HTML, gzipSync(raw), 'gzip'), text);
  assert.equal(await get(HTML, gzipSync(raw), 'x-gzip'), text);
  assert.equal(await get(HTML, gzipSync(raw), ' GZIP '), text);
  assert.equal(await get(HTML, deflateSync(raw), 'deflate'), text);
  assert.equal(await get(HTML, brotliCompressSync(raw), 'br'), text);
  assert.equal(await get(HTML, raw, 'identity'), text);
});

test('unsupported encodings are refused: zstd, a list, an unknown name', async () => {
  for (const enc of ['zstd', 'gzip, br', 'compress']) {
    await rejectsWith(get(HTML, Buffer.from('x'), enc), 'unsupported content-encoding');
  }
});

test('undecodable bodies give could not decode the page', async () => {
  const gz = gzipSync(Buffer.from(text.repeat(50)));
  await rejectsWith(get(HTML, gz.subarray(0, gz.length - 10), 'gzip'), 'could not decode the page');
  await rejectsWith(get(HTML, Buffer.from('plain body'), 'gzip'), 'could not decode the page');
  await rejectsWith(get(HTML, Buffer.from('plain body'), 'br'), 'could not decode the page');
  await rejectsWith(get(HTML, Buffer.from('plain body'), 'deflate'), 'could not decode the page');
});

test('a gzip stream with trailing bytes is either decoded or refused, never crashes', async () => {
  const body = Buffer.concat([gzipSync(Buffer.from('<p>a</p>')), Buffer.from([1, 2, 3])]);
  const out = await get(HTML, body, 'gzip').catch((e: Error) => e);
  assert.ok(out === '<p>a</p>' || (out instanceof CaptureError && out.message === 'could not decode the page'));
});

test('charset: a windows-1252 header decodes byte 0x80 as the euro sign', async () => {
  assert.equal(await get('text/html; charset=windows-1252', Buffer.from([0x80])), '€');
  assert.equal(await get('text/html; charset="windows-1252"', Buffer.from([0x80])), '€');
  assert.equal(await get('text/html; charset=latin1', Buffer.from([0xe9])), 'é');
});

test('charset: a meta tag inside the first 1024 bytes works; one past it is ignored', async () => {
  const meta = '<meta charset="windows-1252">';
  assert.equal(await get(HTML, Buffer.from(`${meta}\x80`, 'latin1')), `${meta}€`);
  const http4 = '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">';
  assert.equal(await get(HTML, Buffer.from(`${http4}\x80`, 'latin1')), `${http4}\u20ac`);
  const late = `${' '.repeat(1030)}${meta}\x80`;
  assert.equal(await get(HTML, Buffer.from(late, 'latin1')), `${' '.repeat(1030)}${meta}�`);
});

test('charset: the header beats a meta tag', async () => {
  assert.equal(await get('text/html; charset=utf-8', Buffer.from('<meta charset=windows-1252>€')), '<meta charset=windows-1252>€');
});

test('charset: a lone 0xEF byte is not a BOM', async () => {
  assert.equal(await get('text/html; charset=windows-1252', Buffer.from([0xef, 0x80])), 'ï€');
});

test('charset: a BOM beats the header, and is stripped', async () => {
  const utf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('€')]);
  assert.equal(await get('text/html; charset=windows-1252', utf8), '€');
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('€x', 'utf16le')]);
  assert.equal(await get('text/html; charset=utf-8', le), '€x');
  const be = Buffer.from([0xfe, 0xff, 0x20, 0xac, 0x00, 0x78]);
  assert.equal(await get('text/html; charset=utf-8', be), '€x');
});

test('charset: a UTF-16 label in a meta tag is ignored', async () => {
  assert.equal(await get(HTML, '<meta charset=utf-16le>€'), '<meta charset=utf-16le>€');
});

test('charset: unknown labels fall back to UTF-8; invalid UTF-8 gives U+FFFD', async () => {
  assert.equal(await get('text/html; charset=nonsense-9', Buffer.from('€')), '€');
  assert.equal(await get(HTML, Buffer.from('<meta charset=nonsense-9>€')), '<meta charset=nonsense-9>€');
  assert.equal(await get(HTML, Buffer.from([0x61, 0xff, 0x62])), 'a�b');
});

test('hostile: a 1024-byte prefix of repeated <meta is decoded as UTF-8', async () => {
  const body = '<meta'.repeat(300) + '€';
  assert.equal(await get(HTML, Buffer.from(body)), body);
});

test('empty and NUL bodies are returned as they are', async () => {
  assert.equal(await get(HTML, ''), '');
  assert.equal(await get(HTML, Buffer.alloc(64)), '\0'.repeat(64));
});

test('every UTF-16 meta label is ignored, in any case', async () => {
  for (const label of ['unicode', 'UNICODE', 'ucs-2', 'csunicode', 'iso-10646-ucs-2', 'unicodefffe', 'utf-16', 'UTF-16BE']) {
    const body = `<meta charset=${label}><p>hello</p>`;
    assert.equal(await get(HTML, Buffer.from(body)), body, label);
  }
});

test('BOM bytes only count when all of them are there, in order', async () => {
  const win = 'text/html; charset=windows-1252';
  assert.equal(await get(win, Buffer.from([0x41, 0x42, 0xbf])), 'AB¿');
  assert.equal(await get(win, Buffer.from([0xef, 0x41, 0xbf])), 'ïA¿');
  assert.equal(await get(win, Buffer.from([0x41, 0xbb, 0xbf])), 'A»¿');
  assert.equal(await get(win, Buffer.from([0x41, 0xfe])), 'Aþ');
  assert.equal(await get(win, Buffer.from([0xff, 0x41])), 'ÿA');
  assert.equal(await get(win, Buffer.from([0x41, 0xff])), 'Aÿ');
  assert.equal(await get(win, Buffer.from([0xfe, 0x41])), 'þA');
});

test('the Content-Type charset parameter may lack or have spaces around its pieces', async () => {
  assert.equal(await get('text/html;charset=windows-1252', Buffer.from([0x80])), '€');
  assert.equal(await get('text/html;  charset=windows-1252', Buffer.from([0x80])), '€');
  assert.equal(await get('text/html; charset =windows-1252', Buffer.from([0x80])), '€');
});

test('meta handling: tags without a charset are skipped, spaced equals works, an unknown label wins first', async () => {
  const plain = '<meta name=viewport content=width>café';
  assert.equal(await get(HTML, Buffer.from(plain)), plain);
  const spaced = '<meta charset =windows-1252>';
  assert.equal(await get(HTML, Buffer.from(`${spaced}\x80`, 'latin1')), `${spaced}€`);
  const two = '<meta charset=bogus-9><meta charset=windows-1252>';
  assert.equal(await get(HTML, Buffer.from(`${two}\x80`, 'latin1')), `${two}�`);
});

test('prototype names are not content encodings', async () => {
  for (const enc of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    await rejectsWith(get(HTML, Buffer.from('x'), enc), 'unsupported content-encoding');
  }
});

test('the meta prescan covers bytes 0 to 1023 exactly', async () => {
  const tag = '<meta charset=windows-1252';
  const withTagEndingAt = (end: number) => Buffer.from(`${' '.repeat(end - tag.length)}${tag}>\x80`, 'latin1');
  assert.equal(await get(HTML, withTagEndingAt(1024)), `${' '.repeat(1024 - tag.length)}${tag}>\u20ac`);
  assert.equal(await get(HTML, withTagEndingAt(1025)), `${' '.repeat(1025 - tag.length)}${tag}>\ufffd`);
});

test('a partial UTF-8 BOM is decoded with the header charset', async () => {
  assert.equal(await get('text/html; charset=windows-1252', Buffer.from([0xef, 0xbb, 0x80])), '\u00ef\u00bb\u20ac');
});
