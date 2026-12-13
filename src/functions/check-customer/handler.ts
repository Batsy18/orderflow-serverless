import { getDocumentClient, getItem, requireEnv } from '../../lib/dynamo';
import { logger, startInvocation } from '../../lib/logger';
import { customerKey, type Customer, type CustomerStatus } from '../../lib/types';

// Step 5 (parallel branch): does the customer exist and may they order (status ACTIVE)?

export interface CheckCustomerInput {
  orderId?: string;
  customerId: string;
}

export interface CheckCustomerOutput {
  customerId: string;
  found: boolean;
  eligible: boolean;
  status?: CustomerStatus;
}

export const handler = async (event: CheckCustomerInput): Promise<CheckCustomerOutput> => {
  const { orderId, customerId } = event;
  startInvocation({ orderId, customerId });

  const customer = await getItem<Customer>(
    getDocumentClient(),
    requireEnv('CUSTOMERS_TABLE'),
    customerKey(customerId),
  );
  const result: CheckCustomerOutput = customer
    ? { customerId, found: true, eligible: customer.status === 'ACTIVE', status: customer.status }
    : { customerId, found: false, eligible: false };

  logger.info('Customer checked', { found: result.found, eligible: result.eligible });
  return result;
};
