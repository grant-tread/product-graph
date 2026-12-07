import { pageId, stalePrice } from './corpus.ts';
import { AVAILABILITY_TEXT } from './types.ts';
import type { Catalog, CatalogOffer, CatalogProduct, Task } from './types.ts';

/** S7: tasks in catalog product order; per product price*, availability*, gtin, compare (2+ offers). */
export function buildTasks(catalog: Catalog): readonly Task[] {
  const shopName = new Map(catalog.shops.map((s) => [s.host, s.name]));
  return catalog.products.flatMap((p) => {
    const graphId = `product:gtin:0${p.gtin}`;
    const base = { productKey: p.key, graphId };
    const pid = (o: CatalogOffer): string => pageId(p.key, o.shop);
    const stale = (o: CatalogOffer): readonly string[] => (o.profile === 'broken' ? [stalePrice(o.price)] : []);
    const perOffer = (family: 'price' | 'availability', question: (o: CatalogOffer) => string, expected: (o: CatalogOffer) => readonly string[], distractors: (o: CatalogOffer) => readonly string[]): readonly Task[] =>
      p.offers.map((o) => ({
        ...base, id: `${family}:${p.key}@${o.shop}`, family, question: question(o), pageIds: [pid(o)],
        expected: [expected(o)], distractors: distractors(o),
      }));
    const tasks: Task[] = [
      ...perOffer('price', (o) => `What is the price of ${p.name} at ${shopName.get(o.shop)}?`, (o) => [o.price], stale),
      ...perOffer('availability', (o) => `Is ${p.name} in stock at ${shopName.get(o.shop)}?`,
        (o) => [o.availability, AVAILABILITY_TEXT[o.availability]], () => []),
      { ...base, id: `gtin:${p.key}`, family: 'gtin', question: `What is the GTIN of ${p.name}?`,
        // og pages carry no GTIN, so ask the first page that does
        pageIds: [pid(p.offers.find((o) => o.profile !== 'og') ?? p.offers[0]!)], expected: [[p.gtin, '0' + p.gtin]], distractors: [] },
    ];
    if (p.offers.length >= 2) tasks.push(compareTask(p, base, pid, stale));
    return tasks;
  });
}

function compareTask(p: CatalogProduct, base: { productKey: string; graphId: string },
  pid: (o: CatalogOffer) => string, stale: (o: CatalogOffer) => readonly string[]): Task {
  return {
    ...base, id: `compare:${p.key}`, family: 'compare', question: `Which shop sells ${p.name} for the lowest price?`,
    pageIds: p.offers.map(pid), expected: p.offers.map((o) => [o.price]), distractors: p.offers.flatMap(stale),
  };
}
