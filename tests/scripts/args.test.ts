import { describe, expect, it } from 'vitest';
import { formatCents, parseChangePriceArgs } from '../../scripts/lib/args';

describe('parseChangePriceArgs', () => {
  it('parses a product id and a price in cents', () => {
    expect(parseChangePriceArgs(['P100', '15000'])).toEqual({
      productId: 'P100',
      newPriceCents: 15000,
    });
  });

  it.each([
    [[]],
    [['P100']],
    [['P100', '100', 'extra']],
    [['P100', '120.50']],
    [['P100', '-5']],
    [['P100', '0']],
    [['P100', 'abc']],
  ])('rejects %j', (argv) => {
    expect(() => parseChangePriceArgs(argv)).toThrow(/Usage/);
  });
});

describe('formatCents', () => {
  it('formats integer cents as dollars', () => {
    expect(formatCents(12000)).toBe('$120.00');
    expect(formatCents(4505)).toBe('$45.05');
  });
});
