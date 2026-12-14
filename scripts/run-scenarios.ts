// Runs every required scenario against the deployed stack and writes docs/test-results.md.
//
//   npm run scenarios              refuses to run if a scenario's order already exists
//   npm run scenarios -- --clean   first deletes every item of the Orders table (the table stays)
//                                  and resets customers/products to the seed data
//   npm run scenarios -- --render-only
//                                  no AWS access: rebuilds docs/test-results.md from
//                                  docs/test-results.json (keeps the T11 section)
//
// Scenarios run one after the other in a fixed order (scripts/lib/scenarios.ts); the run stops at
// the first FAIL. T11 (scheduled reports) is checked separately: npm run check-reports.
// Writes to AWS: S3 uploads under orders/incoming/, a temporary price change (restored), and with
// --clean the Orders items + seed reset. The AWS profile comes from AWS_PROFILE.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DescribeExecutionCommand,
  GetExecutionHistoryCommand,
  ListExecutionsCommand,
  SFNClient,
  type HistoryEvent,
} from '@aws-sdk/client-sfn';
import {
  BatchWriteCommand,
  GetCommand,
  QueryCommand,
  ScanCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { createDocumentClient } from '../src/lib/dynamo';
import {
  INCOMING_PREFIX,
  orderItemKey,
  orderMetaKey,
  productKey,
  type Customer,
  type OrderItem,
  type OrderMeta,
  type Product,
} from '../src/lib/types';
import { setProductPrice } from './lib/price';
import {
  countTaskAttempts,
  E03_FILES,
  E03_ORDERS,
  FILE_SCENARIOS,
  judge,
  judgeE03,
  judgeT10,
  refreshActual,
  renderResults,
  type FileScenario,
  type Observation,
  type RunResults,
  type ScenarioResult,
  type Stock,
} from './lib/scenarios';
import { seedItems } from './lib/seed-core';
import { parseCustomers, parseProducts, readJson } from './lib/seed-data';
import { explainAwsError, getStackOutputs, region, requireOutput, stackName } from './lib/stack';

const FIND_TIMEOUT_MS = 120_000;
const FINISH_TIMEOUT_MS = 180_000;
const POLL_MS = 2_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const repoFile = (path: string) => new URL(`../${path}`, import.meta.url);
const nameOf = (executionArn: string) => executionArn.split(':').at(-1) ?? executionArn;

interface Context {
  doc: DynamoDBDocumentClient;
  s3: S3Client;
  sfn: SFNClient;
  ordersTable: string;
  productsTable: string;
  customersTable: string;
  bucket: string;
  stateMachineArn: string;
}

// ---------------------------------------------------------------------------
// Preparation
// ---------------------------------------------------------------------------

/** Deletes every item of the Orders table (test data only; the table itself stays). */
async function cleanOrders(ctx: Context): Promise<number> {
  let deleted = 0;
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ctx.doc.send(
      new ScanCommand({
        TableName: ctx.ordersTable,
        ProjectionExpression: 'orderId, SK',
        ExclusiveStartKey: startKey,
      }),
    );
    const keys = (page.Items ?? []) as { orderId: string; SK: string }[];
    for (let i = 0; i < keys.length; i += 25) {
      let requests = keys
        .slice(i, i + 25)
        .map((k) => ({ DeleteRequest: { Key: { orderId: k.orderId, SK: k.SK } } }));
      while (requests.length > 0) {
        const result = await ctx.doc.send(
          new BatchWriteCommand({ RequestItems: { [ctx.ordersTable]: requests } }),
        );
        requests = (result.UnprocessedItems?.[ctx.ordersTable] ?? []) as typeof requests;
        if (requests.length > 0) await sleep(500);
      }
    }
    deleted += keys.length;
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return deleted;
}

async function resetSeed(ctx: Context): Promise<void> {
  const customers = parseCustomers(await readJson(repoFile('data/seed/customers.json')));
  const products = parseProducts(await readJson(repoFile('data/seed/products.json')));
  const now = new Date().toISOString();
  await seedItems<Customer>(ctx.doc, ctx.customersTable, 'customerId', customers, { reset: true });
  await seedItems<Product>(
    ctx.doc,
    ctx.productsTable,
    'productId',
    products.map((p) => ({ ...p, updatedAt: now })),
    { reset: true },
  );
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function readStock(ctx: Context, products: readonly string[]): Promise<Stock> {
  const stock: Stock = {};
  for (const id of products) {
    const { Item } = await ctx.doc.send(
      new GetCommand({ TableName: ctx.productsTable, Key: productKey(id), ConsistentRead: true }),
    );
    stock[id] = (Item as Product | undefined)?.availableQuantity ?? NaN;
  }
  return stock;
}

async function readPrice(ctx: Context, productId: string): Promise<number> {
  const { Item } = await ctx.doc.send(
    new GetCommand({
      TableName: ctx.productsTable,
      Key: productKey(productId),
      ConsistentRead: true,
    }),
  );
  return (Item as Product | undefined)?.unitPrice ?? NaN;
}

async function readMeta(ctx: Context, orderId: string): Promise<OrderMeta | undefined> {
  const { Item } = await ctx.doc.send(
    new GetCommand({
      TableName: ctx.ordersTable,
      Key: orderMetaKey(orderId),
      ConsistentRead: true,
    }),
  );
  return Item as OrderMeta | undefined;
}

async function queryPrefix(ctx: Context, orderId: string, prefix: string) {
  const { Items } = await ctx.doc.send(
    new QueryCommand({
      TableName: ctx.ordersTable,
      KeyConditionExpression: 'orderId = :id AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':id': orderId, ':prefix': prefix },
      ConsistentRead: true,
    }),
  );
  return Items ?? [];
}

// ---------------------------------------------------------------------------
// Upload and follow one execution
// ---------------------------------------------------------------------------

async function upload(ctx: Context, file: string): Promise<string> {
  const key = `${INCOMING_PREFIX}${file}`;
  await ctx.s3.send(
    new PutObjectCommand({
      Bucket: ctx.bucket,
      Key: key,
      Body: await readFile(repoFile(`test-orders/${file}`)),
      ContentType: 'application/json',
    }),
  );
  return key;
}

/** The execution EventBridge started for this key: input.key matches, started after `since`. */
async function findExecution(ctx: Context, key: string, since: Date): Promise<string> {
  const checked = new Set<string>();
  const deadline = Date.now() + FIND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { executions = [] } = await ctx.sfn.send(
      new ListExecutionsCommand({ stateMachineArn: ctx.stateMachineArn, maxResults: 25 }),
    );
    for (const e of executions) {
      if (!e.executionArn || checked.has(e.executionArn)) continue;
      if (!e.startDate || e.startDate.getTime() < since.getTime() - 5_000) continue;
      checked.add(e.executionArn);
      const { input } = await ctx.sfn.send(
        new DescribeExecutionCommand({ executionArn: e.executionArn }),
      );
      if ((JSON.parse(input ?? '{}') as { key?: string }).key === key) return e.executionArn;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`No execution started for ${key} within ${FIND_TIMEOUT_MS / 1000} s`);
}

async function waitForExecution(ctx: Context, executionArn: string): Promise<string> {
  const deadline = Date.now() + FINISH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { status } = await ctx.sfn.send(new DescribeExecutionCommand({ executionArn }));
    if (status && status !== 'RUNNING') return status;
    await sleep(POLL_MS);
  }
  throw new Error(`${nameOf(executionArn)} still RUNNING after ${FINISH_TIMEOUT_MS / 1000} s`);
}

async function history(ctx: Context, executionArn: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  let nextToken: string | undefined;
  do {
    const page = await ctx.sfn.send(
      new GetExecutionHistoryCommand({ executionArn, maxResults: 1000, nextToken }),
    );
    events.push(...(page.events ?? []));
    nextToken = page.nextToken;
  } while (nextToken);
  return events;
}

interface Pending {
  file: string;
  recordId: string;
  products: string[];
  stockBefore: Stock;
  metaBefore?: OrderMeta;
  dupRowsBefore: number;
  key: string;
  uploadedAt: Date;
}

async function before(ctx: Context, file: string, recordId: string, products: string[]) {
  return {
    file,
    recordId,
    products,
    stockBefore: await readStock(ctx, products),
    metaBefore: await readMeta(ctx, recordId),
    dupRowsBefore: (await queryPrefix(ctx, recordId, 'DUP#')).length,
  };
}

async function observe(ctx: Context, p: Pending): Promise<Observation> {
  const executionArn = await findExecution(ctx, p.key, p.uploadedAt);
  const executionStatus = await waitForExecution(ctx, executionArn);
  const events = await history(ctx, executionArn);
  return {
    file: p.file,
    executionName: nameOf(executionArn),
    executionStatus,
    metaBefore: p.metaBefore,
    meta: await readMeta(ctx, p.recordId),
    items: (await queryPrefix(ctx, p.recordId, 'ITEM#')) as OrderItem[],
    dupRowsBefore: p.dupRowsBefore,
    dupRowsAfter: (await queryPrefix(ctx, p.recordId, 'DUP#')).length,
    stockBefore: p.stockBefore,
    stockAfter: await readStock(ctx, p.products),
    paymentTaskAttempts: countTaskAttempts(events, 'Process Payment'),
  };
}

async function runFile(ctx: Context, s: FileScenario): Promise<ScenarioResult> {
  const prepared = await before(ctx, s.file, s.recordId, s.products);
  const uploadedAt = new Date();
  const key = await upload(ctx, s.file);
  return judge(s, await observe(ctx, { ...prepared, key, uploadedAt }));
}

// ---------------------------------------------------------------------------
// T10 and E03
// ---------------------------------------------------------------------------

async function runT10(ctx: Context): Promise<ScenarioResult> {
  const original = await readPrice(ctx, 'P100');
  let priceDuringTest: number;
  let item: OrderItem | undefined;
  let meta: OrderMeta | undefined;
  try {
    await setProductPrice(ctx.doc, ctx.productsTable, 'P100', 15_000);
    priceDuringTest = await readPrice(ctx, 'P100');
    const { Item } = await ctx.doc.send(
      new GetCommand({
        TableName: ctx.ordersTable,
        Key: orderItemKey('ORD-1001', 'P100'),
        ConsistentRead: true,
      }),
    );
    item = Item as OrderItem | undefined;
    meta = await readMeta(ctx, 'ORD-1001');
  } finally {
    // Always put the price back, even if a read above failed.
    await setProductPrice(ctx.doc, ctx.productsTable, 'P100', original);
  }
  return judgeT10({
    priceBefore: original,
    priceDuringTest,
    priceRestored: await readPrice(ctx, 'P100'),
    item,
    meta,
  });
}

async function runE03(ctx: Context): Promise<ScenarioResult> {
  const [fileA, fileB] = E03_FILES;
  const [orderA, orderB] = E03_ORDERS;
  const a = await before(ctx, fileA, orderA, ['P300']);
  const b = await before(ctx, fileB, orderB, ['P300']);
  const uploadedAt = new Date();
  // Both uploads at the same moment: the two executions race for the last unit of P300.
  const [keyA, keyB] = await Promise.all([upload(ctx, fileA), upload(ctx, fileB)]);
  const [obsA, obsB] = await Promise.all([
    observe(ctx, { ...a, key: keyA, uploadedAt }),
    observe(ctx, { ...b, key: keyB, uploadedAt }),
  ]);
  // Stock after both finished (each observation read it when its own execution ended).
  const finalStock = await readStock(ctx, ['P300']);
  return judgeE03({ ...obsA, stockAfter: finalStock }, { ...obsB, stockAfter: finalStock });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function lastProcessedAt(ctx: Context): Promise<string | undefined> {
  let latest: string | undefined;
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ctx.doc.send(
      new ScanCommand({
        TableName: ctx.ordersTable,
        ProjectionExpression: 'processedAt',
        ExclusiveStartKey: startKey,
      }),
    );
    for (const { processedAt } of (page.Items ?? []) as { processedAt?: string }[]) {
      if (processedAt && (!latest || processedAt > latest)) latest = processedAt;
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return latest;
}

async function save(run: RunResults) {
  await mkdir(repoFile('docs/'), { recursive: true });
  await writeFile(repoFile('docs/test-results.json'), `${JSON.stringify(run, null, 2)}\n`);
  await writeFile(repoFile('docs/test-results.md'), renderResults(run));
}

/** Rebuilds the Markdown from the saved results, without any AWS call. */
async function renderOnly() {
  const run = JSON.parse(await readFile(repoFile('docs/test-results.json'), 'utf8')) as RunResults;
  await save({ ...run, results: run.results.map(refreshActual) });
  console.log('Rebuilt docs/test-results.md from docs/test-results.json (no AWS calls).');
}

async function main() {
  if (process.argv.includes('--render-only')) return renderOnly();
  const clean = process.argv.includes('--clean');
  const outputs = await getStackOutputs();
  const ctx: Context = {
    doc: createDocumentClient(new DynamoDBClient({ region: region() })),
    s3: new S3Client({ region: region() }),
    sfn: new SFNClient({ region: region() }),
    ordersTable: requireOutput(outputs, 'OrdersTableName'),
    productsTable: requireOutput(outputs, 'ProductsTableName'),
    customersTable: requireOutput(outputs, 'CustomersTableName'),
    bucket: requireOutput(outputs, 'DataBucketName'),
    stateMachineArn: requireOutput(outputs, 'OrderProcessingStateMachineArn'),
  };

  if (clean) {
    console.log(`Deleted ${await cleanOrders(ctx)} item(s) from the Orders table.`);
    await resetSeed(ctx);
    console.log('Customers and products reset to the seed data.');
  } else {
    const ids = [...FILE_SCENARIOS.map((s) => s.recordId), ...E03_ORDERS];
    for (const id of new Set(ids)) {
      if (await readMeta(ctx, id)) {
        throw new Error(`${id} already exists. Re-run with --clean to start from the seed data.`);
      }
    }
  }

  const run: RunResults = {
    stack: stackName(),
    region: region(),
    cleaned: clean,
    runStartedAt: new Date().toISOString(),
    runFinishedAt: '',
    results: [],
    stoppedEarly: false,
  };

  const steps: { id: string; run: () => Promise<ScenarioResult> }[] = [
    ...FILE_SCENARIOS.map((s) => ({ id: s.id, run: () => runFile(ctx, s) })),
    { id: 'T10', run: () => runT10(ctx) },
    { id: 'E03', run: () => runE03(ctx) },
  ];
  for (const step of steps) {
    process.stdout.write(`${step.id} ... `);
    let result: ScenarioResult;
    try {
      result = await step.run();
    } catch (error) {
      result = {
        id: step.id,
        title: 'runner error',
        files: [],
        expected: '-',
        actual: explainAwsError(error),
        pass: false,
        executions: [],
        note: 'The runner could not finish this scenario.',
        failedChecks: [explainAwsError(error)],
      };
    }
    run.results.push(result);
    console.log(result.pass ? 'PASS' : 'FAIL');
    console.log(`    ${result.actual}`);
    for (const f of result.failedChecks) console.log(`    ! ${f}`);
    if (!result.pass) {
      run.stoppedEarly = step !== steps.at(-1);
      break;
    }
  }

  run.runFinishedAt = new Date().toISOString();
  run.lastProcessedAt = await lastProcessedAt(ctx);
  await save(run);
  const passed = run.results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${run.results.length} passed. Written: docs/test-results.md`);
  if (passed !== run.results.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`Scenario run failed: ${explainAwsError(error)}`);
  process.exitCode = 1;
});
