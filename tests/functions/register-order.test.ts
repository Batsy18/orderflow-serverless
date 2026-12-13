import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import type { OrderInput } from '../../src/domain/order';
import { handler } from '../../src/functions/register-order/handler';
import { conditionFailed, ddbMock } from '../helpers/aws';

const order: OrderInput = {
  orderId: 'ORD-1001',
  customerId: 'CUST-101',
  items: [{ productId: 'P100', quantity: 1 }],
  paymentMethod: 'CREDIT_CARD',
  deliveryType: 'STANDARD',
};
const event = {
  order,
  sourceKey: 'orders/incoming/T01-valid.json',
  executionArn: 'arn:exec/1',
  executionName: 'exec-1',
};

describe('register-order', () => {
  beforeEach(() => ddbMock.reset());

  it('creates the META item with a conditional put (first time)', async () => {
    ddbMock.on(PutCommand).resolves({});

    const result = await handler(event);

    expect(result).toMatchObject({ isDuplicate: false, orderId: 'ORD-1001' });
    const input = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
    expect(input).toMatchObject({
      TableName: 'Orders',
      ConditionExpression: 'attribute_not_exists(orderId)',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      Item: {
        orderId: 'ORD-1001',
        SK: 'META',
        status: 'PROCESSING',
        customerId: 'CUST-101',
        payment: { status: 'PENDING', attempts: 0 },
        sourceKey: event.sourceKey,
        executionArn: 'arn:exec/1',
      },
    });
  });

  it('reports a duplicate with the existing status and writes a DUP# event row only', async () => {
    ddbMock
      .on(PutCommand, { ConditionExpression: 'attribute_not_exists(orderId)' })
      .rejects(conditionFailed({ orderId: 'ORD-1001', SK: 'META', status: 'CONFIRMED' }))
      .on(PutCommand, { Item: { status: 'DUPLICATE_IGNORED' } })
      .resolves({});

    const result = await handler(event);

    expect(result).toMatchObject({ isDuplicate: true, existingStatus: 'CONFIRMED' });
    const puts = ddbMock.commandCalls(PutCommand);
    expect(puts).toHaveLength(2);
    const dup = puts[1]?.args[0].input;
    expect(dup?.ConditionExpression).toBeUndefined();
    expect(dup?.Item).toMatchObject({
      orderId: 'ORD-1001',
      status: 'DUPLICATE_IGNORED',
      existingStatus: 'CONFIRMED',
    });
    // Unique sort key: DUP#<receivedAt>#<execution name>; the META item is never rewritten.
    expect(dup?.Item?.SK).toMatch(/^DUP#\d{4}-\d{2}-\d{2}T[\d:.]+Z#exec-1$/);
    expect(dup?.Item?.processedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('uses a random id in the DUP# key when there is no execution name', async () => {
    ddbMock
      .on(PutCommand, { ConditionExpression: 'attribute_not_exists(orderId)' })
      .rejects(conditionFailed({ orderId: 'ORD-1001', SK: 'META', status: 'PROCESSING' }))
      .on(PutCommand, { Item: { status: 'DUPLICATE_IGNORED' } })
      .resolves({});

    const first = await handler({ order, sourceKey: event.sourceKey });
    const second = await handler({ order, sourceKey: event.sourceKey });

    expect(first.isDuplicate && second.isDuplicate).toBe(true);
    if (first.isDuplicate && second.isDuplicate) {
      expect(first.duplicateEventSK).not.toBe(second.duplicateEventSK);
    }
  });

  it('rethrows unexpected DynamoDB errors', async () => {
    ddbMock.on(PutCommand).rejects(new Error('ProvisionedThroughputExceeded'));
    await expect(handler(event)).rejects.toThrow('ProvisionedThroughputExceeded');
  });
});
