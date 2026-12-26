import { describe, expect, it } from 'vitest';
import { hasOrders, reportKey, reportWindow, summarizeOrders } from '../../src/domain/report';

const period = { start: '2026-12-13T10:00:00.000Z', end: '2026-12-13T10:05:00.000Z' };
const generatedAt = '2026-12-13T10:05:01.000Z';

describe('reportWindow', () => {
  it('covers the last N minutes and the single UTC day they fall in', () => {
    expect(reportWindow(new Date('2026-12-13T10:05:00.000Z'), 5)).toEqual({
      start: '2026-12-13T10:00:00.000Z',
      end: '2026-12-13T10:05:00.000Z',
      queryEnd: '2026-12-13T10:04:59.999Z',
      dates: ['2026-12-13'],
    });
  });

  it('is half-open: the last included instant is 1 ms before end, where the next window starts', () => {
    const first = reportWindow(new Date('2026-12-13T10:05:00.000Z'), 5);
    const next = reportWindow(new Date('2026-12-13T10:10:00.000Z'), 5);
    expect(next.start).toBe(first.end);
    expect(first.queryEnd < next.start).toBe(true);
  });

  it('does not query the next day when the window ends exactly at midnight', () => {
    expect(reportWindow(new Date('2026-12-14T00:00:00.000Z'), 1440).dates).toEqual(['2026-12-13']);
  });

  it('lists every UTC day when the window crosses midnight', () => {
    expect(reportWindow(new Date('2026-12-14T00:02:00.000Z'), 1440).dates).toEqual([
      '2026-12-13',
      '2026-12-14',
    ]);
  });

  it('rejects a non-positive or fractional window', () => {
    expect(() => reportWindow(new Date(), 0)).toThrow(/windowMinutes/);
    expect(() => reportWindow(new Date(), 2.5)).toThrow(/windowMinutes/);
  });
});

describe('summarizeOrders', () => {
  it('counts confirmed, rejected by reason, duplicates and revenue', () => {
    const report = summarizeOrders(
      [
        { SK: 'META', status: 'CONFIRMED', totalAmount: 28500 },
        { SK: 'META', status: 'CONFIRMED', totalAmount: 55500 },
        { SK: 'META', status: 'REJECTED', rejectionReason: 'OUT_OF_STOCK', totalAmount: 4500 },
        { SK: 'META', status: 'REJECTED', rejectionReason: 'OUT_OF_STOCK' },
        { SK: 'META', status: 'REJECTED', rejectionReason: 'INVALID' },
        { SK: 'DUP#2026-12-13T10:01:00.000Z#abc123', status: 'DUPLICATE_IGNORED' },
      ],
      period,
      generatedAt,
    );

    expect(report).toEqual({
      periodStart: period.start,
      periodEnd: period.end,
      generatedAt,
      totalProcessed: 5,
      confirmed: 2,
      rejected: 3,
      rejectionsByReason: { OUT_OF_STOCK: 2, INVALID: 1 },
      duplicatesIgnored: 1,
      totalRevenue: 84000,
      currency: 'USD',
      amountsIn: 'cents',
    });
  });

  it('still produces a zero report when nothing was processed (the workflow adds the note)', () => {
    const report = summarizeOrders([], period, generatedAt);
    expect(report).toMatchObject({
      totalProcessed: 0,
      confirmed: 0,
      rejected: 0,
      duplicatesIgnored: 0,
      totalRevenue: 0,
      rejectionsByReason: {},
    });
    expect(report).not.toHaveProperty('note');
    expect(hasOrders(report)).toBe(false);
  });

  it('counts a period with only duplicates as having orders', () => {
    const report = summarizeOrders([{ SK: 'DUP#t#e1' }], period, generatedAt);
    expect(report.totalProcessed).toBe(0);
    expect(hasOrders(report)).toBe(true);
  });

  it('ignores records that are not in a final state', () => {
    const report = summarizeOrders(
      [{ SK: 'META', status: 'PAID', totalAmount: 1000 }],
      period,
      generatedAt,
    );
    expect(report.totalProcessed).toBe(0);
    expect(report.totalRevenue).toBe(0);
  });
});

describe('reportKey', () => {
  it('files the report under its UTC date, with a colon-free timestamp', () => {
    expect(reportKey('2026-12-14T14:05:00.123Z')).toBe(
      'reports/2026-12-14/report-2026-12-14T14-05-00.123Z.json',
    );
  });

  it('never produces a key the order rule would match', () => {
    expect(reportKey('2026-12-14T14:05:00.123Z').startsWith('orders/incoming/')).toBe(false);
  });
});
