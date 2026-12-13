import { describe, expect, it } from 'vitest';
import { decidePaymentOutcome } from '../../src/domain/payment-simulation';

describe('decidePaymentOutcome', () => {
  it('succeeds when there is no simulation hint', () => {
    expect(decidePaymentOutcome(undefined, 1)).toBe('SUCCESS');
    expect(decidePaymentOutcome(undefined, 3)).toBe('SUCCESS');
  });

  it('fails temporarily on the first attempt only for TEMPORARY_FAILURE_ONCE', () => {
    expect(decidePaymentOutcome('TEMPORARY_FAILURE_ONCE', 1)).toBe('TEMPORARY_FAILURE');
    expect(decidePaymentOutcome('TEMPORARY_FAILURE_ONCE', 2)).toBe('SUCCESS');
    expect(decidePaymentOutcome('TEMPORARY_FAILURE_ONCE', 3)).toBe('SUCCESS');
  });

  it('always fails permanently for PERMANENT_FAILURE', () => {
    expect(decidePaymentOutcome('PERMANENT_FAILURE', 1)).toBe('PERMANENT_FAILURE');
    expect(decidePaymentOutcome('PERMANENT_FAILURE', 2)).toBe('PERMANENT_FAILURE');
  });

  it('rejects an attempt number below 1', () => {
    expect(() => decidePaymentOutcome(undefined, 0)).toThrow(/attempt/);
    expect(() => decidePaymentOutcome(undefined, 1.5)).toThrow(/attempt/);
  });
});
