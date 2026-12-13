import { validateOrder, type ValidationResult } from '../../domain/validate-order';
import { logger, startInvocation } from '../../lib/logger';

// Step 2: schema and business-rule validation. A thin wrapper around the pure domain function;
// an invalid order is a normal result ({ valid: false }), not an error.

export interface ValidateOrderInput {
  order: unknown;
}

export const handler = async (event: ValidateOrderInput): Promise<ValidationResult> => {
  const orderId = (event.order as { orderId?: unknown } | null)?.orderId;
  startInvocation({ orderId: typeof orderId === 'string' ? orderId : undefined });

  const result = validateOrder(event.order);
  if (result.valid) logger.info('Order is valid');
  else logger.info('Order is invalid', { errors: result.errors });
  return result;
};
