import { describe, expect, it } from 'vitest';
import {
  countTaskAttempts,
  coverageProblems,
  describeActual,
  FILE_SCENARIOS,
  formatDelta,
  judge,
  judgeE03,
  judgeT10,
  refreshActual,
  renderResults,
  stableJson,
  sumTotals,
  type Observation,
  type RunResults,
} from '../../scripts/lib/scenarios';
import type { OrderMeta } from '../../src/lib/types';

const scenario = (id: string) => {
  const s = FILE_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
};

const meta = (fields: Partial<OrderMeta>): OrderMeta => ({
  orderId: 'ORD-1001',
  SK: 'META',
  status: 'CONFIRMED',
  sourceKey: 'orders/incoming/x.json',
  receivedAt: '2026-12-14T15:00:00.000Z',
  ...fields,
});

const t01Observation: Observation = {
  file: 'T01-valid.json',
  executionName: 'exec-t01',
  executionStatus: 'SUCCEEDED',
  meta: meta({
    subtotal: 54000,
    discount: 5400,
    deliveryCharge: 0,
    totalAmount: 48600,
    payment: { status: 'SUCCEEDED', attempts: 1 },
    notificationStatus: 'SENT',
  }),
  items: [
    {
      orderId: 'ORD-1001',
      SK: 'ITEM#P200',
      productId: 'P200',
      productName: 'M',
      quantity: 1,
      unitPriceAtPurchase: 30000,
      lineTotal: 30000,
    },
    {
      orderId: 'ORD-1001',
      SK: 'ITEM#P100',
      productId: 'P100',
      productName: 'K',
      quantity: 2,
      unitPriceAtPurchase: 12000,
      lineTotal: 24000,
    },
  ],
  dupRowsBefore: 0,
  dupRowsAfter: 0,
  stockBefore: { P100: 50, P200: 20 },
  stockAfter: { P100: 48, P200: 19 },
  paymentTaskAttempts: 1,
};

describe('scenario definitions', () => {
  it('run in the documented order, T08 after T01', () => {
    expect(FILE_SCENARIOS.map((s) => s.id)).toEqual([
      'T01',
      'T02',
      'T03',
      'T04',
      'T05',
      'T06',
      'T07',
      'T08',
      'T09',
      'E01',
      'E02',
    ]);
  });

  it('point at files that exist under test-orders/', async () => {
    const { existsSync } = await import('node:fs');
    for (const s of FILE_SCENARIOS) {
      expect(existsSync(new URL(`../../test-orders/${s.file}`, import.meta.url)), s.file).toBe(
        true,
      );
    }
  });
});

describe('judge', () => {
  it('passes T01 when every check holds and describes the outcome', () => {
    const result = judge(scenario('T01'), t01Observation);
    expect(result.failedChecks).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.actual).toBe(
      'CONFIRMED; total 48600; payment SUCCEEDED (1 attempt(s)); notification SENT; 2 ITEM# row(s); stock P100 -2, P200 -1',
    );
  });

  it('fails, with the reason, when a value differs', () => {
    const result = judge(scenario('T01'), {
      ...t01Observation,
      stockAfter: { P100: 47, P200: 19 },
    });
    expect(result.pass).toBe(false);
    expect(result.failedChecks).toEqual([
      'stock delta: expected "P100 -2, P200 -1", got "P100 -3, P200 -1"',
    ]);
  });

  it('fails when the execution itself failed', () => {
    const result = judge(scenario('T01'), { ...t01Observation, executionStatus: 'FAILED' });
    expect(result.failedChecks[0]).toMatch(/^execution: expected "SUCCEEDED", got "FAILED"/);
  });

  it('T06 needs the retry: two Process Payment tasks and payment.attempts 2', () => {
    const base: Observation = {
      ...t01Observation,
      meta: meta({ totalAmount: 12000, payment: { status: 'SUCCEEDED', attempts: 2 } }),
      stockBefore: { P100: 40 },
      stockAfter: { P100: 39 },
      paymentTaskAttempts: 2,
    };
    expect(judge(scenario('T06'), base).pass).toBe(true);
    expect(judge(scenario('T06'), { ...base, paymentTaskAttempts: 1 }).pass).toBe(false);
  });

  it('T08 requires an unchanged META (key order does not matter) and one new DUP# row', () => {
    const before = t01Observation.meta as OrderMeta;
    const reordered = Object.fromEntries(Object.entries(before).reverse()) as unknown as OrderMeta;
    const base: Observation = {
      ...t01Observation,
      metaBefore: before,
      meta: reordered,
      dupRowsBefore: 0,
      dupRowsAfter: 1,
      stockBefore: { P100: 48 },
      stockAfter: { P100: 48 },
    };
    expect(judge(scenario('T08'), base).pass).toBe(true);
    expect(judge(scenario('T08'), { ...base, meta: { ...before, totalAmount: 60000 } }).pass).toBe(
      false,
    );
    expect(judge(scenario('T08'), { ...base, dupRowsAfter: 0 }).pass).toBe(false);
  });
});

