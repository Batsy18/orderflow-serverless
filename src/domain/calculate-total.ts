import { isCents, type Cents, type DeliveryType } from '../lib/types';

/** Orders whose item subtotal is strictly greater than this get the discount. */
export const DISCOUNT_THRESHOLD_CENTS = 50_000;
export const DISCOUNT_PERCENT = 10;
export const EXPRESS_DELIVERY_CENTS = 1_500;

export interface PricedLine {
  unitPriceCents: Cents;
  quantity: number;
}

export interface OrderTotals {
  subtotal: Cents;
  discount: Cents;
  deliveryCharge: Cents;
  total: Cents;
}

/**
 * Pure price calculation (Varsayımlar #3, ADR #9):
 * - 10% discount on the item subtotal only, when it is > $500.00 (exactly $500.00 gets none);
 * - the discount is rounded to whole cents with Math.round (half a cent rounds up);
 * - the $15.00 express charge is added after the discount and is never discounted.
 */
export function calculateTotal(
  lines: readonly PricedLine[],
  deliveryType: DeliveryType,
): OrderTotals {
  let subtotal = 0;
  for (const { unitPriceCents, quantity } of lines) {
    if (!isCents(unitPriceCents))
      throw new Error(`unitPriceCents must be whole cents, got ${String(unitPriceCents)}`);
    if (!Number.isInteger(quantity) || quantity < 1)
      throw new Error(`invalid quantity ${quantity}`);
    subtotal += unitPriceCents * quantity;
  }
  const discount =
    subtotal > DISCOUNT_THRESHOLD_CENTS ? Math.round((subtotal * DISCOUNT_PERCENT) / 100) : 0;
  const deliveryCharge = deliveryType === 'EXPRESS' ? EXPRESS_DELIVERY_CENTS : 0;
  return { subtotal, discount, deliveryCharge, total: subtotal - discount + deliveryCharge };
}
