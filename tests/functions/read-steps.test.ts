import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler as calculateTotal } from '../../src/functions/calculate-total/handler';
import { handler as checkCustomer } from '../../src/functions/check-customer/handler';
import { handler as checkItem } from '../../src/functions/check-item-availability/handler';
import { handler as loadOrder, MAX_ORDER_FILE_BYTES } from '../../src/functions/load-order/handler';
import { handler as validateOrder } from '../../src/functions/validate-order/handler';
import { InvalidOrderFileError } from '../../src/lib/errors';
import { ddbMock } from '../helpers/aws';

const s3Mock = mockClient(S3Client);
// The handler only calls Body.transformToString(), so a minimal stand-in is enough.
const body = (text: string) => ({ transformToString: () => Promise.resolve(text) }) as never;

beforeEach(() => {
  s3Mock.reset();
  ddbMock.reset();
});

describe('load-order', () => {
  const event = { bucket: 'orders-bucket', key: 'orders/incoming/T01-valid.json' };

  it('reads and parses the order file', async () => {
    s3Mock
      .on(GetObjectCommand, { Bucket: 'orders-bucket', Key: event.key })
      .resolves({ Body: body('{"orderId":"ORD-1"}'), ContentLength: 19 });

    await expect(loadOrder(event)).resolves.toEqual({
      bucket: 'orders-bucket',
      sourceKey: event.key,
      order: { orderId: 'ORD-1' },
    });
  });

  it('throws InvalidOrderFileError for broken JSON', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: body('{"orderId": '), ContentLength: 12 });

    const error = await loadOrder(event).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidOrderFileError);
    expect((error as Error).name).toBe('InvalidOrderFileError');
  });

  it('throws InvalidOrderFileError for a file that is too large', async () => {
    s3Mock
      .on(GetObjectCommand)
      .resolves({ Body: body('{}'), ContentLength: MAX_ORDER_FILE_BYTES + 1 });
    await expect(loadOrder(event)).rejects.toThrow(InvalidOrderFileError);
  });
});

describe('validate-order', () => {
  it('returns the validation result instead of throwing', async () => {
    await expect(validateOrder({ order: { orderId: 'nope' } })).resolves.toMatchObject({
      valid: false,
    });
    const valid = await validateOrder({
      order: {
        orderId: 'ORD-1',
        customerId: 'CUST-101',
        items: [{ productId: 'P100', quantity: 1 }],
        paymentMethod: 'WALLET',
        deliveryType: 'STANDARD',
      },
    });
    expect(valid.valid).toBe(true);
  });
});

describe('check-item-availability', () => {
  const product = {
    productId: 'P300',
    name: 'Limited Edition Desk Lamp',
    unitPrice: 4500,
    availableQuantity: 1,
    updatedAt: '2026-12-13T00:00:00.000Z',
  };

  it('snapshots the price and reports sufficient stock', async () => {
    ddbMock.on(GetCommand, { TableName: 'Products', Key: { productId: 'P300' } }).resolves({
      Item: product,
    });

    await expect(checkItem({ orderId: 'ORD-1', productId: 'P300', quantity: 1 })).resolves.toEqual({
      productId: 'P300',
      quantity: 1,
      found: true,
      sufficient: true,
      availableQuantity: 1,
      unitPriceCents: 4500,
      productName: 'Limited Edition Desk Lamp',
    });
  });

  it('reports insufficient stock', async () => {
    ddbMock.on(GetCommand).resolves({ Item: product });
    await expect(checkItem({ productId: 'P300', quantity: 2 })).resolves.toMatchObject({
      found: true,
      sufficient: false,
    });
  });

  it('returns found: false for an unknown product instead of throwing', async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(checkItem({ productId: 'P999', quantity: 1 })).resolves.toEqual({
      productId: 'P999',
      quantity: 1,
      found: false,
      sufficient: false,
    });
  });
});

describe('check-customer', () => {
  it('accepts an ACTIVE customer', async () => {
    ddbMock.on(GetCommand, { TableName: 'Customers', Key: { customerId: 'CUST-101' } }).resolves({
      Item: { customerId: 'CUST-101', name: 'A', email: 'a@example.com', status: 'ACTIVE' },
    });
    await expect(checkCustomer({ customerId: 'CUST-101' })).resolves.toEqual({
      customerId: 'CUST-101',
      found: true,
      eligible: true,
      status: 'ACTIVE',
    });
  });

  it('marks a BLOCKED customer as not eligible', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { customerId: 'CUST-666', name: 'M', email: 'm@example.com', status: 'BLOCKED' },
    });
    await expect(checkCustomer({ customerId: 'CUST-666' })).resolves.toMatchObject({
      found: true,
      eligible: false,
    });
  });

  it('marks an unknown customer as not found', async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(checkCustomer({ customerId: 'CUST-000' })).resolves.toEqual({
      customerId: 'CUST-000',
      found: false,
      eligible: false,
    });
  });
});

describe('calculate-total', () => {
  it('returns the totals from the domain calculation', async () => {
    await expect(
      calculateTotal({
        orderId: 'ORD-1',
        deliveryType: 'EXPRESS',
        items: [{ unitPriceCents: 60000, quantity: 1 }],
      }),
    ).resolves.toEqual({ subtotal: 60000, discount: 6000, deliveryCharge: 1500, total: 55500 });
  });

  it('fails on a non-integer price', async () => {
    await expect(
      calculateTotal({ deliveryType: 'STANDARD', items: [{ unitPriceCents: 1.5, quantity: 1 }] }),
    ).rejects.toThrow(/cents/);
  });
});
