import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { calculateTotal } from '../src/domain/calculate-total';
import { validateOrder } from '../src/domain/validate-order';
import { parseProducts } from '../scripts/lib/seed-data';

// The scenario files must do what test-orders/README.md promises, checked against the real
// validation and pricing code and the seed prices (before anything reaches AWS).

const read = (name: string) =>
  readFileSync(new URL(`../test-orders/${name}`, import.meta.url), 'utf8');
const order = (name: string) => JSON.parse(read(name)) as unknown;
const prices = new Map(
  parseProducts(JSON.parse(read('../data/seed/products.json')) as unknown).map((p) => [
    p.productId,
    p.unitPrice,
  ]),
);

const totalOf = (name: string) => {
  const result = validateOrder(order(name));
  if (!result.order) throw new Error(`${name} is not valid`);
  const lines = result.order.items.map((i) => ({
    unitPriceCents: prices.get(i.productId) ?? NaN,
    quantity: i.quantity,
  }));
  return calculateTotal(lines, result.order.deliveryType);
};

describe('test-orders', () => {
  it.each([
    'T01-valid.json',
    'T03-insufficient-stock.json',
    'T04-blocked-customer.json',
    'T05-multi-item.json',
    'T06-temporary-payment-failure.json',
    'T07-permanent-payment-failure.json',
    'T08-duplicate.json',
    'T09-stock-update.json',
    'E01-notification-failure.json',
    'E03-race-a.json',
    'E03-race-b.json',
  ])('%s passes validation (it is rejected later, if at all)', (name) => {
    expect(validateOrder(order(name)).errors).toEqual([]);
  });

  it('T02 is invalid for several documented reasons', () => {
    expect(validateOrder(order('T02-invalid.json')).errors.map((e) => e.field)).toEqual([
      'customerId',
      'items[0].quantity',
      'items[2].productId',
      'paymentMethod',
    ]);
  });

  it('E02 is not parseable JSON', () => {
    expect(() => JSON.parse(read('E02-broken-json.json')) as unknown).toThrow(SyntaxError);
  });

  it('T08 reuses the orderId of T01 with different content', () => {
    const t01 = order('T01-valid.json') as { orderId: string; items: unknown };
    const t08 = order('T08-duplicate.json') as { orderId: string; items: unknown };
    expect(t08.orderId).toBe(t01.orderId);
    expect(t08.items).not.toEqual(t01.items);
  });

  it('E03: two different orders and customers, each wanting the single P300 in stock', () => {
    const a = order('E03-race-a.json') as { orderId: string; customerId: string; items: unknown };
    const b = order('E03-race-b.json') as { orderId: string; customerId: string; items: unknown };
    expect(a.orderId).not.toBe(b.orderId);
    expect(a.customerId).not.toBe(b.customerId);
    expect(a.items).toEqual([{ productId: 'P300', quantity: 1 }]);
    expect(b.items).toEqual(a.items);
  });

  it('has the totals listed in test-orders/README.md', () => {
    expect(totalOf('T01-valid.json').total).toBe(48600);
    expect(totalOf('T05-multi-item.json').total).toBe(114900);
    expect(totalOf('T06-temporary-payment-failure.json').total).toBe(12000);
    expect(totalOf('T09-stock-update.json').total).toBe(55500);
    expect(totalOf('E01-notification-failure.json').total).toBe(12000);
  });
});
