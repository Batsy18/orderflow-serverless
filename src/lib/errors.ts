// Errors that Step Functions matches by name in Retry/Catch (`ErrorEquals: ["TemporaryPaymentError"]`).
// When a Lambda throws, Step Functions sees `error.name` as the error type.
// The names are string literals on purpose: the bundles are minified, so `this.constructor.name`
// would become something like "a" in production.

/** The S3 object is not a readable JSON order file (bad JSON, not an object, too large). */
export class InvalidOrderFileError extends Error {
  override readonly name = 'InvalidOrderFileError';
}

/** Simulated network/timeout/busy failure: worth retrying. */
export class TemporaryPaymentError extends Error {
  override readonly name = 'TemporaryPaymentError';
}

/** Simulated card decline / insufficient funds: never retried. */
export class PermanentPaymentError extends Error {
  override readonly name = 'PermanentPaymentError';
}

/**
 * The order's payment is already FAILED or REFUNDED, so charging it again is not allowed.
 * Not retryable: the state machine must route it to a rejection, never back to payment.
 */
export class PaymentAlreadyFinalizedError extends Error {
  override readonly name = 'PaymentAlreadyFinalizedError';
}

/** Stock ran out between the availability check and the commit transaction. */
export class InventoryConflictError extends Error {
  override readonly name = 'InventoryConflictError';
}

/** Simulated notification provider failure. */
export class NotificationError extends Error {
  override readonly name = 'NotificationError';
}
