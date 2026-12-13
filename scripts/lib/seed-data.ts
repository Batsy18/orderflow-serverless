import { readFile } from 'node:fs/promises';
import { isCents, type Customer, type Product } from '../../src/lib/types';

/** A product as stored in data/seed/products.json; `updatedAt` is set when it is written. */
export type SeedProduct = Omit<Product, 'updatedAt'>;

const fail = (file: string, index: number, message: string): never => {
  throw new Error(`${file}[${index}]: ${message}`);
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

export function parseCustomers(raw: unknown, file = 'customers.json'): Customer[] {
  if (!Array.isArray(raw)) throw new Error(`${file}: expected an array`);
  return raw.map((entry: Record<string, unknown>, i) => {
    const { customerId, name, email, status } = entry;
    if (!isNonEmptyString(customerId)) fail(file, i, 'customerId must be a non-empty string');
    if (!isNonEmptyString(name)) fail(file, i, 'name must be a non-empty string');
    if (!isNonEmptyString(email)) fail(file, i, 'email must be a non-empty string');
    if (status !== 'ACTIVE' && status !== 'BLOCKED')
      fail(file, i, 'status must be ACTIVE or BLOCKED');
    return { customerId, name, email, status } as Customer;
  });
}

export function parseProducts(raw: unknown, file = 'products.json'): SeedProduct[] {
  if (!Array.isArray(raw)) throw new Error(`${file}: expected an array`);
  return raw.map((entry: Record<string, unknown>, i) => {
    const { productId, name, unitPrice, availableQuantity } = entry;
    if (!isNonEmptyString(productId)) fail(file, i, 'productId must be a non-empty string');
    if (!isNonEmptyString(name)) fail(file, i, 'name must be a non-empty string');
    if (!isCents(unitPrice)) fail(file, i, 'unitPrice must be a non-negative integer (cents)');
    if (!isCents(availableQuantity))
      fail(file, i, 'availableQuantity must be a non-negative integer');
    return { productId, name, unitPrice, availableQuantity } as SeedProduct;
  });
}

export async function readJson(path: string | URL): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}
