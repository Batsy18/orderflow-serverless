import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { createDocumentClient } from '../../src/lib/dynamo';
import { seedItems } from '../../scripts/lib/seed-core';
import { parseCustomers, parseProducts, readJson } from '../../scripts/lib/seed-data';

const ddbMock = mockClient(DynamoDBDocumentClient);
const seedFile = (name: string) => new URL(`../../data/seed/${name}`, import.meta.url);

describe('seed data files', () => {
  it('contain the customers from the test-data plan', async () => {
    const customers = parseCustomers(await readJson(seedFile('customers.json')));
    expect(customers.map((c) => [c.customerId, c.status])).toEqual([
      ['CUST-101', 'ACTIVE'],
      ['CUST-102', 'ACTIVE'],
      ['CUST-666', 'BLOCKED'],
    ]);
  });

  it('contain the products with prices in integer cents', async () => {
    const products = parseProducts(await readJson(seedFile('products.json')));
    expect(products.map((p) => [p.productId, p.unitPrice, p.availableQuantity])).toEqual([
      ['P100', 12000, 50],
      ['P200', 30000, 20],
      ['P300', 4500, 1],
      ['P400', 60000, 10],
    ]);
  });

  it('reject a price that is not whole cents', () => {
    const bad = [{ productId: 'P1', name: 'x', unitPrice: 120.5, availableQuantity: 1 }];
    expect(() => parseProducts(bad)).toThrow(/unitPrice/);
  });

  it('reject an unknown customer status', () => {
    const bad = [{ customerId: 'C', name: 'x', email: 'x@example.com', status: 'GOLD' }];
    expect(() => parseCustomers(bad)).toThrow(/status/);
  });
});

describe('seedItems', () => {
  beforeEach(() => ddbMock.reset());
  const items = [{ id: 'A' }, { id: 'B' }];

  it('inserts only missing items by default and skips existing ones', async () => {
    ddbMock
      .on(PutCommand, { Item: { id: 'A' } })
      .resolves({})
      .on(PutCommand, { Item: { id: 'B' } })
      .rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));

    const results = await seedItems(createDocumentClient(), 'T', 'id', items, { reset: false });

    expect(results).toEqual([
      { key: 'A', action: 'created' },
      { key: 'B', action: 'skipped (already exists)' },
    ]);
    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input).toMatchObject({
      ConditionExpression: 'attribute_not_exists(#pk)',
      ExpressionAttributeNames: { '#pk': 'id' },
    });
  });

  it('overwrites unconditionally with reset', async () => {
    ddbMock.on(PutCommand).resolves({});

    const results = await seedItems(createDocumentClient(), 'T', 'id', items, { reset: true });

    expect(results.map((r) => r.action)).toEqual(['overwritten', 'overwritten']);
    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input.ConditionExpression).toBeUndefined();
  });

  it('rethrows errors that are not a failed condition', async () => {
    ddbMock.on(PutCommand).rejects(new Error('throttled'));
    await expect(
      seedItems(createDocumentClient(), 'T', 'id', items, { reset: false }),
    ).rejects.toThrow('throttled');
  });
});
