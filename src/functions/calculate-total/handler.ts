import { calculateTotal, type OrderTotals, type PricedLine } from '../../domain/calculate-total';
import { logger, startInvocation } from '../../lib/logger';
import type { DeliveryType } from '../../lib/types';

// Step 6: price calculation from the snapshotted unit prices. Pure, no database access;
// process-payment stores the result together with the charge.

export interface CalculateTotalInput {
  orderId?: string;
  deliveryType: DeliveryType;
  items: PricedLine[];
}

export const handler = async (event: CalculateTotalInput): Promise<OrderTotals> => {
  startInvocation({ orderId: event.orderId });
  const totals = calculateTotal(event.items, event.deliveryType);
  logger.info('Total calculated', { ...totals });
  return totals;
};
