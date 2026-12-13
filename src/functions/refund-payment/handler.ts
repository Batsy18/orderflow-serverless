import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  getDocumentClient,
  isConditionalCheckFailed,
  oldItemFromConditionFailure,
  requireEnv,
} from '../../lib/dynamo';
import { logger, startInvocation } from '../../lib/logger';
import { orderMetaKey, type OrderMeta } from '../../lib/types';

// Step 9: compensation (saga). Runs when the order was paid but could not be confirmed because
// the stock ran out at commit time. Simulated refund: marks the payment REFUNDED.
// Idempotent: a second call for an already refunded order returns the same result.

export interface RefundPaymentInput {
  orderId: string;
}

export interface RefundPaymentOutput {
  orderId: string;
  paymentStatus: 'REFUNDED';
  refundedAt: string;
  alreadyRefunded: boolean;
}

export const handler = async (event: RefundPaymentInput): Promise<RefundPaymentOutput> => {
  const { orderId } = event;
  startInvocation({ orderId });
  const refundedAt = new Date().toISOString();

  try {
    await getDocumentClient().send(
      new UpdateCommand({
        TableName: requireEnv('ORDERS_TABLE'),
        Key: orderMetaKey(orderId),
        UpdateExpression:
          'SET #status = :refunded, #payment.#ps = :refunded, #payment.refundedAt = :at',
        // Only a successful charge can be refunded, and only once.
        ConditionExpression: '#payment.#ps = :succeeded',
        ExpressionAttributeNames: { '#status': 'status', '#payment': 'payment', '#ps': 'status' },
        ExpressionAttributeValues: {
          ':refunded': 'REFUNDED',
          ':succeeded': 'SUCCEEDED',
          ':at': refundedAt,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;
    const stored = oldItemFromConditionFailure<OrderMeta>(error);
    if (stored?.payment?.status === 'REFUNDED') {
      logger.info('Payment was already refunded');
      return {
        orderId,
        paymentStatus: 'REFUNDED',
        refundedAt: stored.payment.refundedAt ?? refundedAt,
        alreadyRefunded: true,
      };
    }
    throw new Error(
      `Cannot refund ${orderId}: payment is ${stored?.payment?.status ?? 'missing'}, expected SUCCEEDED`,
      { cause: error },
    );
  }

  logger.info('Payment refunded', { refundedAt });
  return { orderId, paymentStatus: 'REFUNDED', refundedAt, alreadyRefunded: false };
};
