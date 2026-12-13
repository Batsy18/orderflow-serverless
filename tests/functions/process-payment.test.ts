import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler } from '../../src/functions/process-payment/handler';
import {
  PaymentAlreadyFinalizedError,
  PermanentPaymentError,
  TemporaryPaymentError,
} from '../../src/lib/errors';
import { conditionFailed, ddbMock } from '../helpers/aws';

const totals = { subtotal: 60000, discount: 6000, deliveryCharge: 0, total: 54000 };
const event = { orderId: 'ORD-1', paymentMethod: 'CREDIT_CARD' as const, totals };

/** The first UpdateItem (count the attempt) returns the order with the new attempt number. */
const attemptRecorded = (attempts: number) =>
  ddbMock
    .on(UpdateCommand, { ReturnValues: 'ALL_NEW' })
    .resolves({ Attributes: { payment: { status: 'PENDING', attempts } } });

const updates = () => ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input);

describe('process-payment', () => {
  beforeEach(() => ddbMock.reset());

  it('charges once: counts the attempt, stores the amounts, then marks the order PAID', async () => {
    attemptRecorded(1);

    const result = await handler(event);

    expect(result).toMatchObject({
      orderId: 'ORD-1',
      paymentStatus: 'SUCCEEDED',
      amount: 54000,
      attempts: 1,
      alreadyPaid: false,
    });
    expect(result.transactionId).toMatch(/^TXN-/);
    const [record, paid] = updates();
    expect(record?.ConditionExpression).toBe(
      'attribute_exists(orderId) AND #payment.#ps = :pending',
    );
    expect(record?.ExpressionAttributeValues).toMatchObject({
      ':pending': 'PENDING',
      ':total': 54000,
      ':discount': 6000,
    });
    expect(paid?.ExpressionAttributeValues).toMatchObject({
      ':paid': 'PAID',
      ':succeeded': 'SUCCEEDED',
    });
  });

  it('TEMPORARY_FAILURE_ONCE: fails on attempt 1 and succeeds on attempt 2', async () => {
    const simulation = { payment: 'TEMPORARY_FAILURE_ONCE' as const };

    attemptRecorded(1);
    const first = await handler({ ...event, simulation }).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(TemporaryPaymentError);
    expect((first as Error).name).toBe('TemporaryPaymentError');
    expect(updates()).toHaveLength(1); // only the attempt counter was written

    ddbMock.reset();
    attemptRecorded(2);
    await expect(handler({ ...event, simulation })).resolves.toMatchObject({
      paymentStatus: 'SUCCEEDED',
      attempts: 2,
    });
  });

  it('PERMANENT_FAILURE: marks the payment FAILED and throws PermanentPaymentError', async () => {
    attemptRecorded(1);

    await expect(
      handler({ ...event, simulation: { payment: 'PERMANENT_FAILURE' } }),
    ).rejects.toThrow(PermanentPaymentError);
    expect(updates()[1]?.ExpressionAttributeValues).toMatchObject({ ':failed': 'FAILED' });
  });

  it('is idempotent: an already SUCCEEDED payment is returned without charging again', async () => {
    ddbMock.on(UpdateCommand).rejects(
      conditionFailed({
        orderId: 'ORD-1',
        SK: 'META',
        status: 'PAID',
        totalAmount: 54000,
        payment: { status: 'SUCCEEDED', attempts: 1, transactionId: 'TXN-old', amount: 54000 },
      }),
    );

    await expect(handler(event)).resolves.toEqual({
      orderId: 'ORD-1',
      paymentStatus: 'SUCCEEDED',
      transactionId: 'TXN-old',
      amount: 54000,
      attempts: 1,
      alreadyPaid: true,
    });
    expect(updates()).toHaveLength(1);
  });

  it.each(['REFUNDED', 'FAILED'])(
    'never charges a %s payment again (non-retryable error)',
    async (status) => {
      ddbMock.on(UpdateCommand).rejects(
        conditionFailed({
          orderId: 'ORD-1',
          SK: 'META',
          status: 'REFUNDED',
          payment: { status, attempts: 1, transactionId: 'TXN-old' },
        }),
      );

      const error = await handler(event).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PaymentAlreadyFinalizedError);
      expect((error as Error).name).toBe('PaymentAlreadyFinalizedError');
      expect((error as Error).message).toContain(status);
      expect(updates()).toHaveLength(1);
    },
  );

  it('rejects an order that was never registered', async () => {
    ddbMock.on(UpdateCommand).rejects(conditionFailed());
    await expect(handler(event)).rejects.toThrow(/not registered/);
  });
});