describe('T10 and E03', () => {
  it('T10 passes when the order keeps its purchase price and the price is restored', () => {
    const ok = {
      priceBefore: 12000,
      priceDuringTest: 15000,
      priceRestored: 12000,
      item: { ...t01Observation.items[1]! },
      meta: t01Observation.meta,
    };
    expect(judgeT10(ok).pass).toBe(true);
    expect(judgeT10({ ...ok, priceRestored: 15000 }).pass).toBe(false);
  });

  const race = (
    orderId: string,
    status: OrderMeta['status'],
    fields: Partial<OrderMeta> = {},
  ): Observation => ({
    ...t01Observation,
    executionName: orderId,
    meta: meta({ orderId, status, ...fields }),
    items: [],
    stockBefore: { P300: 1 },
    stockAfter: { P300: 0 },
  });

  it('E03 accepts a rejection at the stock check', () => {
    const result = judgeE03(
      race('ORD-1301', 'CONFIRMED'),
      race('ORD-1302', 'REJECTED', { rejectionReason: 'OUT_OF_STOCK' }),
    );
    expect(result.pass).toBe(true);
    expect(result.note).toMatch(/stock check/);
  });

  it('E03 accepts a rejection at commit only with a refunded payment', () => {
    const loser = race('ORD-1301', 'REJECTED', {
      rejectionReason: 'OUT_OF_STOCK_AT_COMMIT',
      payment: { status: 'REFUNDED', attempts: 1 },
    });
    expect(judgeE03(loser, race('ORD-1302', 'CONFIRMED')).pass).toBe(true);
    const notRefunded = {
      ...loser,
      meta: { ...loser.meta!, payment: { status: 'SUCCEEDED' as const, attempts: 1 } },
    };
    expect(judgeE03(notRefunded, race('ORD-1302', 'CONFIRMED')).pass).toBe(false);
  });

  it('E03 fails when both are confirmed or the stock goes below zero', () => {
    expect(judgeE03(race('ORD-1301', 'CONFIRMED'), race('ORD-1302', 'CONFIRMED')).pass).toBe(false);
    const negative = {
      ...race('ORD-1302', 'REJECTED', { rejectionReason: 'OUT_OF_STOCK' }),
      stockAfter: { P300: -1 },
    };
    expect(
      judgeE03({ ...race('ORD-1301', 'CONFIRMED'), stockAfter: { P300: -1 } }, negative).pass,
    ).toBe(false);
  });
});

