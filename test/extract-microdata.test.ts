import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CaptureInput } from '../src/types.ts';
import { extractProducts } from '../src/extract/index.ts';
import { microdataExtractor } from '../src/extract/microdata.ts';
import { cpuMs } from './cpu-time.ts';

const base: CaptureInput = { url: 'https://shop.example.com/p/x', capturedAt: '2026-11-20T09:00:00.000Z', contentType: 'text/html', body: '' };
const run = (body: string, over: Partial<CaptureInput> = {}) => microdataExtractor.extract({ ...base, ...over, body });
const fixture = (f: string): string => readFileSync(new URL(`../fixtures/${f}`, import.meta.url), 'utf8');
const PRODUCT = '<div itemscope itemtype="https://schema.org/Product">';

test('realistic page: nested Offer and Brand, decoys ignored', () => {
  const r = run(fixture('microdata-lamp.html'));
  assert.equal(r.length, 1);
  const p = r[0]!;
  assert.equal(p.name, 'Nimbus & Co Desk Lamp');
  assert.equal(p.description, 'A dimmable lamp with a clamp.');
  assert.equal(p.sku, 'NIM-01');
  assert.equal(p.mpn, 'NM-100');
  assert.equal(p.gtin, '04006381333931');
  assert.equal(p.brand, 'Lumina');
  assert.deepEqual(p.category, ['Lighting', 'Desk Lamps']);
  assert.deepEqual(p.images, ['https://shop.example.com/img/nimbus-1.jpg', 'https://cdn.example.com/nimbus-2.jpg']);
  assert.deepEqual(p.offers.map((o) => ({ ...o })), [
    { price: '39.90', priceCurrency: 'USD', availability: 'InStock', seller: 'Example Store', url: 'https://shop.example.com/buy/nimbus' },
  ]);
  assert.equal(p.source.extractor, 'microdata');
});

test('two products on one page', () => {
  const r = run(fixture('microdata-two.html'));
  assert.deepEqual(r.map((p) => p.name), ['One', 'Two']);
  assert.equal(r[0]!.offers[0]!.priceCurrency, 'EUR');
});

test('AggregateOffer uses lowPrice', () => {
  const r = run(fixture('microdata-aggregate.html'));
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['12.50']);
});

test('AggregateOffer with nested Offers uses those', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><div itemprop="offers" itemscope itemtype="https://schema.org/AggregateOffer"><meta itemprop="lowPrice" content="1"><meta itemprop="priceCurrency" content="USD">
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="5"><meta itemprop="priceCurrency" content="USD"></div></div></div>`);
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['5']);
});

test('itemprop with several names', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><img itemprop="image thumbnailUrl" src="a.jpg"></div>`);
  assert.deepEqual(r[0]!.images, ['https://shop.example.com/p/a.jpg']);
});

test('unquoted, single-quoted, mixed-case attributes', () => {
  const r = run(`<DIV ITEMSCOPE ITEMTYPE='https://schema.org/Product'><META ITEMPROP=name CONTENT=Bare></DIV>`);
  assert.equal(r[0]!.name, 'Bare');
});

test('non-Product item ignored; nameless Product dropped', () => {
  assert.deepEqual(run('<div itemscope itemtype="https://schema.org/Person"><b itemprop="name">Pat</b></div>'), []);
  assert.deepEqual(run(`${PRODUCT}<b itemprop="sku">x</b></div>`), []);
});

test('unclosed and mis-nested tags', () => {
  const r = run(`${PRODUCT}<span itemprop="name">Open<div><p>`);
  assert.equal(r[0]!.name, 'Open');
});

test('non-html content type', () => {
  assert.deepEqual(run(`${PRODUCT}<b itemprop="name">A</b></div>`, { contentType: 'application/json' }), []);
});

test('JSON-LD still wins on lamp fixtures', () => {
  for (const f of ['lamp-2026-11-01.html', 'lamp-2026-11-15.html']) {
    const r = extractProducts({ ...base, body: fixture(f) });
    assert.equal(r[0]!.source.extractor, 'jsonld');
  }
});

const P = `${PRODUCT}<span itemprop="name">A</span></div>`;

