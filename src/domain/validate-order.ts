import {
  DELIVERY_TYPES,
  MAX_ITEMS,
  MAX_QUANTITY,
  MIN_ITEMS,
  MIN_QUANTITY,
  NOTIFICATION_SIMULATIONS,
  ORDER_ID_PATTERN,
  PAYMENT_METHODS,
  PAYMENT_SIMULATIONS,
  type OrderInput,
  type OrderLine,
  type Simulation,
} from './order';

export interface ValidationError {
  /** Path of the offending field, e.g. `items[2].quantity`; `$` means the whole document. */
  field: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
  /** The order with only the known fields, present when `valid` is true. */
  order?: OrderInput;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isOneOf = <T extends string>(allowed: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value);

/**
 * Validates an order file against the business rules (Varsayımlar #1). Pure: no I/O.
 * Collects every error instead of stopping at the first, so a rejection explains itself.
 */
export function validateOrder(input: unknown): ValidationResult {
  if (!isObject(input)) {
    return { valid: false, errors: [{ field: '$', message: 'order must be a JSON object' }] };
  }

  const errors: ValidationError[] = [];
  const add = (field: string, message: string) => errors.push({ field, message });
  const { orderId, customerId, items, paymentMethod, deliveryType, simulation } = input;

  if (typeof orderId !== 'string' || !ORDER_ID_PATTERN.test(orderId)) {
    add('orderId', 'orderId must look like ORD-<digits>');
  }
  if (!isNonEmptyString(customerId)) add('customerId', 'customerId is required');

  const lines: OrderLine[] = [];
  if (!Array.isArray(items) || items.length < MIN_ITEMS || items.length > MAX_ITEMS) {
    add('items', `items must be an array of ${MIN_ITEMS}-${MAX_ITEMS} lines`);
  } else {
    const firstIndexOf = new Map<string, number>();
    items.forEach((line: unknown, i) => {
      const path = `items[${i}]`;
      if (!isObject(line)) return add(path, 'each line must be an object');

      const { productId, quantity } = line;
      let lineOk = true;
      if (!isNonEmptyString(productId)) {
        add(`${path}.productId`, 'productId is required');
        lineOk = false;
      } else if (firstIndexOf.has(productId)) {
        add(
          `${path}.productId`,
          `duplicate productId ${productId} (also in items[${firstIndexOf.get(productId)}])`,
        );
        lineOk = false;
      } else {
        firstIndexOf.set(productId, i);
      }
      if (
        typeof quantity !== 'number' ||
        !Number.isInteger(quantity) ||
        quantity < MIN_QUANTITY ||
        quantity > MAX_QUANTITY
      ) {
        add(`${path}.quantity`, `quantity must be a whole number ${MIN_QUANTITY}-${MAX_QUANTITY}`);
        lineOk = false;
      }
      if (lineOk) lines.push({ productId: productId as string, quantity: quantity as number });
    });
  }

  if (!isOneOf(PAYMENT_METHODS, paymentMethod)) {
    add('paymentMethod', `paymentMethod must be one of ${PAYMENT_METHODS.join(', ')}`);
  }
  if (!isOneOf(DELIVERY_TYPES, deliveryType)) {
    add('deliveryType', `deliveryType must be one of ${DELIVERY_TYPES.join(', ')}`);
  }

  let sim: Simulation | undefined;
  if (simulation !== undefined) {
    if (!isObject(simulation)) {
      add('simulation', 'simulation must be an object');
    } else {
      sim = {};
      if (simulation.payment !== undefined) {
        if (isOneOf(PAYMENT_SIMULATIONS, simulation.payment)) sim.payment = simulation.payment;
        else add('simulation.payment', `must be one of ${PAYMENT_SIMULATIONS.join(', ')}`);
      }
      if (simulation.notification !== undefined) {
        if (isOneOf(NOTIFICATION_SIMULATIONS, simulation.notification)) {
          sim.notification = simulation.notification;
        } else {
          add('simulation.notification', `must be one of ${NOTIFICATION_SIMULATIONS.join(', ')}`);
        }
      }
    }
  }

  if (errors.length > 0) return { valid: false, errors };

  const order: OrderInput = {
    orderId: orderId as string,
    customerId: customerId as string,
    items: lines,
    paymentMethod: paymentMethod as OrderInput['paymentMethod'],
    deliveryType: deliveryType as OrderInput['deliveryType'],
  };
  if (sim) order.simulation = sim;
  return { valid: true, errors: [], order };
}
