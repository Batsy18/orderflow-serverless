import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler } from '../../src/functions/finalize-order/handler';
import { InventoryConflictError } from '../../src/lib/errors';
import { ddbMock, transactionCancelled } from '../helpers/aws';

const event = {
  orderId: 'ORD-1',
  items: [
    { productId: 'P100', productName: 'Keyboard', quantity: 2, unitPriceCents: 12000 },
    { productId: 'P300', productName: 'Desk Lamp', quantity: 1, unitPriceCents: 4500 },
  ],
};
const confirmedMeta = {
  orderId: 'ORD-1',
  SK: 'META',
  status: 'CONFIRMED',
  processedAt: '2026-12-13T10:00:00.000Z',
};

describe('finalize-order', () => {
  beforeEach(() => ddbMock.reset());

  it('confirms in ONE transaction: META + (stock decrement, ITEM# row) per line', async () => {
    ddbMock.on(TransactWriteCommand).resolves({});

    const result = await handler(event);

    expect(result).toMatchObject({
      orderId: 'ORD-1',
      status: 'CONFIRMED',
      alreadyConfirmed: false,
    });
    const calls = ddbMock.commandCalls(TransactWriteCommand);
    expect(calls).toHaveLength(1);
    const actions = calls[0]?.args[0].input.TransactItems ?? [];
    expect(actions).toHaveLength(2 * event.items.length + 1);

    expect(actions[0]?.Update).toMatchObject({
      TableName: 'Orders',
      Key: { orderId: 'ORD-1', SK: 'META' },
      ConditionExpression: '#status = :paid',
    });
    expect(actions[1]?.Update).toMatchObject({
      TableName: 'Products',
      Key: { productId: 'P100' },
      ConditionExpression: 'attribute_exists(productId) AND availableQuantity >= :qty',
      ExpressionAttributeValues: { ':qty': 2 },
    });
    expect(actions[2]?.Put).toMatchObject({
      TableName: 'Orders',
      Item: {
        orderId: 'ORD-1',
        SK: 'ITEM#P100',
        quantity: 2,
        unitPriceAtPurchase: 12000,
        lineTotal: 24000,
        productName: 'Keyboard',
      },
    });
    expect(actions[4]?.Put?.Item).toMatchObject({ SK: 'ITEM#P300', lineTotal: 4500 });
  });

  it('throws InventoryConflictError when only a stock condition failed', async () => {
    // META ok, P100 ok, ITEM ok, P300 out of stock, ITEM ok
    ddbMock
      .on(TransactWriteCommand)
      .rejects(transactionCancelled(['None', 'None', 'None', 'ConditionalCheckFailed', 'None']));

    const error = await handler(event).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InventoryConflictError);
    expect((error as Error).name).toBe('InventoryConflictError');
    expect((error as Error).message).toContain('P300');
    expect((error as Error).message).not.toContain('P100');
  });

  it('checks META first: an already CONFIRMED order is a successful retry even if stock now fails', async () => {
    ddbMock
      .on(TransactWriteCommand)
      .rejects(
        transactionCancelled([
          { failedWith: confirmedMeta },
          'None',
          'None',
          'ConditionalCheckFailed',
          'None',
        ]),
      );

    await expect(handler(event)).resolves.toEqual({
      orderId: 'ORD-1',
      status: 'CONFIRMED',
      processedAt: confirmedMeta.processedAt,
      alreadyConfirmed: true,
    });
  });

  it('fails (not an inventory conflict) when the order is not PAID', async () => {
    ddbMock
      .on(TransactWriteCommand)
      .rejects(
        transactionCancelled([
          { failedWith: { ...confirmedMeta, status: 'REFUNDED' } },
          'ConditionalCheckFailed',
          'None',
          'None',
          'None',
        ]),
      );

    const error = await handler(event).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(InventoryConflictError);
    expect((error as Error).message).toMatch(/REFUNDED, expected PAID/);
  });

  it('rethrows a cancellation that is not a condition failure (e.g. TransactionConflict)', async () => {
    const conflict = transactionCancelled([
      'None',
      'TransactionConflict' as never,
      'None',
      'None',
      'None',
    ]);
    ddbMock.on(TransactWriteCommand).rejects(conflict);
    await expect(handler(event)).rejects.toBe(conflict);
  });
});
