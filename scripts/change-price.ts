// Changes the unit price of one product (used by test T10: a later price change must not alter
// the total of an order that was already confirmed).
//
//   npm run change-price -- <productId> <newPriceCents>     e.g. npm run change-price -- P100 15000

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createDocumentClient } from '../src/lib/dynamo';
import { formatCents, parseChangePriceArgs } from './lib/args';
import { setProductPrice } from './lib/price';
import { explainAwsError, getStackOutputs, region, requireOutput } from './lib/stack';

async function main() {
  const { productId, newPriceCents } = parseChangePriceArgs(process.argv.slice(2));
  const productsTable = requireOutput(await getStackOutputs(), 'ProductsTableName');
  const doc = createDocumentClient(new DynamoDBClient({ region: region() }));

  const old = await setProductPrice(doc, productsTable, productId, newPriceCents);
  console.log(
    `${productId} (${old.name}) in ${productsTable}: ` +
      `${formatCents(old.unitPrice)} (${old.unitPrice}) -> ${formatCents(newPriceCents)} (${newPriceCents}) cents`,
  );
}

main().catch((error: unknown) => {
  console.error(`Price change failed: ${explainAwsError(error)}`);
  process.exitCode = 1;
});
