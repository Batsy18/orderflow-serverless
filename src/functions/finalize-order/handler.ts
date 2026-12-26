import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { getDocumentClient, requireEnv } from '../../lib/dynamo';
import { InventoryConflictError, TransactionConflictError } from '../../lib/errors';
import { logger, startInvocation } from '../../lib/logger';
import {
  orderItemKey,
  orderMetaKey,
  processedFields,
  productKey,
  type Cents,
  type OrderItem,
  type OrderMeta,
} from '../../lib/types';

// Step 8: confirm the paid order in ONE DynamoDB transaction (TransactWriteItems, ADR #7):
//   [0]       META: status PAID -> CONFIRMED            (condition: status = PAID)
//   then, per line:
//   [2i + 1]  Products: availableQuantity -= quantity   (condition: availableQuantity >= quantity)
//   [2i + 2]  Orders: ITEM#<productId> with unitPriceAtPurchase and lineTotal
// All-or-nothing: if any condition is false, nothing is written. 2n + 1 <= 100 actions, which is
// why validation allows at most 49 lines.

export interface FinalizeLine {
  productId: string;
  productName: string;
  quantity: number;
  unitPriceCents: Cents;
}

export interface FinalizeOrderInput {
  orderId: string;
  items: FinalizeLine[];
}

export interface FinalizeOrderOutput {
  orderId: string;
  status: 'CONFIRMED';
  processedAt: string;
  /** True when a retry found the order already confirmed by an earlier attempt. */
  alreadyConfirmed: boolean;
}

const META_INDEX = 0;
const stockIndex = (line: number) => 2 * line + 1;

export const handler = async (event: FinalizeOrderInput): Promise<FinalizeOrderOutput> => {
  const { orderId, items } = event;
  startInvocation({ orderId });
  const ordersTable = requireEnv('ORDERS_TABLE');
  const productsTable = requireEnv('PRODUCTS_TABLE');
  const now = new Date();
  const processed = processedFields(now);

  const transactItems: NonNullable<TransactWriteCommand['input']['TransactItems']> = [
    {
      Update: {
        TableName: ordersTable,
        Key: orderMetaKey(orderId),
        UpdateExpression: 'SET #status = :confirmed, processedAt = :at, processedDate = :date',
        ConditionExpression: '#status = :paid',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':confirmed': 'CONFIRMED',
          ':paid': 'PAID',
          ':at': processed.processedAt,
          ':date': processed.processedDate,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      },
    },
  ];
  for (const line of items) {
    transactItems.push({
      Update: {
        TableName: productsTable,
        Key: productKey(line.productId),
        UpdateExpression: 'SET availableQuantity = availableQuantity - :qty, updatedAt = :at',
        ConditionExpression: 'attribute_exists(productId) AND availableQuantity >= :qty',
        ExpressionAttributeValues: { ':qty': line.quantity, ':at': processed.processedAt },
      },
    });
    const item: OrderItem = {
      ...orderItemKey(orderId, line.productId),
      productId: line.productId,
      productName: line.productName,
      quantity: line.quantity,
      unitPriceAtPurchase: line.unitPriceCents,
      lineTotal: line.unitPriceCents * line.quantity,
    };
    transactItems.push({ Put: { TableName: ordersTable, Item: item } });
  }

  try {
    await getDocumentClient().send(new TransactWriteCommand({ TransactItems: transactItems }));
  } catch (error) {
    if (!(error instanceof TransactionCanceledException)) throw error;
    const reasons = error.CancellationReasons ?? [];

    // 1. META first: a retry of an order that is already CONFIRMED is a success, not a conflict.
    const metaReason = reasons[META_INDEX];
    if (metaReason?.Code === 'ConditionalCheckFailed') {
      const stored = metaReason.Item ? (unmarshall(metaReason.Item) as OrderMeta) : undefined;
      if (stored?.status === 'CONFIRMED') {
        logger.info('Order was already confirmed, returning the earlier result');
        return {
          orderId,
          status: 'CONFIRMED',
          processedAt: stored.processedAt ?? processed.processedAt,
          alreadyConfirmed: true,
        };
      }
      throw new Error(
        `Order ${orderId} cannot be confirmed: status is ${stored?.status ?? 'missing'}, expected PAID`,
        { cause: error },
      );
    }

    // 2. Then the stock rows: someone else bought the last units after our availability check.
    const outOfStock = items
      .filter((_, i) => reasons[stockIndex(i)]?.Code === 'ConditionalCheckFailed')
      .map((line) => line.productId);
    if (outOfStock.length > 0) {
      logger.warn('Stock changed before commit', { outOfStock });
      throw new InventoryConflictError(`Not enough stock at commit for ${outOfStock.join(', ')}`, {
        cause: error,
      });
    }

    // 3. A concurrent transaction touched one of our items: nothing was written, so this is safe
    //    to retry. The state machine retries TransactionConflictError with jitter, then refunds.
    const conflicted = reasons.some((reason) => reason?.Code === 'TransactionConflict');
    if (conflicted) {
      logger.warn('Commit transaction conflicted with a concurrent write');
      throw new TransactionConflictError(
        `Commit transaction for ${orderId} conflicted with a concurrent write`,
        { cause: error },
      );
    }

    // 4. Anything else (e.g. ThrottlingError) is rethrown as is.
    throw error;
  }

  logger.info('Order confirmed', { lines: items.length, processedAt: processed.processedAt });
  return {
    orderId,
    status: 'CONFIRMED',
    processedAt: processed.processedAt,
    alreadyConfirmed: false,
  };
};