describe('helpers', () => {
  it('formats stock deltas', () => {
    expect(formatDelta({ P100: -2, P200: 0 })).toBe('P100 -2');
    expect(formatDelta({ P100: 0 })).toBe('no change');
  });

  it('stableJson ignores key order', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe(stableJson({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it('describes a duplicate as ignored, followed by the unchanged existing order', () => {
    expect(
      describeActual({
        ...t01Observation,
        dupRowsAfter: 1,
        stockAfter: t01Observation.stockBefore,
      }),
    ).toMatch(
      /^DUPLICATE_IGNORED \(\+1 DUP# row\); existing ORD-1001 unchanged: CONFIRMED; total 48600/,
    );
  });

  it('describes a missing record', () => {
    expect(describeActual({ ...t01Observation, meta: undefined })).toBe(
      'no record (execution SUCCEEDED)',
    );
  });

  it('counts the attempts of one Task state from the execution history', () => {
    const events = [
      { type: 'TaskStateEntered', stateEnteredEventDetails: { name: 'Calculate Total' } },
      { type: 'TaskScheduled' },
      { type: 'TaskStateExited' },
      { type: 'TaskStateEntered', stateEnteredEventDetails: { name: 'Process Payment' } },
      { type: 'TaskScheduled' },
      { type: 'TaskFailed' },
      { type: 'TaskScheduled' },
      { type: 'TaskSucceeded' },
      { type: 'TaskStateExited' },
    ];
    expect(countTaskAttempts(events, 'Process Payment')).toBe(2);
    expect(countTaskAttempts(events, 'Calculate Total')).toBe(1);
  });

  it('checks that report windows touch and cover the run', () => {
    const w = (s: string, e: string) => ({ periodStart: s, periodEnd: e });
    const windows = [
      w('2026-12-14T15:00:00.000Z', '2026-12-14T15:05:00.000Z'),
      w('2026-12-14T15:05:00.000Z', '2026-12-14T15:10:00.000Z'),
    ];
    expect(coverageProblems(windows, '2026-12-14T15:01:00Z', '2026-12-14T15:09:00Z')).toEqual([]);
    expect(
      coverageProblems([windows[0]!], '2026-12-14T15:01:00Z', '2026-12-14T15:09:00Z')[0],
    ).toMatch(/before the last order/);
    expect(
      coverageProblems(
        [windows[0]!, w('2026-12-14T15:05:02.000Z', '2026-12-14T15:10:00.000Z')],
        '2026-12-14T15:01:00Z',
        '2026-12-14T15:09:00Z',
      )[0],
    ).toMatch(/window 0 ends/);
  });

  it('sums report totals', () => {
    const t = {
      totalProcessed: 2,
      confirmed: 1,
      rejected: 1,
      duplicatesIgnored: 0,
      totalRevenue: 100,
    };
    expect(sumTotals([t, t])).toEqual({
      totalProcessed: 4,
      confirmed: 2,
      rejected: 2,
      duplicatesIgnored: 0,
      totalRevenue: 200,
    });
  });
});

describe('refreshActual (--render-only)', () => {
  it('re-derives Actual from saved observations, which never contain an execution ARN', () => {
    const withArn = {
      ...t01Observation,
      meta: { ...t01Observation.meta!, executionArn: 'arn:aws:states:x' },
    };
    const result = { ...judge(scenario('T01'), withArn), actual: 'stale text' };
    expect(JSON.stringify(result.observations)).not.toContain('arn:aws');
    expect(refreshActual(result).actual).toBe(describeActual(t01Observation));
  });

  it('adds the duplicate prefix to a passing T08 saved without observations', () => {
    const legacy = {
      ...judge(scenario('T08'), t01Observation),
      pass: true,
      observations: undefined,
      actual: 'CONFIRMED; total 48600; stock no change',
    };
    const refreshed = refreshActual(legacy);
    expect(refreshed.actual).toBe(
      'DUPLICATE_IGNORED (+1 DUP# row); existing ORD-1001 unchanged: CONFIRMED; total 48600; stock no change',
    );
    expect(refreshActual(refreshed).actual).toBe(refreshed.actual);
    expect(refreshActual({ ...legacy, pass: false }).actual).toBe(legacy.actual);
  });
});

describe('renderResults', () => {
  const run: RunResults = {
    stack: 'orderflow-dev',
    region: 'eu-north-1',
    cleaned: true,
    runStartedAt: '2026-12-14T15:00:00.000Z',
    runFinishedAt: '2026-12-14T15:06:00.000Z',
    results: [
      judge(scenario('T01'), t01Observation),
      judge(scenario('T01'), { ...t01Observation, stockAfter: { P100: 47, P200: 19 } }),
    ],
    stoppedEarly: true,
  };

  it('keeps FAIL rows visible, with their failed checks', () => {
    const md = renderResults(run);
    expect(md).toContain('**1 of 2 scenarios passed** (the run stopped at the first failure)');
    expect(md).toContain('| PASS |');
    expect(md).toContain('| **FAIL** |');
    expect(md).toContain('**Failed checks:** stock delta');
  });

  it('lists execution names but never an ARN or account id', () => {
    const md = renderResults(run);
    expect(md).toContain('`exec-t01`');
    expect(md).not.toMatch(/arn:aws/);
    expect(md).not.toMatch(/\d{12}/);
  });

  it('notes that T11 still has to be checked', () => {
    expect(renderResults(run)).toContain('Not checked yet: run `npm run check-reports`.');
  });
});
