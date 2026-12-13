export interface ChangePriceArgs {
  productId: string;
  newPriceCents: number;
}

export const CHANGE_PRICE_USAGE = 'Usage: npm run change-price -- <productId> <newPriceCents>';

/** Parses `<productId> <newPriceCents>`; the price must be a positive whole number of cents. */
export function parseChangePriceArgs(argv: readonly string[]): ChangePriceArgs {
  const [productId, price, ...rest] = argv;
  if (!productId || price === undefined || rest.length > 0) throw new Error(CHANGE_PRICE_USAGE);
  if (!/^\d+$/.test(price)) {
    throw new Error(
      `newPriceCents must be a whole number of cents, got "${price}"\n${CHANGE_PRICE_USAGE}`,
    );
  }
  const newPriceCents = Number(price);
  if (!Number.isSafeInteger(newPriceCents) || newPriceCents <= 0) {
    throw new Error(`newPriceCents must be greater than 0, got "${price}"\n${CHANGE_PRICE_USAGE}`);
  }
  return { productId, newPriceCents };
}

export const formatCents = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