test('flat sibling lists are not nesting', () => {
  for (const pre of [
    '<select>' + '<option>x'.repeat(80) + '</select>',
    '<ul>' + '<li>x'.repeat(70) + '</ul>',
    '<div>' + '<p>x'.repeat(70) + '</div>',
  ]) assert.equal(run(pre + P).length, 1);
});

test('Offer after an 80-option select inside a Product', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><select>${'<option>x'.repeat(80)}</select>
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="3"><meta itemprop="priceCurrency" content="USD"></div></div>`);
  assert.deepEqual(r[0]!.offers.map((o) => o.price), ['3']);
});

test('end tag recovers after depth overflow', () => {
  assert.equal(run('<div>'.repeat(100) + '</div>'.repeat(100) + P).length, 1);
});

test('empty comments <!--> and <!--->', () => {
  assert.equal(run('<!-->' + P + '<!-- c -->').length, 1);
  assert.equal(run('<!--->' + P + '<!-- c -->').length, 1);
});

test('entities decoded exactly once in URLs', () => {
  const r = run(`${PRODUCT}<b itemprop="name">A</b><img itemprop="image" src="/i?a=1&amp;amp;b=2">
    <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="3"><meta itemprop="priceCurrency" content="USD">
    <a itemprop="url" href="/b?q=a&amp;amp;x=1">b</a></div></div>`);
  assert.equal(r[0]!.offers[0]!.url, 'https://shop.example.com/b?q=a&amp;x=1');
  assert.equal(r[0]!.images[0], 'https://shop.example.com/i?a=1&amp;b=2');
});

test('attribute values are capped at 10000 chars', () => {
  const r = run(`${PRODUCT}<meta itemprop="name" content="${'n'.repeat(1_000_000)}"></div>`);
  assert.equal(r[0]!.name.length, 10000);
});

test('nested Brand name before Product name does not leak', () => {
  const r = run(`${PRODUCT}<div itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">Lumina</span></div><span itemprop="name">Lamp</span></div>`);
  assert.equal(r[0]!.name, 'Lamp');
  assert.equal(r[0]!.brand, 'Lumina');
});

test('extractProducts falls through to microdata without JSON-LD', () => {
  const r = extractProducts({ ...base, body: fixture('microdata-lamp.html') });
  assert.equal(r[0]!.source.extractor, 'microdata');
});

