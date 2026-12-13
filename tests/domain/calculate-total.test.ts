import { describe, expect, it } from 'vitest';
import { calculateTotal, EXPRESS_DELIVERY_CENTS } from '../../src/domain/calculate-total';

const item = (unitPriceCents: number, quantity = 1) => ({ unitPriceCents, quantity });

describe('calculateTotal', () => {
  it('sums the lines without discount for a standard order', () => {
    expect(calculateTotal([item(12000, 2), item(4500)], 'STANDARD')).toEqual({
      subtotal: 28500,
      discount: 0,
      deliveryCharge: 0,
      total: 28500,
    });
  });

  it('gives no discount at exactly $500.00 (50000 cents)', () => {
    expect(calculateTotal([item(25000, 2)], 'STANDARD')).toEqual({
      subtotal: 50000,
      discount: 0,
      deliveryCharge: 0,
      total: 50000,
    });
  });

  it('gives 10% at $500.01, rounding half a cent up', () => {
    // 10% of 50001 = 5000.1 -> 5000
    expect(calculateTotal([item(50001)], 'STANDARD')).toEqual({
      subtotal: 50001,
      discount: 5000,
      deliveryCharge: 0,
      total: 45001,
    });
    // 10% of 50005 = 5000.5 -> 5001 (Math.round, ADR #9)
    expect(calculateTotal([item(50005)], 'STANDARD').discount).toBe(5001);
  });

  it('adds the express charge after the discount, never discounting it', () => {
    expect(EXPRESS_DELIVERY_CENTS).toBe(1500);
    expect(calculateTotal([item(60000)], 'EXPRESS')).toEqual({
      subtotal: 60000,
      discount: 6000,
      deliveryCharge: 1500,
      total: 55500,
    });
  });

  it('does not let the express charge push a $500.00 order into the discount', () => {
    expect(calculateTotal([item(50000)], 'EXPRESS')).toEqual({
      subtotal: 50000,
      discount: 0,
      deliveryCharge: 1500,
      total: 51500,
    });
  });

  it('standard vs express differ only by the delivery charge', () => {
    const items = [item(30000), item(12000, 3)];
    const standard = calculateTotal(items, 'STANDARD');
    const express = calculateTotal(items, 'EXPRESS');
    expect(express.total - standard.total).toBe(1500);
    expect(express.discount).toBe(standard.discount);
  });

  it('rejects amounts that are not whole cents', () => {
    expect(() => calculateTotal([item(120.5)], 'STANDARD')).toThrow(/cents/);
    expect(() => calculateTotal([item(100, 1.5)], 'STANDARD')).toThrow(/quantity/);
  });
});
