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

// ---------- Orders table (PK: orderId, SK: META | ITEM#<productId> | DUP#<receivedAt>#<id>) ----------

export const META_SK = 'META';
export const ITEM_SK_PREFIX = 'ITEM#';
export const DUP_SK_PREFIX = 'DUP#';
/** Partition-key prefix for files rejected before registration (Varsayımlar #2). */
export const INVALID_PK_PREFIX = 'INVALID#';
/** S3 prefix that order files are uploaded under; the EventBridge rule matches it. */
export const INCOMING_PREFIX = 'orders/incoming/';

export type OrderStatus =
  'PROCESSING' | 'PAYMENT_PENDING' | 'PAID' | 'CONFIRMED' | 'REJECTED' | 'REFUNDED';

export type RejectionReason =
  | 'INVALID'
  | 'UNKNOWN_CUSTOMER'
  | 'CUSTOMER_BLOCKED'
  | 'UNKNOWN_PRODUCT'
  | 'OUT_OF_STOCK'
  | 'PAYMENT_FAILED'
  | 'OUT_OF_STOCK_AT_COMMIT'
  | 'TRANSACTION_CONFLICT';

export type DeliveryType = 'STANDARD' | 'EXPRESS';
export type PaymentMethod = 'CREDIT_CARD' | 'DEBIT_CARD' | 'WALLET';
export type NotificationStatus = 'SENT' | 'FAILED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

/** Payment sub-document on the META item. register-order creates it as { PENDING, 0 }. */
export interface PaymentRecord {
  status: PaymentStatus;
  /** How many times process-payment has tried to charge this order. */
  attempts: number;
  transactionId?: string;
  amount?: Cents;
  paidAt?: string;
  refundedAt?: string;
}

/** The order header item (SK = "META"). */
export interface OrderMeta {
  /**
   * `ORD-<digits>`, or `INVALID#<key under orders/incoming/>` for a file rejected before
   * registration (it may carry no usable orderId, or one that belongs to a real order).
   */
  orderId: string;
  /** For INVALID# records: the orderId written in the file, if it had one. */
  submittedOrderId?: string;
  SK: typeof META_SK;
  customerId?: string;
  status: OrderStatus;
  rejectionReason?: RejectionReason;
  /** Human-readable detail of the rejection, e.g. the validation errors. */
  rejectionDetails?: string[];
  subtotal?: Cents;
  discount?: Cents;
  deliveryCharge?: Cents;
  totalAmount?: Cents;
  deliveryType?: DeliveryType;
  paymentMethod?: PaymentMethod;
  payment?: PaymentRecord;
  notificationStatus?: NotificationStatus;
  notifiedAt?: string;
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

/**
 * Event row written when an already-registered orderId arrives again (Varsayımlar #7).
 * It never touches the META item; it exists so the report can count ignored duplicates.
 */
export interface DuplicateEvent {
  orderId: string;
  SK: `${typeof DUP_SK_PREFIX}${string}`;
  status: 'DUPLICATE_IGNORED';
  existingStatus?: OrderStatus;
  sourceKey: string;
  receivedAt: string;
  processedAt: string;
  processedDate: string;
  executionArn?: string;
}

// ---------- Key helpers ----------

export const customerKey = (customerId: string) => ({ customerId });
export const productKey = (productId: string) => ({ productId });
export const orderMetaKey = (orderId: string) => ({ orderId, SK: META_SK });
export const orderItemKey = (orderId: string, productId: string) => ({
  orderId,
  SK: `${ITEM_SK_PREFIX}${productId}` as const,
});

/** DUP#<receivedAt>#<uniqueId>: unique even for two duplicates in the same millisecond. */
export const duplicateEventKey = (orderId: string, receivedAt: string, uniqueId: string) => ({
  orderId,
  SK: `${DUP_SK_PREFIX}${receivedAt}#${uniqueId}` as const,
});
/** INVALID#<key under orders/incoming/>, e.g. INVALID#T02-invalid.json. */
export const invalidOrderId = (sourceKey: string): string =>
  `${INVALID_PK_PREFIX}${sourceKey.startsWith(INCOMING_PREFIX) ? sourceKey.slice(INCOMING_PREFIX.length) : sourceKey}`;

/** processedAt (ISO) + processedDate (UTC day): the two ByProcessedDate GSI keys. */
export const processedFields = (now: Date) => {
  const processedAt = now.toISOString();
  return { processedAt, processedDate: processedAt.slice(0, 10) };
};

/** True if the value is a whole, non-negative number of cents. */
export const isCents = (value: unknown): value is Cents =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
