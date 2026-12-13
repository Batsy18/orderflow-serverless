import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Simulation } from '../../domain/order';
import { getDocumentClient, requireEnv } from '../../lib/dynamo';
import { NotificationError } from '../../lib/errors';
import { logger, startInvocation } from '../../lib/logger';
import { orderMetaKey } from '../../lib/types';

// Step 10: simulated customer notification, after the order is CONFIRMED. It is a separate
// state after payment, so retrying it can never charge the customer again (Varsayımlar #8).
// If it keeps failing, the state machine records notificationStatus = FAILED directly
// (MarkNotificationFailed, a Step Functions DynamoDB integration) and the order stays CONFIRMED.

export interface SendNotificationInput {
  orderId: string;
  customerId?: string;
  simulation?: Simulation;
}

export interface SendNotificationOutput {
  orderId: string;
  notificationStatus: 'SENT';
  notifiedAt: string;
}

export const handler = async (event: SendNotificationInput): Promise<SendNotificationOutput> => {
  const { orderId, customerId, simulation } = event;
  startInvocation({ orderId, customerId });

  if (simulation?.notification === 'FAIL') {
    logger.warn('Notification provider failed (simulated)');
    throw new NotificationError(`Could not notify the customer of ${orderId}`);
  }

  const notifiedAt = new Date().toISOString();
  await getDocumentClient().send(
    new UpdateCommand({
      TableName: requireEnv('ORDERS_TABLE'),
      Key: orderMetaKey(orderId),
      UpdateExpression: 'SET notificationStatus = :sent, notifiedAt = :at',
      ConditionExpression: '#status = :confirmed',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':sent': 'SENT', ':at': notifiedAt, ':confirmed': 'CONFIRMED' },
    }),
  );
  logger.info('Notification sent (simulated)', { notifiedAt });
  return { orderId, notificationStatus: 'SENT', notifiedAt };
};
