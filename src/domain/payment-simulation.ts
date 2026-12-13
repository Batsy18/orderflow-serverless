import type { PaymentSimulation } from './order';

export type PaymentOutcome = 'SUCCESS' | 'TEMPORARY_FAILURE' | 'PERMANENT_FAILURE';

/**
 * Decides what the simulated payment provider answers (Varsayımlar #5).
 * `attempt` is the 1-based attempt counter stored on the order, so the decision is the same
 * no matter which Lambda instance handles the retry.
 */
export function decidePaymentOutcome(
  hint: PaymentSimulation | undefined,
  attempt: number,
): PaymentOutcome {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`attempt must be a whole number >= 1, got ${attempt}`);
  }
  switch (hint) {
    case 'PERMANENT_FAILURE':
      return 'PERMANENT_FAILURE';
    case 'TEMPORARY_FAILURE_ONCE':
      return attempt === 1 ? 'TEMPORARY_FAILURE' : 'SUCCESS';
    default:
      return 'SUCCESS';
  }
}
