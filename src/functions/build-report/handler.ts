import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { reportWindow, summarizeOrders, type Report, type ReportRecord } from '../../domain/report';
import { getDocumentClient, requireEnv } from '../../lib/dynamo';
import { logger, startInvocation } from '../../lib/logger';

// Step 12 (report workflow): read everything that reached a final state in the window from the
// sparse ByProcessedDate index, summarize it, and hand the JSON to the state machine, which
// writes it to S3 itself (direct S3 integration, Phase 4).

export const REPORTS_PREFIX = 'reports/';
export const PROCESSED_DATE_INDEX = 'ByProcessedDate';

export interface BuildReportInput {
  windowMinutes: number;
  /** End of the window (ISO). Defaults to now; the state machine can pass its start time. */
  now?: string;
}

export interface BuildReportOutput {
  report: Report;
  reportKey: string;
  hasOrders: boolean;
}

export const handler = async (event: BuildReportInput): Promise<BuildReportOutput> => {
  startInvocation({ windowMinutes: event.windowMinutes });
  const table = requireEnv('ORDERS_TABLE');
  const doc = getDocumentClient();
  const now = event.now ? new Date(event.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`now is not a valid date: ${event.now}`);
  const window = reportWindow(now, event.windowMinutes);

  const records: ReportRecord[] = [];
  // One Query per UTC day the window touches (a 24 h window usually spans two days).
  for (const date of window.dates) {
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await doc.send(
        new QueryCommand({
          TableName: table,
          IndexName: PROCESSED_DATE_INDEX,
          KeyConditionExpression: 'processedDate = :date AND processedAt BETWEEN :start AND :end',
          ProjectionExpression: 'SK, #status, rejectionReason, totalAmount',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':date': date, ':start': window.start, ':end': window.end },
          ExclusiveStartKey: startKey,
        }),
      );
      records.push(...((page.Items ?? []) as ReportRecord[]));
      startKey = page.LastEvaluatedKey;
    } while (startKey);
  }

  const report = summarizeOrders(records, window, new Date().toISOString());
  const reportKey = `${REPORTS_PREFIX}${window.end.replace(/:/g, '-')}.json`;
  const hasOrders = report.note === undefined;
  logger.info('Report built', {
    reportKey,
    totalProcessed: report.totalProcessed,
    duplicatesIgnored: report.duplicatesIgnored,
  });
  return { report, reportKey, hasOrders };
};
