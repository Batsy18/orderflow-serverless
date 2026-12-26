import { PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler as buildReport } from '../../src/functions/build-report/handler';
import { handler as recordRejection } from '../../src/functions/record-rejection/handler';
import { handler as refundPayment } from '../../src/functions/refund-payment/handler';
import { handler as sendNotification } from '../../src/functions/send-notification/handler';
import { NotificationError } from '../../src/lib/errors';
import { conditionFailed, ddbMock } from '../helpers/aws';

beforeEach(() => ddbMock.reset());

describe('refund-payment', () => {
  it('refunds a SUCCEEDED payment', async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await expect(refundPayment({ orderId: 'ORD-1' })).resolves.toMatchObject({
      paymentStatus: 'REFUNDED',
      alreadyRefunded: false,
    });
    const input = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe('#payment.#ps = :succeeded');
  });

  it('is idempotent for an already refunded payment', async () => {
    ddbMock.on(UpdateCommand).rejects(
      conditionFailed({
        orderId: 'ORD-1',
        payment: { status: 'REFUNDED', attempts: 1, refundedAt: '2026-12-13T10:00:00.000Z' },
      }),
    );
    await expect(refundPayment({ orderId: 'ORD-1' })).resolves.toEqual({
      orderId: 'ORD-1',
      paymentStatus: 'REFUNDED',
      refundedAt: '2026-12-13T10:00:00.000Z',
      alreadyRefunded: true,
    });
  });

  it('refuses to refund a payment that never succeeded', async () => {
    ddbMock
      .on(UpdateCommand)
      .rejects(conditionFailed({ orderId: 'ORD-1', payment: { status: 'FAILED', attempts: 1 } }));
    await expect(refundPayment({ orderId: 'ORD-1' })).rejects.toThrow(/FAILED, expected SUCCEEDED/);
  });
});

