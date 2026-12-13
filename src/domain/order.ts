import type { DeliveryType, PaymentMethod } from '../lib/types';

// The shape of an order file uploaded to S3 (after validation). This is the *input* contract;
// the stored DynamoDB shape lives in src/lib/types.ts.

export const ORDER_ID_PATTERN = /^ORD-\d+$/;

export const MIN_ITEMS = 1;
/**
 * finalize-order confirms an order in ONE DynamoDB transaction with 2 actions per line
 * (stock decrement + ITEM# row) plus 1 for the META row. A transaction allows at most
 * 100 actions, so 2n + 1 <= 100  =>  n <= 49.
 */
export const MAX_ITEMS = 49;
export const MIN_QUANTITY = 1;
export const MAX_QUANTITY = 100;

export const PAYMENT_METHODS = [
  'CREDIT_CARD',
  'DEBIT_CARD',
  'WALLET',
] as const satisfies readonly PaymentMethod[];
export const DELIVERY_TYPES = ['STANDARD', 'EXPRESS'] as const satisfies readonly DeliveryType[];

/** Test-only hooks that make the simulated payment/notification fail on purpose. */
export const PAYMENT_SIMULATIONS = ['TEMPORARY_FAILURE_ONCE', 'PERMANENT_FAILURE'] as const;
export const NOTIFICATION_SIMULATIONS = ['FAIL'] as const;

export type PaymentSimulation = (typeof PAYMENT_SIMULATIONS)[number];
export type NotificationSimulation = (typeof NOTIFICATION_SIMULATIONS)[number];

export interface Simulation {
  payment?: PaymentSimulation;
  notification?: NotificationSimulation;
}

export interface OrderLine {
  productId: string;
  quantity: number;
}

export interface OrderInput {
  orderId: string;
  customerId: string;
  items: OrderLine[];
  paymentMethod: PaymentMethod;
  deliveryType: DeliveryType;
  simulation?: Simulation;
}
