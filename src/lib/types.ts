// Shared data-model types for the three DynamoDB tables.
// All money values are integer US cents (e.g. $120.00 -> 12000) to avoid floating-point rounding errors.

/** Integer amount of US cents. */
export type Cents = number;

// ---------- Customers table (PK: customerId) ----------

export type CustomerStatus = 'ACTIVE' | 'BLOCKED';

export interface Customer {
  customerId: string;
  name: string;
  email: string;
  status: CustomerStatus;
}

// ---------- Products table (PK: productId) ----------

export interface Product {
  productId: string;
  name: string;
  unitPrice: Cents;
  availableQuantity: number;
  /** ISO-8601 timestamp of the last price or stock change. */
  updatedAt: string;
}

// ---------- Orders table (PK: orderId, SK: META | ITEM#<productId>) ----------

export const META_SK = 'META';
export const ITEM_SK_PREFIX = 'ITEM#';

export type OrderStatus =
  'PROCESSING' | 'PAYMENT_PENDING' | 'PAID' | 'CONFIRMED' | 'REJECTED' | 'REFUNDED';

export type RejectionReason =
  | 'INVALID'
  | 'UNKNOWN_CUSTOMER'
  | 'CUSTOMER_BLOCKED'
  | 'UNKNOWN_PRODUCT'
  | 'OUT_OF_STOCK'
  | 'PAYMENT_FAILED'
  | 'OUT_OF_STOCK_AT_COMMIT';

export type DeliveryType = 'STANDARD' | 'EXPRESS';
export type PaymentMethod = 'CREDIT_CARD' | 'DEBIT_CARD' | 'WALLET';
export type NotificationStatus = 'SENT' | 'FAILED';

export interface PaymentRecord {
  status: 'SUCCEEDED' | 'FAILED' | 'REFUNDED';
  attempts: number;
  transactionId?: string;
}

/** The order header item (SK = "META"). */
export interface OrderMeta {
  /** `ORD-<digits>`, or `INVALID#<s3-file-name>` for files without a usable orderId. */
  orderId: string;
  SK: typeof META_SK;
  customerId?: string;
  status: OrderStatus;
  rejectionReason?: RejectionReason;
  subtotal?: Cents;
  discount?: Cents;
  deliveryCharge?: Cents;
  totalAmount?: Cents;
  deliveryType?: DeliveryType;
  paymentMethod?: PaymentMethod;
  payment?: PaymentRecord;
  notificationStatus?: NotificationStatus;
  /** S3 key of the order file that started the workflow. */
  sourceKey: string;
  receivedAt: string;
  /** Set when the order reaches a final state; together with processedDate it feeds the ByProcessedDate GSI. */
  processedAt?: string;
  /** `YYYY-MM-DD` (UTC). Only final orders have it, which keeps the GSI sparse. */
  processedDate?: string;
  executionArn?: string;
}

/** One order line (SK = "ITEM#<productId>"), with the price captured at purchase time. */
export interface OrderItem {
  orderId: string;
  SK: `${typeof ITEM_SK_PREFIX}${string}`;
  productId: string;
  productName: string;
  quantity: number;
  unitPriceAtPurchase: Cents;
  lineTotal: Cents;
}

// ---------- Key helpers ----------

export const customerKey = (customerId: string) => ({ customerId });
export const productKey = (productId: string) => ({ productId });
export const orderMetaKey = (orderId: string) => ({ orderId, SK: META_SK });
export const orderItemKey = (orderId: string, productId: string) => ({
  orderId,
  SK: `${ITEM_SK_PREFIX}${productId}` as const,
});

/** True if the value is a whole, non-negative number of cents. */
export const isCents = (value: unknown): value is Cents =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