describe('send-notification', () => {
  it('marks the notification SENT on a CONFIRMED order', async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await expect(sendNotification({ orderId: 'ORD-1' })).resolves.toMatchObject({
      notificationStatus: 'SENT',
    });
    expect(ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input.ConditionExpression).toBe(
      '#status = :confirmed',
    );
  });

  it('throws NotificationError for the FAIL simulation and writes nothing', async () => {
    const error = await sendNotification({
      orderId: 'ORD-1',
      simulation: { notification: 'FAIL' },
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotificationError);
    expect((error as Error).name).toBe('NotificationError');
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});

describe('record-rejection', () => {
  it('stores a pre-registration rejection under INVALID#<file key>, never under the orderId', async () => {
    ddbMock.on(PutCommand).resolves({});

    const result = await recordRejection({
      registered: false,
      sourceKey: 'orders/incoming/T02-invalid.json',
      orderId: 'ORD-1001',
      reason: 'INVALID',
      details: ['items: items must be an array of 1-49 lines'],
      executionArn: 'arn:exec/2',
    });

    expect(result).toEqual({
      orderId: 'INVALID#T02-invalid.json',
      status: 'REJECTED',
      reason: 'INVALID',
    });
    const item = ddbMock.commandCalls(PutCommand)[0]?.args[0].input.Item;
    expect(item).toMatchObject({
      orderId: 'INVALID#T02-invalid.json',
      SK: 'META',
      submittedOrderId: 'ORD-1001',
      status: 'REJECTED',
      rejectionReason: 'INVALID',
      executionArn: 'arn:exec/2',
    });
    expect(item?.processedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('ignores a non-string orderId in a broken file', async () => {
    ddbMock.on(PutCommand).resolves({});
    await recordRejection({
      registered: false,
      sourceKey: 'orders/incoming/x.json',
      orderId: 42,
      reason: 'INVALID',
    });
    expect(
      ddbMock.commandCalls(PutCommand)[0]?.args[0].input.Item?.submittedOrderId,
    ).toBeUndefined();
  });

  it('rejects a registered order by updating its META item, never a CONFIRMED one', async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await expect(
      recordRejection({
        registered: true,
        sourceKey: 'orders/incoming/T04.json',
        orderId: 'ORD-4',
        reason: 'CUSTOMER_BLOCKED',
      }),
    ).resolves.toEqual({ orderId: 'ORD-4', status: 'REJECTED', reason: 'CUSTOMER_BLOCKED' });
    const input = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.Key).toEqual({ orderId: 'ORD-4', SK: 'META' });
    expect(input?.ConditionExpression).toBe('attribute_exists(orderId) AND #status <> :confirmed');
  });

  it('fails when the order is already CONFIRMED', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionFailed({ orderId: 'ORD-4', status: 'CONFIRMED' }));
    await expect(
      recordRejection({
        registered: true,
        sourceKey: 'k',
        orderId: 'ORD-4',
        reason: 'OUT_OF_STOCK',
      }),
    ).rejects.toThrow(/CONFIRMED and cannot be rejected/);
  });
});

describe('build-report', () => {
  it('queries the GSI for every day in the window, following pagination, and summarizes', async () => {
    ddbMock
      .on(QueryCommand, { ExpressionAttributeValues: { ':date': '2026-12-13' } })
      .resolvesOnce({
        Items: [{ SK: 'META', status: 'CONFIRMED', totalAmount: 28500 }],
        LastEvaluatedKey: { orderId: 'ORD-1' },
      })
      .resolvesOnce({
        Items: [{ SK: 'META', status: 'REJECTED', rejectionReason: 'OUT_OF_STOCK' }],
      })
      .on(QueryCommand, { ExpressionAttributeValues: { ':date': '2026-12-14' } })
      .resolves({
        Items: [{ SK: 'DUP#2026-12-14T00:01:00.000Z#e1', status: 'DUPLICATE_IGNORED' }],
      });

    const result = await buildReport({ windowMinutes: 1440, now: '2026-12-14T00:02:00.000Z' });

    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(3);
    expect(ddbMock.commandCalls(QueryCommand)[0]?.args[0].input).toMatchObject({
      IndexName: 'ByProcessedDate',
      KeyConditionExpression: 'processedDate = :date AND processedAt BETWEEN :start AND :queryEnd',
      ExpressionAttributeValues: {
        ':start': '2026-12-13T00:02:00.000Z',
        ':queryEnd': '2026-12-14T00:01:59.999Z',
      },
    });
    expect(result.hasOrders).toBe(true);
    expect(result.reportKey).toBe('reports/2026-12-14/report-2026-12-14T00-02-00.000Z.json');
    expect(result.report).toMatchObject({
      totalProcessed: 2,
      confirmed: 1,
      rejected: 1,
      duplicatesIgnored: 1,
      totalRevenue: 28500,
      rejectionsByReason: { OUT_OF_STOCK: 1 },
    });
  });

  it('produces a zero report with hasOrders false when nothing happened', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const result = await buildReport({ windowMinutes: 5, now: '2026-12-13T10:05:00.000Z' });
    expect(result.hasOrders).toBe(false);
    expect(result.report).toMatchObject({ totalProcessed: 0, totalRevenue: 0 });
    expect(result.reportKey).toBe('reports/2026-12-13/report-2026-12-13T10-05-00.000Z.json');
  });

  it('rejects an invalid "now"', async () => {
    await expect(buildReport({ windowMinutes: 5, now: 'yesterday' })).rejects.toThrow(/valid date/);
  });

  it('counts an order finished exactly on the boundary in one report only (half-open window)', async () => {
    // A fake GSI that evaluates the key condition like DynamoDB: date equality, inclusive BETWEEN.
    const rows = [
      {
        processedDate: '2026-12-13',
        processedAt: '2026-12-13T10:04:59.999Z',
        SK: 'META',
        status: 'CONFIRMED',
        totalAmount: 100,
      },
      {
        processedDate: '2026-12-13',
        processedAt: '2026-12-13T10:05:00.000Z',
        SK: 'META',
        status: 'CONFIRMED',
        totalAmount: 200,
      },
      {
        processedDate: '2026-12-13',
        processedAt: '2026-12-13T10:10:00.000Z',
        SK: 'META',
        status: 'CONFIRMED',
        totalAmount: 400,
      },
    ];
    ddbMock
      .on(QueryCommand)
      .callsFake((input: { ExpressionAttributeValues: Record<string, string> }) => {
        const v = input.ExpressionAttributeValues;
        const start = v[':start'] ?? '';
        const last = v[':queryEnd'] ?? '';
        return {
          Items: rows.filter(
            (r) =>
              r.processedDate === v[':date'] && r.processedAt >= start && r.processedAt <= last,
          ),
        };
      });

    const first = await buildReport({ windowMinutes: 5, now: '2026-12-13T10:05:00.000Z' });
    const second = await buildReport({ windowMinutes: 5, now: '2026-12-13T10:10:00.000Z' });

    // 10:04:59.999 -> first; 10:05:00.000 (the boundary) -> second only; 10:10:00.000 -> neither
    // (it belongs to the window that starts at 10:10).
    expect(first.report).toMatchObject({ confirmed: 1, totalRevenue: 100 });
    expect(second.report).toMatchObject({ confirmed: 1, totalRevenue: 200 });
  });
});
