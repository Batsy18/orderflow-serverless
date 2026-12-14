import { DUP_SK_PREFIX, type Cents } from '../lib/types';

/** Added by the report workflow's "Has Orders?" Choice for an empty period (Varsayımlar #12). */
export const NO_ORDERS_NOTE = 'No orders processed in this period';

export const REPORTS_PREFIX = 'reports/';

export interface ReportWindow {
  start: string;
  end: string;
  /** Every UTC date (YYYY-MM-DD) the window touches: one GSI partition to query per date. */
  dates: string[];
}

/** The window [now - windowMinutes, now] (Varsayımlar #11: production 1440, demo 5). */
export function reportWindow(now: Date, windowMinutes: number): ReportWindow {
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1) {
    throw new Error(`windowMinutes must be a whole number >= 1, got ${windowMinutes}`);
  }
  const end = now;
  const start = new Date(end.getTime() - windowMinutes * 60_000);
  const dates: string[] = [];
  const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  while (day.getTime() <= end.getTime()) {
    dates.push(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return { start: start.toISOString(), end: end.toISOString(), dates };
}

/** The fields of a ByProcessedDate GSI item the report needs. */
export interface ReportRecord {
  SK: string;
  status?: string;
  rejectionReason?: string;
  totalAmount?: Cents;
}

export interface Report {
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  /** CONFIRMED + REJECTED; duplicates are counted separately (Varsayımlar #11). */
  totalProcessed: number;
  confirmed: number;
  rejected: number;
  rejectionsByReason: Record<string, number>;
  duplicatesIgnored: number;
  /** Sum of totalAmount over CONFIRMED orders only. */
  totalRevenue: Cents;
  currency: 'USD';
  amountsIn: 'cents';
  /** Only on an empty period; set by the state machine, not by summarizeOrders. */
  note?: string;
}

export function summarizeOrders(
  records: readonly ReportRecord[],
  period: { start: string; end: string },
  generatedAt: string,
): Report {
  let confirmed = 0;
  let rejected = 0;
  let duplicatesIgnored = 0;
  let totalRevenue = 0;
  const rejectionsByReason: Record<string, number> = {};

  for (const record of records) {
    if (record.SK.startsWith(DUP_SK_PREFIX)) {
      duplicatesIgnored += 1;
    } else if (record.status === 'CONFIRMED') {
      confirmed += 1;
      totalRevenue += record.totalAmount ?? 0;
    } else if (record.status === 'REJECTED') {
      rejected += 1;
      const reason = record.rejectionReason ?? 'UNKNOWN';
      rejectionsByReason[reason] = (rejectionsByReason[reason] ?? 0) + 1;
    }
  }

  return {
    periodStart: period.start,
    periodEnd: period.end,
    generatedAt,
    totalProcessed: confirmed + rejected,
    confirmed,
    rejected,
    rejectionsByReason,
    duplicatesIgnored,
    totalRevenue,
    currency: 'USD',
    amountsIn: 'cents',
  };
}

/** True when anything reached a final state in the period, duplicates included. */
export const hasOrders = (report: Report): boolean =>
  report.totalProcessed + report.duplicatesIgnored > 0;

/**
 * S3 key of a report: reports/<yyyy-mm-dd>/report-<periodEnd>.json, with the UTC date (the same
 * calendar as the processedDate index) and ':' replaced so the key is safe for every tool.
 */
export function reportKey(periodEnd: string): string {
  return `${REPORTS_PREFIX}${periodEnd.slice(0, 10)}/report-${periodEnd.replace(/:/g, '-')}.json`;
}
