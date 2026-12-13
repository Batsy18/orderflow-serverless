import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createDocumentClient,
  getItem,
  isConditionalCheckFailed,
  putItem,
  requireEnv,
  tableNamesFromEnv,
} from '../../src/lib/dynamo';
import type { Product } from '../../src/lib/types';

const ddbMock = mockClient(DynamoDBDocumentClient);

const product: Product = {
  productId: 'P100',
  name: 'Mechanical Keyboard',
  unitPrice: 12000,
  availableQuantity: 50,
  updatedAt: '2026-12-13T00:00:00.000Z',
};

describe('dynamo wrapper', () => {
  beforeEach(() => ddbMock.reset());

  it('getItem does a consistent read and returns the item', async () => {
    ddbMock.on(GetCommand).resolves({ Item: product });
    const doc = createDocumentClient();

    const result = await getItem<Product>(doc, 'Products', { productId: 'P100' });

    expect(result).toEqual(product);
    expect(ddbMock.commandCalls(GetCommand)[0]?.args[0].input).toEqual({
      TableName: 'Products',
      Key: { productId: 'P100' },
      ConsistentRead: true,
    });
  });

  it('getItem returns undefined when the item does not exist', async () => {
    ddbMock.on(GetCommand).resolves({});
    await expect(getItem(createDocumentClient(), 'Products', { productId: 'X' })).resolves.toBe(
      undefined,
    );
  });

  it('putItem forwards the item and an optional condition', async () => {
    ddbMock.on(PutCommand).resolves({});

    await putItem(createDocumentClient(), 'Products', product, {
      ConditionExpression: 'attribute_not_exists(productId)',
    });

    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input).toEqual({
      TableName: 'Products',
      Item: product,
      ConditionExpression: 'attribute_not_exists(productId)',
    });
  });

  it('recognises a failed conditional write', () => {
    const sdkError = new ConditionalCheckFailedException({ message: 'nope', $metadata: {} });
    const plain = Object.assign(new Error('nope'), { name: 'ConditionalCheckFailedException' });

    expect(isConditionalCheckFailed(sdkError)).toBe(true);
    expect(isConditionalCheckFailed(plain)).toBe(true);
    expect(isConditionalCheckFailed(new Error('other'))).toBe(false);
    expect(isConditionalCheckFailed('not an error')).toBe(false);
  });

  it('reads table names from the environment and fails loudly if one is missing', () => {
    const env = { CUSTOMERS_TABLE: 'c', PRODUCTS_TABLE: 'p', ORDERS_TABLE: 'o' };
    expect(tableNamesFromEnv(env)).toEqual({ customers: 'c', products: 'p', orders: 'o' });
    expect(() => requireEnv('ORDERS_TABLE', {})).toThrow(/ORDERS_TABLE/);
  });
});
