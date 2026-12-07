import type { CaptureInput } from '../types.ts';
import type { Arm, Page, Task } from './types.ts';
import { ARM_IDS } from './types.ts';
import { jsonLdText, productFile, visibleText } from './tokens.ts';
import { defaultExtractors, extractProducts } from '../extract/index.ts';
import { captureToGraphs } from '../pipeline.ts';
import { openStore } from '../store/sqlite.ts';
import { getProduct } from '../query.ts';
import { compareOffers } from '../compare.ts';

const WINDOW_LENGTH = 800;
const WINDOW_STEP = 700;
const TOP_WINDOWS = 5;
const TERM_RE = /[\p{L}\p{N}]{3,}/gu;

export const captureOf = (page: Page): CaptureInput =>
  ({ url: page.url, capturedAt: page.capturedAt, contentType: 'text/html', body: page.html });

/** An arm that renders each oracle page on its own and joins them in task.pageIds order. */
function perPage(id: Arm['id'], render: (page: Page) => string): Arm {
  return {
    id,
    prepare(pages) {
      const byId = new Map(pages.map((p) => [p.id, render(p)]));
      return (task) => task.pageIds.map((pid) => {
        const text = byId.get(pid);
        if (text === undefined) throw new Error(`unknown page id: ${pid}`);
        return text;
      }).join('\n');
    },
  };
}

// The bench question templates (S7); left in, they make boilerplate windows win.
const TEMPLATE_WORDS: ReadonlySet<string> =
  new Set(['what', 'the', 'price', 'which', 'shop', 'sells', 'for', 'lowest', 'stock', 'gtin']);

const terms = (s: string): ReadonlySet<string> => new Set(Array.from(s.matchAll(TERM_RE), (m) => m[0].toLowerCase()));
const questionTerms = (q: string): readonly string[] => [...terms(q)].filter((t) => !TEMPLATE_WORDS.has(t));

interface Window { readonly pageId: string; readonly offset: number; readonly text: string; readonly terms: ReadonlySet<string> }

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);

/** Moves the nominal [s, e) cuts off any run of non-whitespace (so `159.00` is never cut to `59.00`). */
function snap(text: string, s: number, e: number): string {
  let start = s;
  if (s > 0 && !isSpace(text[s - 1])) {
    const ws = text.slice(s, e).search(/\s/);
    start = ws === -1 ? e : s + ws + 1;
  }
  let end = e;
  if (e < text.length && !isSpace(text[e - 1]) && !isSpace(text[e])) {
    const ws = text.slice(start, e).search(/\s\S*$/);
    end = ws === -1 ? start : start + ws;
  }
  return end > start ? text.slice(start, end) : text.slice(s, e);
}

/** Windows start every WINDOW_STEP chars and stop once one reaches the end, so a page under 800 chars is one window. */
function windowsOf(pageId: string, text: string): Window[] {
  const out: Window[] = [];
  for (let offset = 0; ; offset += WINDOW_STEP) {
    const slice = snap(text, offset, Math.min(offset + WINDOW_LENGTH, text.length));
    out.push({ pageId, offset, text: slice, terms: terms(slice) });
    if (offset + WINDOW_LENGTH >= text.length) return out;
  }
}

const codeUnitOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const lexicalRag: Arm = {
  id: 'R',
  prepare(pages) {
    const windows = pages.flatMap((p) => windowsOf(p.id, visibleText(p.html)));
    return (task) => {
      const q = questionTerms(task.question);
      return windows
        .map((w) => ({ w, score: q.filter((t) => w.terms.has(t)).length }))
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score || codeUnitOrder(a.w.pageId, b.w.pageId) || a.w.offset - b.w.offset)
        .slice(0, TOP_WINDOWS)
        .map((s) => s.w.text)
        .join('\n');
    };
  },
};

const graphQuery: Arm = {
  id: 'D',
  prepare(pages) {
    // shortcut: the in-memory store is never closed; it lives as long as the answerer, fine for one bench run.
    const store = openStore(':memory:');
    for (const p of pages) for (const g of captureToGraphs(captureOf(p))) store.merge(g);
    return (task: Task) => JSON.stringify(
      task.family === 'compare' ? compareOffers(store, task.graphId) : getProduct(store, task.graphId),
    );
  },
};

const ARM_BY_ID = {
  A: perPage('A', (p) => p.html),
  B: perPage('B', (p) => visibleText(p.html)),
  C: perPage('C', (p) => jsonLdText(p.html)),
  R: lexicalRag,
  P: perPage('P', (p) => productFile(extractProducts(captureOf(p), defaultExtractors))),
  D: graphQuery,
} as const;

export const ARMS: readonly Arm[] = ARM_IDS.map((id) => ARM_BY_ID[id]);
