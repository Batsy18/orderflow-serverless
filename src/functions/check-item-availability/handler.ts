import { getDocumentClient, getItem, requireEnv } from '../../lib/dynamo';
import { logger, startInvocation } from '../../lib/logger';
import { productKey, type Cents, type Product } from '../../lib/types';

// Step 4 (one Map iteration per order line): does the product exist and is there enough stock?
// Also snapshots the current price, which becomes unitPriceAtPurchase (Varsayımlar #9).
// This is only a pre-check; the real stock decrement is conditional in finalize-order (ADR #7).

export interface CheckItemInput {
  orderId?: string;
  productId: string;
  quantity: number;
}

export interface CheckItemOutput {
  productId: string;
  quantity: number;
  found: boolean;
  sufficient: boolean;
  availableQuantity?: number;
  unitPriceCents?: Cents;
  productName?: string;
}

export const handler = async (event: CheckItemInput): Promise<CheckItemOutput> => {
  const { orderId, productId, quantity } = event;
  startInvocation({ orderId, productId });

  const product = await getItem<Product>(
    getDocumentClient(),
    requireEnv('PRODUCTS_TABLE'),
    productKey(productId),
  );
  if (!product) {
    logger.info('Product not found');
    return { productId, quantity, found: false, sufficient: false };
  }

  const sufficient = product.availableQuantity >= quantity;
  logger.info('Product checked', {
    quantity,
    availableQuantity: product.availableQuantity,
    sufficient,
  });
  return {
    productId,
    quantity,
    found: true,
    sufficient,
    availableQuantity: product.availableQuantity,
    unitPriceCents: product.unitPrice,
    productName: product.name,
  };
};
