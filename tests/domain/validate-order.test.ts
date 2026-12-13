import { describe, expect, it } from 'vitest';
import { validateOrder } from '../../src/domain/validate-order';

const validOrder = () => ({
  orderId: 'ORD-1001',
  customerId: 'CUST-101',
  items: [
    { productId: 'P100', quantity: 2 },
    { productId: 'P200', quantity: 1 },
  ],
  paymentMethod: 'CREDIT_CARD',
  deliveryType: 'STANDARD',
});

const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ productId: `P${i + 1}`, quantity: 1 }));

const fieldsOf = (input: unknown) => validateOrder(input).errors.map((e) => e.field);

describe('validateOrder', () => {
  it('accepts a valid order and returns it typed', () => {
    const result = validateOrder(validOrder());
    expect(result).toEqual({ valid: true, errors: [], order: validOrder() });
  });

  it('accepts the optional simulation hooks', () => {
    const input = {
      ...validOrder(),
      simulation: { payment: 'TEMPORARY_FAILURE_ONCE', notification: 'FAIL' },
    };
    expect(validateOrder(input).valid).toBe(true);
    expect(validateOrder(input).order?.simulation).toEqual(input.simulation);
  });

  it('ignores unknown extra fields and does not copy them', () => {
    const result = validateOrder({ ...validOrder(), note: 'leave at door' });
    expect(result.valid).toBe(true);
    expect(result.order).not.toHaveProperty('note');
  });

  it.each([null, 'text', 42, [], undefined])('rejects a non-object body: %j', (input) => {
    expect(fieldsOf(input)).toEqual(['$']);
  });

  it.each(['', 'ORD-', 'ORD-12a', 'ord-1', 'ORDER-1', ' ORD-1', 1001])(
    'rejects a bad orderId: %j',
    (orderId) => {
      expect(fieldsOf({ ...validOrder(), orderId })).toEqual(['orderId']);
    },
  );

  it.each(['', '   ', undefined, 101])('rejects a missing/empty customerId: %j', (customerId) => {
    expect(fieldsOf({ ...validOrder(), customerId })).toEqual(['customerId']);
  });

  it('rejects an empty or missing item list', () => {
    expect(fieldsOf({ ...validOrder(), items: [] })).toEqual(['items']);
    expect(fieldsOf({ ...validOrder(), items: undefined })).toEqual(['items']);
    expect(fieldsOf({ ...validOrder(), items: 'P100' })).toEqual(['items']);
  });

  it('accepts 49 lines and rejects 50 (transaction limit 2n + 1 <= 100)', () => {
    expect(validateOrder({ ...validOrder(), items: lines(49) }).valid).toBe(true);
    expect(fieldsOf({ ...validOrder(), items: lines(50) })).toEqual(['items']);
  });

  it.each([0, 101, 1.5, -1, '2', null])('rejects quantity %j', (quantity) => {
    const input = { ...validOrder(), items: [{ productId: 'P100', quantity }] };
    expect(fieldsOf(input)).toEqual(['items[0].quantity']);
  });

  it('accepts the quantity bounds 1 and 100', () => {
    const input = {
      ...validOrder(),
      items: [
        { productId: 'P100', quantity: 1 },
        { productId: 'P200', quantity: 100 },
      ],
    };
    expect(validateOrder(input).valid).toBe(true);
  });

  it('rejects a line without a productId or a line that is not an object', () => {
    const input = { ...validOrder(), items: [{ quantity: 1 }, 'P200'] };
    expect(fieldsOf(input)).toEqual(['items[0].productId', 'items[1]']);
  });

  it('rejects the same productId twice instead of merging the lines', () => {
    const input = {
      ...validOrder(),
      items: [
        { productId: 'P100', quantity: 1 },
        { productId: 'P200', quantity: 1 },
        { productId: 'P100', quantity: 3 },
      ],
    };
    const result = validateOrder(input);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      { field: 'items[2].productId', message: 'duplicate productId P100 (also in items[0])' },
    ]);
  });

  it.each([
    ['paymentMethod', 'CASH'],
    ['paymentMethod', undefined],
    ['deliveryType', 'OVERNIGHT'],
    ['deliveryType', 'express'],
  ])('rejects unknown %s %j', (field, value) => {
    expect(fieldsOf({ ...validOrder(), [field]: value })).toEqual([field]);
  });

  it('rejects unknown simulation values', () => {
    expect(fieldsOf({ ...validOrder(), simulation: { payment: 'SLOW' } })).toEqual([
      'simulation.payment',
    ]);
    expect(fieldsOf({ ...validOrder(), simulation: { notification: 'MAYBE' } })).toEqual([
      'simulation.notification',
    ]);
    expect(fieldsOf({ ...validOrder(), simulation: 'fail' })).toEqual(['simulation']);
  });

  it('reports every problem at once, not just the first', () => {
    const result = validateOrder({ orderId: 'x', items: [], paymentMethod: 'CASH' });
    expect(result.errors.map((e) => e.field)).toEqual([
      'orderId',
      'customerId',
      'items',
      'paymentMethod',
      'deliveryType',
    ]);
    expect(result.order).toBeUndefined();
  });
});
