import { randomUUID } from 'node:crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { OrderTotals } from '../../domain/calculate-total';
import type { Simulation } from '../../domain/order';
import { decidePaymentOutcome } from '../../domain/payment-simulation';
import {
  getDocumentClient,
  isConditionalCheckFailed,
  oldItemFromConditionFailure,
  requireEnv,
} from '../../lib/dynamo';
import {
  PaymentAlreadyFinalizedError,
  PermanentPaymentError,
  TemporaryPaymentError,
} from '../../lib/errors';
import { logger, startInvocation } from '../../lib/logger';
import { orderMetaKey, type Cents, type OrderMeta, type PaymentMethod } from '../../lib/types';

// Step 7: simulated payment, idempotent per orderId (ADR #8, second line of defence).
//  1. Atomically count the attempt and store the amounts - ONLY while payment.status = PENDING.
//     A SUCCEEDED, FAILED or REFUNDED payment can therefore never be charged again.
//  2. Ask the simulator. Temporary failure -> TemporaryPaymentError (Step Functions retries,
//     and the stored attempt counter lets TEMPORARY_FAILURE_ONCE succeed on the 2nd try).

export interface ProcessPaymentInput {
  orderId: string;
  paymentMethod: PaymentMethod;
  totals: OrderTotals;
  simulation?: Simulation;
}

export interface ProcessPaymentOutput {
  orderId: string;
  paymentStatus: 'SUCCEEDED';
  transactionId: string;
  amount: Cents;
  attempts: number;
  /** True when this call found an earlier successful charge and did not charge again. */
  alreadyPaid: boolean;
}

const names = { '#status': 'status', '#payment': 'payment', '#ps': 'status' };

export const handler = async (event: ProcessPaymentInput): Promise<ProcessPaymentOutput> => {
  const { orderId, totals, simulation } = event;
  startInvocation({ orderId });
  const table = requireEnv('ORDERS_TABLE');
  const doc = getDocumentClient();

  let attempts: number;
  try {
    const { Attributes } = await doc.send(
      new UpdateCommand({
        TableName: table,
        Key: orderMetaKey(orderId),
        UpdateExpression:
          'SET #status = :paymentPending, #payment.attempts = #payment.attempts + :one, ' +
          '#payment.amount = :total, subtotal = :subtotal, discount = :discount, ' +
          'deliveryCharge = :deliveryCharge, totalAmount = :total',
        ConditionExpression: 'attribute_exists(orderId) AND #payment.#ps = :pending',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: {
          ':paymentPending': 'PAYMENT_PENDING',
          ':pending': 'PENDING',
          ':one': 1,
          ':total': totals.total,
          ':subtotal': totals.subtotal,
          ':discount': totals.discount,
          ':deliveryCharge': totals.deliveryCharge,
        },
        ReturnValues: 'ALL_NEW',
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
    attempts = (Attributes as OrderMeta).payment?.attempts ?? 1;
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;
    const stored = oldItemFromConditionFailure<OrderMeta>(error);
    const payment = stored?.payment;
    if (payment?.status === 'SUCCEEDED' && payment.transactionId) {
      logger.info('Payment already succeeded, not charging again', { attempts: payment.attempts });
      return {
        orderId,
        paymentStatus: 'SUCCEEDED',
        transactionId: payment.transactionId,
        amount: payment.amount ?? stored?.totalAmount ?? totals.total,
        attempts: payment.attempts,
        alreadyPaid: true,
      };
    }
    throw new PaymentAlreadyFinalizedError(
      stored
        ? `Payment for ${orderId} is ${payment?.status ?? 'missing'}, it cannot be charged again`
        : `Order ${orderId} is not registered`,
      { cause: error },
    );
  }

  const outcome = decidePaymentOutcome(simulation?.payment, attempts);
  logger.info('Payment attempt', { attempt: attempts, outcome, amount: totals.total });

  if (outcome === 'TEMPORARY_FAILURE') {
    throw new TemporaryPaymentError(`Payment provider unavailable (attempt ${attempts})`);
  }

  if (outcome === 'PERMANENT_FAILURE') {
    await doc.send(
      new UpdateCommand({
        TableName: table,
        Key: orderMetaKey(orderId),
        UpdateExpression: 'SET #payment.#ps = :failed',
        ConditionExpression: '#payment.#ps = :pending',
        ExpressionAttributeNames: { '#payment': 'payment', '#ps': 'status' },
        ExpressionAttributeValues: { ':failed': 'FAILED', ':pending': 'PENDING' },
      }),
    );
    throw new PermanentPaymentError(`Payment declined for ${orderId} (attempt ${attempts})`);
  }

  const transactionId = `TXN-${randomUUID()}`;
  await doc.send(
    new UpdateCommand({
      TableName: table,
      Key: orderMetaKey(orderId),
      UpdateExpression:
        'SET #status = :paid, #payment.#ps = :succeeded, #payment.transactionId = :txn, #payment.paidAt = :now',
      ConditionExpression: '#payment.#ps = :pending',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: {
        ':paid': 'PAID',
        ':succeeded': 'SUCCEEDED',
        ':pending': 'PENDING',
        ':txn': transactionId,
        ':now': new Date().toISOString(),
      },
    }),
  );
  logger.info('Payment succeeded', { transactionId, attempt: attempts });
  return {
    orderId,
    paymentStatus: 'SUCCEEDED',
    transactionId,
    amount: totals.total,
    attempts,
    alreadyPaid: false,
  };
};
