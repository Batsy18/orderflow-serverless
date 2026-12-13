import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  getDocumentClient,
  isConditionalCheckFailed,
  oldItemFromConditionFailure,
  putItem,
  requireEnv,
} from '../../lib/dynamo';
import { logger, startInvocation } from '../../lib/logger';
import {
  invalidOrderId,
  META_SK,
  orderMetaKey,
  processedFields,
  type OrderMeta,
  type RejectionReason,
} from '../../lib/types';

// Step 11: record a business-rule rejection as a final state (status REJECTED + reason).
// - Before registration (bad file / invalid order): a new item under INVALID#<file key>, so a
//   broken file can never overwrite a real order, even if it carries that order's orderId.
// - After registration: update the order's META item, unless it is already CONFIRMED.
// processedAt/processedDate put the rejection into the report index.

export interface RecordRejectionInput {
  /** false for rejections that happen before register-order (no META item exists yet). */
  registered: boolean;
  sourceKey: string;
  reason: RejectionReason;
  /** The orderId written in the file, if any (may be missing or malformed when not registered). */
  orderId?: unknown;
  details?: string[];
  /** Step Functions execution that processed the file, stored on INVALID# records. */
  executionArn?: string;
}

export interface RecordRejectionOutput {
  /** The partition key the rejection was stored under. */
  orderId: string;
  status: 'REJECTED';
  reason: RejectionReason;
}

export const handler = async (event: RecordRejectionInput): Promise<RecordRejectionOutput> => {
  const { registered, sourceKey, reason, details } = event;
  const submittedOrderId = typeof event.orderId === 'string' ? event.orderId : undefined;
  startInvocation({ orderId: submittedOrderId, sourceKey, reason });
  const table = requireEnv('ORDERS_TABLE');
  const doc = getDocumentClient();
  const now = new Date();
  const processed = processedFields(now);

  if (!registered) {
    const record: OrderMeta = {
      orderId: invalidOrderId(sourceKey),
      SK: META_SK,
      submittedOrderId,
      status: 'REJECTED',
      rejectionReason: reason,
      rejectionDetails: details,
      sourceKey,
      receivedAt: now.toISOString(),
      ...processed,
      executionArn: event.executionArn,
    };
    await putItem(doc, table, record);
    logger.info('Rejected before registration', { key: record.orderId, details });
    return { orderId: record.orderId, status: 'REJECTED', reason };
  }

  if (!submittedOrderId) throw new Error('A registered rejection needs the orderId');
  try {
    await doc.send(
      new UpdateCommand({
        TableName: table,
        Key: orderMetaKey(submittedOrderId),
        UpdateExpression:
          'SET #status = :rejected, rejectionReason = :reason, rejectionDetails = :details, ' +
          'processedAt = :at, processedDate = :date',
        // A confirmed order is never turned into a rejection.
        ConditionExpression: 'attribute_exists(orderId) AND #status <> :confirmed',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':rejected': 'REJECTED',
          ':reason': reason,
          ':details': details ?? [],
          ':confirmed': 'CONFIRMED',
          ':at': processed.processedAt,
          ':date': processed.processedDate,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;
    const stored = oldItemFromConditionFailure<OrderMeta>(error);
    throw new Error(
      stored
        ? `Order ${submittedOrderId} is ${stored.status} and cannot be rejected`
        : `Order ${submittedOrderId} is not registered`,
      { cause: error },
    );
  }

  logger.info('Order rejected', { details });
  return { orderId: submittedOrderId, status: 'REJECTED', reason };
};
