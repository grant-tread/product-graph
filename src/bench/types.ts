import type { JsonValue } from '../types.ts';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'info';
export type CheckId =
  | 'extract.found' | 'identity.key' | 'identity.gtin' | 'offer.price' | 'offer.availability'
  | 'sources.agree' | 'text.price' | 'truth.match' | 'variants.count' | 'tokens.ratio'
  | 'tokens.answerAt' | 'jsonld.valid' | 'site.identity' | 'site.pricePosition';
export interface CheckSpec { readonly id: CheckId; readonly weight: number; readonly scope: 'page' | 'site' }

/** Table order is report order. */
export const CHECKS: readonly CheckSpec[] = [
  { id: 'extract.found', weight: 3, scope: 'page' },
  { id: 'identity.key', weight: 3, scope: 'page' },
  { id: 'identity.gtin', weight: 1, scope: 'page' },
  { id: 'offer.price', weight: 3, scope: 'page' },
  { id: 'offer.availability', weight: 2, scope: 'page' },
  { id: 'sources.agree', weight: 3, scope: 'page' },
  { id: 'text.price', weight: 2, scope: 'page' },
  { id: 'truth.match', weight: 4, scope: 'page' },
  { id: 'variants.count', weight: 2, scope: 'page' },
  { id: 'tokens.ratio', weight: 1, scope: 'page' },
  { id: 'tokens.answerAt', weight: 1, scope: 'page' },
  { id: 'jsonld.valid', weight: 1, scope: 'page' },
  { id: 'site.identity', weight: 3, scope: 'site' },
  { id: 'site.pricePosition', weight: 0, scope: 'site' },
];
export const STATUS_SCORE = { pass: 1, warn: 0.5, fail: 0 } as const;
export const TOKEN_THRESHOLDS = {
  ratio: { pass: 10, warn: 40 },        // visible-text tokens / product-file tokens: <=10 pass, <=40 warn, else fail
  answerAt: { pass: 2000, warn: 8000 }, // tokens before the price: <=2000 pass, <=8000 warn, else fail
} as const;

export interface CheckResult {
  readonly id: CheckId;
  readonly status: CheckStatus;
  readonly value: JsonValue;  // machine-readable detail, deterministic
  readonly message: string;   // one human sentence, no trailing period needed, no newlines
}

export interface Expected {
  readonly name?: string; readonly brand?: string; readonly gtin?: string; readonly mpn?: string;
  readonly sku?: string; readonly price?: string; readonly priceCurrency?: string;
  readonly availability?: string; readonly variants?: number;
}
export interface ManifestEntry {
  readonly file: string;          // relative to the audited dir, must end in .html
  readonly url: string;           // absolute http(s)
  readonly capturedAt?: string;   // ISO 8601 UTC with ms; default AUDIT_DEFAULT_CAPTURED_AT
  readonly role: 'own' | 'competitor';
  readonly expected?: Expected;
  readonly fetcher?: 'plain' | 'firecrawl';
}
export interface Manifest { readonly pages: readonly ManifestEntry[] }
export const AUDIT_DEFAULT_CAPTURED_AT = '2000-01-01T00:00:00.000Z';

export interface AuditPage {
  readonly file: string;
  readonly url: string;
  readonly role: 'own' | 'competitor';
  readonly fetcher?: 'plain' | 'firecrawl';  // from the manifest entry; absent when it has none
  readonly visibleTokens: number;            // estTokens(visibleText(body))
  readonly checks: readonly CheckResult[];   // the 12 page checks, CHECKS order
}
export interface Regression {
  readonly file: string;                     // page file, or 'site'
  readonly id: CheckId | 'tokens.visible';
  readonly before: string;                   // status, or token count as a decimal string
  readonly after: string;
}
export interface AuditReport {
  readonly version: 1;
  readonly score: number;                    // integer 0-100
  readonly counts: { readonly pass: number; readonly warn: number; readonly fail: number; readonly skip: number; readonly info: number };
  readonly pages: readonly AuditPage[];      // manifest order
  readonly site: readonly CheckResult[];     // the 2 site checks, CHECKS order
  readonly fetched?: readonly { readonly fetcher: 'plain' | 'firecrawl'; readonly pages: number; readonly withProduct: number }[]; // plain, then firecrawl; absent when no page has a fetcher
  readonly regressions: readonly Regression[];
}
export interface SitePage {
  readonly file: string;
  readonly role: 'own' | 'competitor';
  readonly records: readonly import('../types.ts').ProductRecord[];
}

// ---- bench ----
export const ARM_IDS = ['A', 'B', 'C', 'R', 'P', 'D'] as const;
export type ArmId = (typeof ARM_IDS)[number];
export const TASK_FAMILIES = ['price', 'availability', 'gtin', 'compare'] as const;
export type TaskFamily = (typeof TASK_FAMILIES)[number];
export const PROFILES = ['jsonld', 'microdata', 'og', 'bloated', 'broken'] as const;
export type Profile = (typeof PROFILES)[number];
/** Visible wording per schema.org availability local name. */
export const AVAILABILITY_TEXT = { InStock: 'In stock', OutOfStock: 'Out of stock', PreOrder: 'Pre-order' } as const;
export type CatalogAvailability = keyof typeof AVAILABILITY_TEXT;

export interface CatalogShop { readonly host: string; readonly name: string }
export interface CatalogOffer {
  readonly shop: string;             // a CatalogShop.host
  readonly sku: string;
  readonly price: string;            // /^\d+\.\d{2}$/
  readonly currency: string;         // /^[A-Z]{3}$/
  readonly availability: CatalogAvailability;
  readonly profile: Profile;
}
export interface CatalogProduct {
  readonly key: string;              // /^[a-z0-9-]+$/
  readonly name: string; readonly brand: string;
  readonly gtin: string;             // 13 digits, valid check digit
  readonly mpn: string; readonly description: string;
  readonly category: readonly string[];
  readonly offers: readonly CatalogOffer[];
}
export interface Catalog {
  readonly capturedAt: string;
  readonly shops: readonly CatalogShop[];
  readonly products: readonly CatalogProduct[];
}
export interface Page {
  readonly id: string;               // `${productKey}@${shopHost}`
  readonly productKey: string; readonly shop: string; readonly profile: Profile;
  readonly url: string;              // `https://${shopHost}/p/${productKey}`
  readonly capturedAt: string;       // Catalog.capturedAt
  readonly html: string;
}
export interface Task {
  readonly id: string;               // `${family}:${productKey}` or `${family}:${productKey}@${shopHost}`
  readonly family: TaskFamily;
  readonly question: string;
  readonly productKey: string;
  readonly graphId: string;          // `product:gtin:0${gtin13}`
  readonly pageIds: readonly string[];               // oracle pages, in catalog offer order
  readonly expected: readonly (readonly string[])[]; // every group needs one alternative present
  readonly distractors: readonly string[];           // none may be present
}
export interface Arm { readonly id: ArmId; prepare(pages: readonly Page[]): (task: Task) => string }
export interface ArmResult {
  readonly arm: ArmId; readonly taskId: string; readonly family: TaskFamily;
  readonly tokens: number; readonly correct: boolean;
}
export interface ScoreRow {
  readonly arm: ArmId;
  readonly tasks: number; readonly correct: number;
  readonly accuracy: number;         // Math.round(correct / tasks * 1000) / 1000; 0 when tasks is 0
  readonly medianTokens: number;     // S8
  readonly totalTokens: number;
  readonly families: { readonly [F in TaskFamily]: { readonly tasks: number; readonly correct: number } };
}
