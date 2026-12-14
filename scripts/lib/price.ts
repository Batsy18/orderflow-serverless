import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { productKey, type Cents, type Product } from '../../src/lib/types';

/** Sets an existing product's unit price; returns the product as it was before. */
export async function setProductPrice(
  doc: DynamoDBDocumentClient,
  productsTable: string,
  productId: string,
  newPriceCents: Cents,
): Promise<Product> {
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
    return Attributes as Product;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      throw new Error(`Product ${productId} does not exist in ${productsTable}`, { cause: error });
    }
    throw error;
  }
}
