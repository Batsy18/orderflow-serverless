// Changes the unit price of one product (used by test T10: a later price change must not alter
// the total of an order that was already confirmed).
//
//   npm run change-price -- <productId> <newPriceCents>     e.g. npm run change-price -- P100 15000

import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createDocumentClient } from '../src/lib/dynamo';
import { productKey, type Product } from '../src/lib/types';
import { formatCents, parseChangePriceArgs } from './lib/args';
import { explainAwsError, getStackOutputs, region, requireOutput } from './lib/stack';

async function main() {
  const { productId, newPriceCents } = parseChangePriceArgs(process.argv.slice(2));
  const productsTable = requireOutput(await getStackOutputs(), 'ProductsTableName');
  const doc = createDocumentClient(new DynamoDBClient({ region: region() }));

  try {
    const { Attributes } = await doc.send(
      new UpdateCommand({
        TableName: productsTable,
        Key: productKey(productId),
        UpdateExpression: 'SET unitPrice = :price, updatedAt = :now',
        // Only update an existing product; never create a half-filled one by accident.
        ConditionExpression: 'attribute_exists(productId)',
        ExpressionAttributeValues: { ':price': newPriceCents, ':now': new Date().toISOString() },
        ReturnValues: 'ALL_OLD',
      }),
    );
    const old = Attributes as Product;
    console.log(
      `${productId} (${old.name}) in ${productsTable}: ` +
        `${formatCents(old.unitPrice)} (${old.unitPrice}) -> ${formatCents(newPriceCents)} (${newPriceCents}) cents`,
    );
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      throw new Error(`Product ${productId} does not exist in ${productsTable}`, { cause: error });
    }
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(`Price change failed: ${explainAwsError(error)}`);
  process.exitCode = 1;
});
