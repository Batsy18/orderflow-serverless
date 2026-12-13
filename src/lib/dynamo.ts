import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  type PutCommandInput,
} from '@aws-sdk/lib-dynamodb';

// The DocumentClient converts plain JS objects to DynamoDB's typed attribute format
// ({ S: "..." }, { N: "..." }) and back, so the rest of the code only sees normal objects.

export function createDocumentClient(client: DynamoDBClient = new DynamoDBClient({})) {
  return DynamoDBDocumentClient.from(client, {
    // Optional fields that are `undefined` are simply left out instead of failing the call.
    marshallOptions: { removeUndefinedValues: true },
  });
}

let shared: DynamoDBDocumentClient | undefined;

/** One client per Lambda execution environment, reused across warm invocations. */
export function getDocumentClient(): DynamoDBDocumentClient {
  shared ??= createDocumentClient();
  return shared;
}

export interface TableNames {
  customers: string;
  products: string;
  orders: string;
}

/** Table names are injected by template.yaml as environment variables. */
export function tableNamesFromEnv(env: NodeJS.ProcessEnv = process.env): TableNames {
  return {
    customers: requireEnv('CUSTOMERS_TABLE', env),
    products: requireEnv('PRODUCTS_TABLE', env),
    orders: requireEnv('ORDERS_TABLE', env),
  };
}

export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

/** Strongly consistent read of a single item; `undefined` if it does not exist. */
export async function getItem<T extends object>(
  doc: DynamoDBDocumentClient,
  tableName: string,
  key: Record<string, string>,
): Promise<T | undefined> {
  const { Item } = await doc.send(
    new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }),
  );
  return Item as T | undefined;
}

export type PutCondition = Pick<
  PutCommandInput,
  'ConditionExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'
>;

/** Writes the whole item. Pass a condition (e.g. `attribute_not_exists(...)`) to make it conditional. */
export async function putItem<T extends object>(
  doc: DynamoDBDocumentClient,
  tableName: string,
  item: T,
  condition: PutCondition = {},
): Promise<void> {
  await doc.send(
    new PutCommand({ TableName: tableName, Item: item as Record<string, unknown>, ...condition }),
  );
}

/** A conditional write was rejected because its ConditionExpression was false. */
export function isConditionalCheckFailed(error: unknown): boolean {
  return (
    error instanceof ConditionalCheckFailedException ||
    (error instanceof Error && error.name === 'ConditionalCheckFailedException')
  );
}
