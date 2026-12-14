// T11: checks the reports EventBridge Scheduler produced during the last scenario run and adds
// the T11 section to docs/test-results.md. Read-only.
//
//   npm run check-reports
//
// Needs docs/test-results.json from `npm run scenarios`. Scheduled executions are recognised by
// the scheduledTime field in their input, which only EventBridge Scheduler fills in. CloudTrail
// (who called StartExecution) is added when its events are already available; it lags behind by
// 5-15 minutes, so its absence never fails the check.

import { readFile, writeFile } from 'node:fs/promises';
import { CloudTrailClient, LookupEventsCommand } from '@aws-sdk/client-cloudtrail';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeExecutionCommand, ListExecutionsCommand, SFNClient } from '@aws-sdk/client-sfn';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { summarizeOrders, type Report, type ReportRecord } from '../src/domain/report';
import { createDocumentClient } from '../src/lib/dynamo';
import {
  coverageProblems,
  renderResults,
  sumTotals,
  type ReportTotals,
  type RunResults,
  type ScheduledReport,
} from './lib/scenarios';
import { explainAwsError, getStackOutputs, region, requireOutput } from './lib/stack';

const repoFile = (path: string) => new URL(`../${path}`, import.meta.url);
const nameOf = (arn: string) => arn.split(':').at(-1) ?? arn;
/** Timestamps differ in precision ('...00Z' vs '...00.123Z'): compare them as numbers. */
const at = (iso: string) => Date.parse(iso);
const totalsOf = (r: Report): ReportTotals => ({
  totalProcessed: r.totalProcessed,
  confirmed: r.confirmed,
  rejected: r.rejected,
  duplicatesIgnored: r.duplicatesIgnored,
  totalRevenue: r.totalRevenue,
});

/** Totals of everything in the Orders table (emptied before the run, so: the run). */
async function runTotals(table: string): Promise<ReportTotals> {
  const doc = createDocumentClient(new DynamoDBClient({ region: region() }));
  const records: ReportRecord[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: 'SK, #status, rejectionReason, totalAmount, processedAt',
        ExpressionAttributeNames: { '#status': 'status' },
        ExclusiveStartKey: startKey,
      }),
    );
    records.push(
      ...((page.Items ?? []) as (ReportRecord & { processedAt?: string })[]).filter(
        (r) => r.processedAt !== undefined,
      ),
    );
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return totalsOf(summarizeOrders(records, { start: '', end: '' }, ''));
}

/** CloudTrail: executionArn -> who started it (only events already delivered). */
async function startedBy(stateMachineArn: string, since: Date): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const client = new CloudTrailClient({ region: region() });
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new LookupEventsCommand({
        LookupAttributes: [{ AttributeKey: 'EventName', AttributeValue: 'StartExecution' }],
        StartTime: since,
        NextToken: nextToken,
      }),
    );
    for (const e of page.Events ?? []) {
      const event = JSON.parse(e.CloudTrailEvent ?? '{}') as {
        requestParameters?: { stateMachineArn?: string };
        responseElements?: { executionArn?: string };
        userIdentity?: {
          invokedBy?: string;
          sessionContext?: { sessionIssuer?: { userName?: string } };
        };
      };
      const arn = event.responseElements?.executionArn;
      if (!arn || event.requestParameters?.stateMachineArn !== stateMachineArn) continue;
      // The schedule's IAM role (assumed by EventBridge Scheduler) is the caller of StartExecution.
      const role = event.userIdentity?.sessionContext?.sessionIssuer?.userName;
      const via = event.userIdentity?.invokedBy;
      found.set(
        arn,
        [role && `role ${role}`, via && `via ${via}`].filter(Boolean).join(', ') || 'unknown',
      );
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return found;
}