const named = `${PRODUCT}<b itemprop="name">A</b>`;
const hostile: Array<[string, () => string, (r: readonly unknown[]) => void]> = [
  ['100k unclosed products', () => PRODUCT.repeat(100_000), () => {}],
  ['200k nested divs', () => named + '<div>'.repeat(200_000), (r) => assert.equal(r.length, 1)],
  ['5M lt', () => '<'.repeat(5_000_000), (r) => assert.equal(r.length, 0)],
  ['3MB unterminated attr', () => `${named}<a href="` + 'x'.repeat(3_000_000), (r) => assert.equal(r.length, 1)],
  ['unterminated comment', () => `${named}<!-- ` + 'x'.repeat(1_000_000), (r) => assert.equal(r.length, 1)],
  ['100k images', () => named + '<img itemprop="image" src="/i/1.jpg">'.repeat(100_000), (r) => {
    assert.ok((r[0] as { images: unknown[] }).images.length <= 50);
  }],
  ['100k distinct images', () => named + Array.from({ length: 100_000 }, (_, i) => `<img itemprop="image" src="/i/${i}.jpg">`).join(''), (r) => {
    assert.equal((r[0] as { images: unknown[] }).images.length, 50);
  }],
  ['many closed products', () => `${named}</div>`.repeat(100_000), (r) => assert.equal(r.length, 50)],
];
for (const [name, make, check] of hostile) {
  test(`hostile: ${name}`, () => {
    const body = make();
    let r: ReturnType<typeof run> = [];
    const ms = cpuMs(() => { r = run(body); });
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms of CPU`);
    check(r);
  });
}

// ---- attributes and mapping (T47b) ----
const OFFER = 'itemprop="offers" itemscope itemtype="https://schema.org/Offer"';
const AGG = 'itemprop="offers" itemscope itemtype="https://schema.org/AggregateOffer"';
const cur = '<meta itemprop="priceCurrency" content="USD">';
const nameOf1 = (inner: string): string | undefined => run(`${PRODUCT}${inner}</div>`)[0]?.name;
const skuOf = (inner: string): string | null | undefined => run(`${PRODUCT}<b itemprop="name">A</b>${inner}</div>`)[0]?.sku;

test('src and href tags other than img and a feed image', () => {
  const cases: Array<[string, string]> = [
    ['source', '<source itemprop="image" src="/x.jpg">'],
    ['audio', '<audio itemprop="image" src="/x.jpg"></audio>'],
    ['video', '<video itemprop="image" src="/x.jpg"></video>'],
    ['embed', '<embed itemprop="image" src="/x.jpg">'],
    ['iframe', '<iframe itemprop="image" src="/x.jpg"></iframe>'],
    ['area', '<area itemprop="image" href="/x.jpg">'],
  ];
  for (const [tag, html] of cases) {
    const r = run(`${PRODUCT}<b itemprop="name">A</b>${html}</div>`);
    assert.deepEqual(r[0]!.images, ['https://shop.example.com/x.jpg'], tag);
  }
});

test('attributes separated by tab, LF, CR and FF', () => {
  for (const ws of ['\t', '\n', '\r', '\f']) {
    const r = run(`<div${ws}itemscope${ws}itemtype="https://schema.org/Product"><meta${ws}itemprop="name"${ws}content="A"></div>`);
    assert.equal(r[0]?.name, 'A', JSON.stringify(ws));
  }
});

test('what starts a tag: only an ASCII letter', () => {
  for (const t of ['a <3 b', 'a <_ b', 'a <{ b', 'a <é b', 'a <@ b', 'a <[ b', 'a <` b', 'a </3 b', 'a </_ b', 'a </{ b', 'a </@ b', 'a </[ b', 'a </` b']) {
    assert.equal(nameOf1(`<span itemprop="name">${t}</span>`), t, t);
  }
  for (const t of ['A', 'Z', 'a', 'z']) {
    assert.equal(nameOf1(`<${t} itemprop="name">X</${t}>tail`), 'X', t);
  }
  assert.equal(skuOf('<span itemprop="sku">12</span>'), '12');
});

test('itemtype lists: any listed type counts; the host must be a whole URL', () => {
  const mk = (types: string) => run(`<div itemscope itemtype="${types}"><b itemprop="name">A</b></div>`).length;
  assert.equal(mk('https://schema.org/Thing https://schema.org/Product'), 1);
  assert.equal(mk('xhttps://schema.org/Product'), 0);
  assert.equal(mk('ftp://schema.org/Product'), 0);
  assert.equal(mk('http://schema.org/Product'), 1);
});

test('itemprop and itemtype keep at most 10 words', () => {
  assert.deepEqual(run(`${PRODUCT}<b itemprop="a b c d e f g h i j name">A</b></div>`), []);
  assert.equal(nameOf1('<b itemprop=" a b c d e f g h i name">A</b>'), 'A');
  const t = (n: number) => Array.from({ length: n }, (_, i) => `x${i}`).join(' ');
  assert.equal(run(`<div itemscope itemtype="${t(10)} https://schema.org/Product"><b itemprop="name">A</b></div>`).length, 0);
  assert.equal(run(`<div itemscope itemtype=" ${t(9)} https://schema.org/Product"><b itemprop="name">A</b></div>`).length, 1);
});

test('a nested Product without itemprop is a second product', () => {
  const r = run(`${PRODUCT}<b itemprop="name">Outer</b><div itemscope itemtype="https://schema.org/Product"><b itemprop="name">Inner</b></div></div>`);
  assert.deepEqual(r.map((p) => p.name), ['Outer', 'Inner']);
});

test('attribute syntax: spaces around =, trailing slash, name terminators', () => {
  for (const m of ['<meta itemprop ="name" content="A">', '<meta itemprop= "name" content="A">', '<meta itemprop = "name" content = "A">',
    '<meta itemprop="name" content="A" />', '<meta itemprop="name" content="A" x/>', '<meta itemprop="name"content="A">']) {
    assert.equal(nameOf1(m), 'A', m);
  }
  assert.equal(nameOf1('<span itemprop="name" hidden>X</span>'), 'X');
  assert.equal(run('<div itemscope/ itemtype="https://schema.org/Product"><b itemprop="name">A</b></div>').length, 1);
  assert.equal(run('<div itemtype="https://schema.org/Product" itemscope><b itemprop="name">A</b></div>').length, 1);
  assert.equal(run('<div itemscope=x itemtype="https://schema.org/Product"><b itemprop="name">A</b></div>').length, 1);
  assert.deepEqual(run(`${PRODUCT}<meta itemprop="name" content></div>`), []);
  assert.equal(nameOf1('<meta itemprop="name" content="A" content="B">'), 'A');
  assert.equal(nameOf1('<meta itemprop="name" content="A" itemprop="sku">'), 'A');
  assert.equal(nameOf1('<span itemprop="name"><b title="x>">Y</b></span>'), 'Y');
  assert.equal(nameOf1('<span itemprop="name">/x</span>'), '/x');
});

test('unterminated quoted attribute or tag at end keeps earlier records', () => {
  for (const tail of ['<a href="x', "<a href='x", '<a href="x" ', '<a href=', '<a href= ', '<a', '<a x', '<a x=']) {
    const r = run(`${P}${tail}`);
    assert.equal(r.length, 1, tail);
    assert.equal(r[0]!.name, 'A', tail);
  }
});

test('time, data and meter take their attribute; other tags use text', () => {
  assert.equal(skuOf('<time itemprop="sku" datetime="D">t</time>'), 'D');
  assert.equal(skuOf('<time itemprop="sku">t</time>'), 't');
  assert.equal(skuOf('<time itemprop="sku" value="V">t</time>'), 't');
  assert.equal(skuOf('<data itemprop="sku" value="5">five</data>'), '5');
  assert.equal(skuOf('<meter itemprop="sku" value="5">five</meter>'), '5');
  assert.equal(skuOf('<data itemprop="sku">five</data>'), 'five');
  assert.equal(skuOf('<meter itemprop="sku">five</meter>'), 'five');
  assert.equal(skuOf('<data itemprop="sku" datetime="D">five</data>'), 'five');
  assert.equal(skuOf('<meter itemprop="sku" datetime="D">five</meter>'), 'five');
  assert.equal(skuOf('<span itemprop="sku" datetime="D" value="V" src="S" href="H">txt</span>'), 'txt');
  assert.equal(skuOf('<time itemprop="sku" content="C" datetime="D">t</time>'), 'C');
});

test('MAX_PROPS 2000 is exact', () => {
  const fill = (n: number) => '<meta itemprop="x" content="1">'.repeat(n);
  assert.equal(run(`${PRODUCT}${fill(1999)}<meta itemprop="name" content="A"></div>`)[0]?.name, 'A');
  assert.deepEqual(run(`${PRODUCT}${fill(2000)}<meta itemprop="name" content="A"></div>`), []);
});

test('mapping: first text name wins over a nested item; brand as text', () => {
  const r = run(`${PRODUCT}<div itemprop="name" itemscope itemtype="https://schema.org/Thing"><meta itemprop="name" content="Inner"></div><span itemprop="name">Text</span><span itemprop="brand">Acme</span></div>`);
  assert.equal(r[0]!.name, 'Text');
  assert.equal(r[0]!.brand, 'Acme');
});

test('image limits and shapes', () => {
  const imgs = (n: number) => Array.from({ length: n }, (_, i) => `<img itemprop="image" src="/i/${i}.jpg">`).join('');
  assert.equal(run(`${named}${imgs(51)}</div>`)[0]!.images.length, 50);
  assert.equal(run(`${named}${imgs(50)}</div>`)[0]!.images.length, 50);
  const obj = (inner: string) => `<div itemprop="image" itemscope itemtype="https://schema.org/ImageObject">${inner}</div>`;
  const m = (k: string, v: string) => `<meta itemprop="${k}" content="${v}">`;
  assert.deepEqual(run(`${named}${obj(m('url', '/u.jpg'))}</div>`)[0]!.images, ['https://shop.example.com/u.jpg']);
  assert.deepEqual(run(`${named}${obj(m('contentUrl', '/c.jpg'))}</div>`)[0]!.images, ['https://shop.example.com/c.jpg']);
  assert.deepEqual(run(`${named}${obj(m('url', '/u.jpg') + m('contentUrl', '/c.jpg'))}</div>`)[0]!.images, ['https://shop.example.com/u.jpg']);
  assert.deepEqual(run(`${named}${obj('')}</div>`)[0]!.images, []);
  const d = run(`${named}<img itemprop="image" src="data:image/png;base64,AAAA"></div>`);
  assert.equal(d.length, 1);
  assert.deepEqual(d[0]!.images, []);
});

test('offers: missing price or currency, plain text, untyped items', () => {
  const price = '<meta itemprop="price" content="3">';
  assert.deepEqual(run(`${named}<div ${OFFER}>${cur}</div></div>`)[0]!.offers, []);
  assert.deepEqual(run(`${named}<div ${OFFER}>${price}</div></div>`)[0]!.offers, []);
  assert.deepEqual(run(`${named}<span itemprop="offers">${price}text</span></div>`)[0]!.offers, []);
  assert.deepEqual(run(`${named}<div itemprop="offers" itemscope>${price}${cur}</div></div>`)[0]!.offers, []);
  assert.deepEqual(run(`${named}<div ${OFFER}>${price}${cur}</div><div ${OFFER}>${cur}</div></div>`)[0]!.offers.map((o) => o.price), ['3']);
});

test('AggregateOffer: text or non-Offer inner offers fall back to lowPrice', () => {
  const low = '<meta itemprop="lowPrice" content="1">';
  const inner = '<meta itemprop="price" content="5">';
  assert.deepEqual(run(`${named}<div ${AGG}>${low}${cur}<span itemprop="offers">x</span></div></div>`)[0]!.offers.map((o) => o.price), ['1']);
  assert.deepEqual(run(`${named}<div ${AGG}>${low}${cur}<div itemprop="offers" itemscope itemtype="https://schema.org/Thing">${inner}${cur}</div></div></div>`)[0]!.offers.map((o) => o.price), ['1']);
});

test('Offer with both lowPrice and price uses price', () => {
  const both = '<meta itemprop="lowPrice" content="1"><meta itemprop="price" content="2">';
  assert.deepEqual(run(`${named}<div ${OFFER}>${both}${cur}</div></div>`)[0]!.offers.map((o) => o.price), ['2']);
  assert.deepEqual(run(`${named}<div ${AGG}>${cur}<div ${OFFER}>${both}${cur}</div></div></div>`)[0]!.offers.map((o) => o.price), ['2']);
});

test('product count and extractor name', () => {
  assert.equal(microdataExtractor.name, 'microdata');
  assert.equal(run(`${named}</div>`.repeat(51)).length, 50);
  assert.equal(run(`${named}</div>`.repeat(50)).length, 50);
});

// ---- T47b fix round 1 ----
test('a stray slash before an attribute name is skipped', () => {
  assert.equal(run('<div /itemscope itemtype="https://schema.org/Product"><b itemprop="name">A</b></div>').length, 1);
  assert.equal(nameOf1('<meta/itemprop="name"/content="A">'), 'A');
});

test('itemtype scheme and host are case-insensitive', () => {
  assert.equal(run('<div itemscope itemtype="HTTPS://SCHEMA.ORG/PRODUCT"><b itemprop="name">A</b></div>').length, 1);
});

test('an unquoted attribute value is capped at 10000 chars', () => {
  assert.equal(nameOf1(`<meta itemprop="name" content=${'n'.repeat(10500)}>`)?.length, 10000);
});

test('AggregateOffer without inner offers reads lowPrice before price', () => {
  const both = '<meta itemprop="lowPrice" content="1"><meta itemprop="price" content="2">';
  assert.deepEqual(run(`${named}<div ${AGG}>${both}${cur}</div></div>`)[0]!.offers.map((o) => o.price), ['1']);
});

test('brand and seller names are entity-decoded', () => {
  const r = run(`${named}<span itemprop="brand">A &amp; B</span></div>`);
  assert.equal(r[0]!.brand, 'A & B');
  const b = run(`${named}<div itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">C &amp; D</span></div></div>`);
  assert.equal(b[0]!.brand, 'C & D');
  const s = run(`${named}<div ${OFFER}><meta itemprop="price" content="3">${cur}<span itemprop="seller">E &amp; F</span></div></div>`);
  assert.equal(s[0]!.offers[0]!.seller, 'E & F');
});
