import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isConditionalCheckFailed, putItem } from '../../src/lib/dynamo';

export type SeedAction = 'created' | 'overwritten' | 'skipped (already exists)';

export interface SeedResult {
  key: string;
  action: SeedAction;
}

/**
 * Writes the items idempotently: running it twice leaves the table in the same state.
 * - default: insert only missing items (`attribute_not_exists`), existing items are left untouched,
 *   so stock already consumed by test orders is not reset by accident;
 * - reset: overwrite every item with the seed values (back to the known baseline).
 */
export async function seedItems<T extends object>(
  doc: DynamoDBDocumentClient,
  tableName: string,
  keyAttribute: keyof T & string,
  items: readonly T[],
  options: { reset: boolean },
): Promise<SeedResult[]> {
  const results: SeedResult[] = [];
  for (const item of items) {
    const key = String(item[keyAttribute]);
    if (options.reset) {
      await putItem(doc, tableName, item);
      results.push({ key, action: 'overwritten' });
      continue;
    }
    try {
      await putItem(doc, tableName, item, {
        ConditionExpression: 'attribute_not_exists(#pk)',
        ExpressionAttributeNames: { '#pk': keyAttribute },
      });
      results.push({ key, action: 'created' });
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      results.push({ key, action: 'skipped (already exists)' });
    }
  }
  return results;
}
