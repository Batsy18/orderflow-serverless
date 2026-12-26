import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
  type CancellationReason,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

/** One mock for every DocumentClient instance (mocks the prototype's send). */
export const ddbMock = mockClient(DynamoDBDocumentClient);

/** What DynamoDB throws for a failed condition; with ALL_OLD it carries the current item. */
export function conditionFailed(currentItem?: Record<string, unknown>) {
  return new ConditionalCheckFailedException({
    message: 'The conditional request failed',
    $metadata: {},
    Item: currentItem ? marshall(currentItem, { removeUndefinedValues: true }) : undefined,
  });
}

export type Reason =
  | 'None'
  | 'ConditionalCheckFailed'
  | 'TransactionConflict'
  | 'ThrottlingError'
  | { failedWith: Record<string, unknown> };

/** A cancelled transaction with one reason per action, in action order. */
export function transactionCancelled(reasons: Reason[]) {
  const CancellationReasons: CancellationReason[] = reasons.map((r) =>
    typeof r === 'string'
      ? { Code: r }
      : { Code: 'ConditionalCheckFailed', Item: marshall(r.failedWith) },
  );
  return new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons,
  });
}
