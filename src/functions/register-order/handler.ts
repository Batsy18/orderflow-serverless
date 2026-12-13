import { randomUUID } from 'node:crypto';
import type { OrderInput } from '../../domain/order';
import {
  getDocumentClient,
  isConditionalCheckFailed,
  oldItemFromConditionFailure,
  putItem,
  requireEnv,
} from '../../lib/dynamo';
import { logger, startInvocation } from '../../lib/logger';
import {
  duplicateEventKey,
  META_SK,
  processedFields,
  type DuplicateEvent,
  type OrderMeta,
  type OrderStatus,
} from '../../lib/types';

// Step 3: idempotency gate. The first execution for an orderId creates the META item;
// every later one finds it and is marked as a duplicate (Varsayımlar #7, ADR #8).

export interface RegisterOrderInput {
  order: OrderInput;
  sourceKey: string;
  executionArn?: string;
  /** Step Functions execution name: unique per execution, used in the DUP# sort key. */
  executionName?: string;
}

export type RegisterOrderOutput =
  | { isDuplicate: false; orderId: string; receivedAt: string }
  | {
      isDuplicate: true;
      orderId: string;
      receivedAt: string;
      existingStatus: OrderStatus | undefined;
      duplicateEventSK: string;
    };

export const handler = async (event: RegisterOrderInput): Promise<RegisterOrderOutput> => {
  const { order, sourceKey, executionArn } = event;
  startInvocation({ orderId: order.orderId, sourceKey });
  const table = requireEnv('ORDERS_TABLE');
  const doc = getDocumentClient();
  const receivedAt = new Date().toISOString();

  const meta: OrderMeta = {
    orderId: order.orderId,
    SK: META_SK,
    customerId: order.customerId,
    status: 'PROCESSING',
    deliveryType: order.deliveryType,
    paymentMethod: order.paymentMethod,
    payment: { status: 'PENDING', attempts: 0 },
    sourceKey,
    receivedAt,
    executionArn,
  };

  try {
    // Conditional write: succeeds only if no item with this orderId exists yet. The check and
    // the write are one atomic step, so two concurrent executions cannot both register it.
    await putItem(doc, table, meta, {
      ConditionExpression: 'attribute_not_exists(orderId)',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    });
    logger.info('Order registered', { status: meta.status });
    return { isDuplicate: false, orderId: order.orderId, receivedAt };
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;

    const existing = oldItemFromConditionFailure<OrderMeta>(error);
    const key = duplicateEventKey(order.orderId, receivedAt, event.executionName ?? randomUUID());
    const duplicate: DuplicateEvent = {
      ...key,
      status: 'DUPLICATE_IGNORED',
      existingStatus: existing?.status,
      sourceKey,
      receivedAt,
      ...processedFields(new Date()),
      executionArn,
    };
    // A separate event row: the original META item is never modified.
    await putItem(doc, table, duplicate);
    logger.info('Duplicate order ignored', { existingStatus: existing?.status, sk: key.SK });
    return {
      isDuplicate: true,
      orderId: order.orderId,
      receivedAt,
      existingStatus: existing?.status,
      duplicateEventSK: key.SK,
    };
  }
};
