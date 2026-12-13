// Seeds the Customers and Products tables from data/seed/*.json.
//
//   npm run seed             insert missing items only (safe to re-run)
//   npm run seed -- --reset  overwrite every item with the seed values (restores stock and prices)
//
// Table names are read from the CloudFormation stack outputs (STACK_NAME, default orderflow-dev).

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Customer, Product } from '../src/lib/types';
import { createDocumentClient } from '../src/lib/dynamo';
import { formatCents } from './lib/args';
import { seedItems, type SeedResult } from './lib/seed-core';
import { parseCustomers, parseProducts, readJson } from './lib/seed-data';
import { explainAwsError, getStackOutputs, region, requireOutput, stackName } from './lib/stack';

const seedFile = (name: string) => new URL(`../data/seed/${name}`, import.meta.url);

function printResults(table: string, results: SeedResult[], describe: (key: string) => string) {
  console.log(`\n${table}`);
  for (const { key, action } of results)
    console.log(`  ${key.padEnd(10)} ${action.padEnd(26)} ${describe(key)}`);
}

async function main() {
  const reset = process.argv.includes('--reset');
  const customers = parseCustomers(await readJson(seedFile('customers.json')));
  const products = parseProducts(await readJson(seedFile('products.json')));

  const outputs = await getStackOutputs();
  const customersTable = requireOutput(outputs, 'CustomersTableName');
  const productsTable = requireOutput(outputs, 'ProductsTableName');

  console.log(
    `Stack ${stackName()} (${region()}), mode: ${reset ? 'reset (overwrite)' : 'insert missing only'}`,
  );

  const doc = createDocumentClient(new DynamoDBClient({ region: region() }));
  const now = new Date().toISOString();

  const customerResults = await seedItems<Customer>(doc, customersTable, 'customerId', customers, {
    reset,
  });
  const productItems: Product[] = products.map((p) => ({ ...p, updatedAt: now }));
  const productResults = await seedItems<Product>(doc, productsTable, 'productId', productItems, {
    reset,
  });

  const customerById = new Map(customers.map((c) => [c.customerId, c]));
  const productById = new Map(products.map((p) => [p.productId, p]));

  printResults(`Customers -> ${customersTable}`, customerResults, (id) => {
    const c = customerById.get(id);
    return c ? `${c.name} <${c.email}> ${c.status}` : '';
  });
  printResults(`Products -> ${productsTable}`, productResults, (id) => {
    const p = productById.get(id);
    return p
      ? `${p.name}, ${formatCents(p.unitPrice)} (${p.unitPrice} cents), stock ${p.availableQuantity}`
      : '';
  });

  const skipped = [...customerResults, ...productResults].filter((r) =>
    r.action.startsWith('skipped'),
  );
  if (skipped.length > 0) {
    console.log(
      `\n${skipped.length} item(s) already existed and were left unchanged. Use --reset to overwrite them.`,
    );
  }
}

main().catch((error: unknown) => {
  console.error(`Seeding failed: ${explainAwsError(error)}`);
  process.exitCode = 1;
});