async function main() {
  const run = JSON.parse(await readFile(repoFile('docs/test-results.json'), 'utf8')) as RunResults;
  const outputs = await getStackOutputs();
  const stateMachineArn = requireOutput(outputs, 'DailyReportStateMachineArn');
  const bucket = requireOutput(outputs, 'DataBucketName');
  const sfn = new SFNClient({ region: region() });
  const s3 = new S3Client({ region: region() });

  // Scheduled report executions whose window ends after the run started.
  const reports: ScheduledReport[] = [];
  const arns: string[] = [];
  let nextToken: string | undefined;
  do {
    const page = await sfn.send(
      new ListExecutionsCommand({ stateMachineArn, maxResults: 100, nextToken }),
    );
    for (const e of page.executions ?? []) {
      if (!e.executionArn) continue;
      const d = await sfn.send(new DescribeExecutionCommand({ executionArn: e.executionArn }));
      const input = JSON.parse(d.input ?? '{}') as { scheduledTime?: string };
      if (!input.scheduledTime || at(input.scheduledTime) <= at(run.runStartedAt)) continue;
      const report: ScheduledReport = {
        executionName: nameOf(e.executionArn),
        startDate: d.startDate?.toISOString() ?? '?',
        scheduledTime: input.scheduledTime,
        status: d.status ?? '?',
      };
      const output = JSON.parse(d.output ?? '{}') as { reportKey?: string };
      if (output.reportKey) {
        const object = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: output.reportKey }),
        );
        const body = JSON.parse(await object.Body!.transformToString()) as Report;
        Object.assign(report, {
          reportKey: output.reportKey,
          periodStart: body.periodStart,
          periodEnd: body.periodEnd,
          totals: totalsOf(body),
        });
      }
      reports.push(report);
      arns.push(e.executionArn);
    }
    // Executions are listed newest first; stop once they are older than the run.
    const oldest = page.executions?.at(-1)?.startDate;
    nextToken = oldest && oldest.getTime() < at(run.runStartedAt) ? undefined : page.nextToken;
  } while (nextToken);
  reports.sort((a, b) => at(a.scheduledTime) - at(b.scheduledTime));

  let cloudTrailNote = 'no StartExecution events delivered yet (CloudTrail lags 5-15 minutes).';
  try {
    const callers = await startedBy(
      stateMachineArn,
      new Date(Date.parse(run.runStartedAt) - 600_000),
    );
    for (const arn of arns) {
      const caller = callers.get(arn);
      const report = reports.find((r) => r.executionName === nameOf(arn));
      if (caller && report) report.startedBy = caller;
    }
    const withCaller = reports.filter((r) => r.startedBy).length;
    if (withCaller > 0) {
      cloudTrailNote = `${withCaller} of ${reports.length} executions found; the "Started by" column shows the caller of StartExecution.`;
    }
  } catch (error) {
    cloudTrailNote = `not available (${explainAwsError(error)}).`;
  }

  const withWindows = reports.filter(
    (r): r is ScheduledReport & { periodStart: string; periodEnd: string } =>
      r.periodStart !== undefined && r.periodEnd !== undefined,
  );
  const sum = sumTotals(reports.flatMap((r) => (r.totals ? [r.totals] : [])));
  const totals = await runTotals(requireOutput(outputs, 'OrdersTableName'));
  const problems = coverageProblems(
    withWindows,
    run.runStartedAt,
    run.lastProcessedAt ?? run.runFinishedAt,
  );
  const afterRun = reports.filter(
    (r) => at(r.scheduledTime) > at(run.runFinishedAt) && r.status === 'SUCCEEDED',
  ).length;
  if (afterRun < 2)
    problems.push(`only ${afterRun} scheduled report(s) completed after the run (2 needed)`);
  const allSucceeded = reports.every((r) => r.status === 'SUCCEEDED');
  if (!allSucceeded) problems.push('not every scheduled report execution SUCCEEDED');

  run.t11 = {
    checkedAt: new Date().toISOString(),
    reports,
    sum,
    runTotals: totals,
    coverageProblems: problems,
    pass: problems.length === 0 && JSON.stringify(sum) === JSON.stringify(totals),
    cloudTrailNote,
  };
  await writeFile(repoFile('docs/test-results.json'), `${JSON.stringify(run, null, 2)}\n`);
  await writeFile(repoFile('docs/test-results.md'), renderResults(run));

  for (const r of reports) {
    console.log(
      `${r.scheduledTime}  ${r.status.padEnd(9)} ${r.executionName}  processed ${r.totals?.totalProcessed ?? '-'}  revenue ${r.totals?.totalRevenue ?? '-'}`,
    );
  }
  console.log(`sum ${JSON.stringify(sum)}\nrun ${JSON.stringify(totals)}`);
  for (const p of problems) console.log(`! ${p}`);
  console.log(`CloudTrail: ${cloudTrailNote}`);
  console.log(`T11: ${run.t11.pass ? 'PASS' : 'FAIL'}`);
  if (!run.t11.pass) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`Report check failed: ${explainAwsError(error)}`);
  process.exitCode = 1;
});
