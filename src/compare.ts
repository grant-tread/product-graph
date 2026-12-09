import { productGroup } from './graph/identity.ts';
import { observationsOf, type Observation } from './observations.ts';
import { comparePrice, isPrice } from './price.ts';
import type { ComparedOffer, GraphReader, OfferComparison } from './types.ts';

export const MAX_OFFERS_PER_CURRENCY = 100;

const CURRENCY = /^[A-Z]{3}$/;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isUsable = (o: Observation): boolean =>
  isPrice(o.price) && CURRENCY.test(o.priceCurrency) && o.observedAt !== '';

const sellerKey = (o: Observation): string => o.sellerId ?? o.offerId;

/** Per seller: only observations at that seller's latest time. */
function latestPerSeller(obs: readonly Observation[]): readonly Observation[] {
  const latest = new Map<string, string>();
  for (const o of obs) {
    const k = sellerKey(o);
    if ((latest.get(k) ?? '') < o.observedAt) latest.set(k, o.observedAt);
  }
  return obs.filter((o) => latest.get(sellerKey(o)) === o.observedAt);
}

const cheaper = (a: Observation, b: Observation): boolean =>
  comparePrice(a.price, b.price) < 0 || (comparePrice(a.price, b.price) === 0 && a.offerId < b.offerId);

/** Per (seller, currency): the cheapest, ties by offerId asc. */
function cheapestPerSellerCurrency(obs: readonly Observation[]): readonly Observation[] {
  const best = new Map<string, Observation>();
  for (const o of obs) {
    const k = `${o.priceCurrency}\n${sellerKey(o)}`;
    const cur = best.get(k);
    if (cur === undefined || cheaper(o, cur)) best.set(k, o);
  }
  return [...best.values()];
}

// Null seller sorts last.
const sellerOrder = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : cmp(a, b);

const byPrice = (a: Observation, b: Observation): number =>
  comparePrice(a.price, b.price) || sellerOrder(a.seller, b.seller) || cmp(a.offerId, b.offerId);

const toOffer = (o: Observation): ComparedOffer => ({
  offerId: o.offerId, seller: o.seller, price: o.price, priceCurrency: o.priceCurrency,
  availability: o.availability, url: o.url, capturedAt: o.observedAt,
  ...(o.borrowedFrom !== null && { borrowedFrom: o.borrowedFrom }),
});

export function compareOffers(reader: GraphReader, productId: string): OfferComparison | null {
  const group = productGroup(reader, productId);
  const canonical = reader.getNode(group.canonical);
  if (canonical === null || canonical.type !== 'Product') return null;
  const memberIds = group.members.filter((id) => reader.getNode(id)?.type === 'Product');
  const kept = cheapestPerSellerCurrency(latestPerSeller(observationsOf(reader, memberIds).filter(isUsable)));

  const byCurrency = new Map<string, Observation[]>();
  for (const o of kept) byCurrency.set(o.priceCurrency, [...(byCurrency.get(o.priceCurrency) ?? []), o]);

  let truncated = group.truncated;
  const currencies = [...byCurrency.keys()].sort(cmp).map((priceCurrency) => {
    const sorted = byCurrency.get(priceCurrency)!.sort(byPrice);
    if (sorted.length > MAX_OFFERS_PER_CURRENCY) truncated = true;
    return { priceCurrency, offers: sorted.slice(0, MAX_OFFERS_PER_CURRENCY).map(toOffer) };
  });

  const name = canonical.props.name;
  return {
    productId: group.canonical,
    name: typeof name === 'string' ? name : '',
    alternateIds: group.members.slice(1),
    truncated,
    currencies,
  };
}
