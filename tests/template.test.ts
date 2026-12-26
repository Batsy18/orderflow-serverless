import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadTemplate, type Resource } from './helpers/template';

const template = loadTemplate();

const functions = Object.entries(template.Resources).filter(
  ([, r]) => r.Type === 'AWS::Serverless::Function',
);

const EXPECTED_FUNCTIONS = [
  'load-order',
  'validate-order',
  'register-order',
  'check-item-availability',
  'check-customer',
  'calculate-total',
  'process-payment',
  'finalize-order',
  'refund-payment',
  'send-notification',
  'record-rejection',
  'build-report',
];

const entryOf = (r: Resource) => (r.Metadata?.BuildProperties?.EntryPoints as string[])[0];

describe('template.yaml', () => {
  it('parses the CloudFormation short-form tags', () => {
    expect(template.Globals.Function.Environment).toMatchObject({
      Variables: { STAGE: { Ref: 'Stage' } },
    });
  });

  it('defines exactly the 12 planned functions', () => {
    const folders = functions.map(([, r]) => entryOf(r)?.split('/')[2]);
    expect(folders.sort()).toEqual([...EXPECTED_FUNCTIONS].sort());
  });

  it('builds every function with identical esbuild settings, including the createRequire banner', () => {
    const withoutEntry = functions.map(([, r]) => {
      const rest = { ...r.Metadata?.BuildProperties };
      delete rest.EntryPoints;
      return { BuildMethod: r.Metadata?.BuildMethod, ...rest };
    });
    for (const settings of withoutEntry) expect(settings).toEqual(withoutEntry[0]);
    expect(withoutEntry[0]).toMatchObject({
      BuildMethod: 'esbuild',
      Format: 'esm',
      OutExtension: ['.js=.mjs'],
      Banner: [
        "js=import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
      ],
    });
  });

  it('points every function at a handler file that exists', () => {
    for (const [name, r] of functions) {
      expect(r.Properties?.Handler, name).toBe('handler.handler');
      expect(existsSync(new URL(`../${entryOf(r)}`, import.meta.url)), entryOf(r)).toBe(true);
    }
  });

  it('keeps the report schedule DISABLED by default', () => {
    expect(template.Parameters.ReportScheduleState?.Default).toBe('DISABLED');
  });

  it('starts the report workflow from an EventBridge Scheduler schedule (ScheduleV2)', () => {
    const events = template.Resources.DailyReportStateMachine?.Properties?.Events as Record<
      string,
      { Type: string; Properties: Record<string, unknown> }
    >;
    expect(Object.values(events)).toHaveLength(1);
    const schedule = events.ReportSchedule;
    expect(schedule?.Type).toBe('ScheduleV2');
    expect(schedule?.Properties).toMatchObject({
      Name: { 'Fn::Sub': 'orderflow-${Stage}-report' },
      ScheduleExpression: { Ref: 'ReportScheduleExpression' },
      ScheduleExpressionTimezone: 'Europe/Istanbul',
      State: { Ref: 'ReportScheduleState' },
      FlexibleTimeWindow: { Mode: 'OFF' },
      Input: {
        'Fn::Sub':
          '{"windowMinutes": ${ReportWindowMinutes}, "scheduledTime": "<aws.scheduler.scheduled-time>"}',
      },
    });
    // The schedule name the scripts read must match the one the schedule gets.
    expect(template.Outputs.ReportScheduleName?.Value).toEqual(schedule?.Properties.Name);
  });

  it('defaults to the demo setting: every 5 minutes, looking back 5 minutes', () => {
    expect(template.Parameters.ReportScheduleExpression?.Default).toBe('rate(5 minutes)');
    expect(template.Parameters.ReportWindowMinutes).toMatchObject({
      Type: 'Number',
      Default: 5,
      MinValue: 1,
    });
  });

  it('gives the order rule an explicit RetryPolicy and an encrypted 14-day dead-letter queue', () => {
    const events = template.Resources.OrderProcessingStateMachine?.Properties?.Events as Record<
      string,
      { Type: string; Properties: Record<string, unknown> }
    >;
    const rule = events.OrderFileUploaded;
    expect(rule?.Type).toBe('EventBridgeRule');
    expect(rule?.Properties).toMatchObject({
      RetryPolicy: { MaximumRetryAttempts: 20, MaximumEventAgeInSeconds: 3600 },
      DeadLetterConfig: { Arn: { 'Fn::GetAtt': ['OrderEventsDeadLetterQueue', 'Arn'] } },
    });

    const queue = template.Resources.OrderEventsDeadLetterQueue;
    expect(queue?.Type).toBe('AWS::SQS::Queue');
    expect(queue?.Properties).toMatchObject({
      SqsManagedSseEnabled: true,
      MessageRetentionPeriod: 14 * 24 * 60 * 60,
    });

    // Only EventBridge, only SendMessage, only for this rule (the logical ID SAM generates).
    const policy = template.Resources.OrderEventsDeadLetterQueuePolicy;
    expect(policy?.Type).toBe('AWS::SQS::QueuePolicy');
    expect(policy?.Properties).toMatchObject({
      Queues: [{ Ref: 'OrderEventsDeadLetterQueue' }],
      PolicyDocument: {
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'events.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: { 'Fn::GetAtt': ['OrderEventsDeadLetterQueue', 'Arn'] },
            Condition: {
              ArnEquals: {
                'aws:SourceArn': {
                  'Fn::GetAtt': ['OrderProcessingStateMachineOrderFileUploaded', 'Arn'],
                },
              },
            },
          },
        ],
      },
    });
  });

  it('no longer has the Phase 0 placeholder output for ReportScheduleState', () => {
    expect(template.Outputs).not.toHaveProperty('ReportScheduleState');
    expect(template.Outputs).toHaveProperty('DailyReportStateMachineArn');
  });
});
