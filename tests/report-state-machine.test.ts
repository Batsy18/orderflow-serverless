import { describe, expect, it } from 'vitest';
import {
  hasOrders,
  NO_ORDERS_NOTE,
  reportKey,
  summarizeOrders,
  type ReportRecord,
} from '../src/domain/report';
import { allStates, loadAsl, placeholdersOf } from './helpers/asl';
import { runPath, type Scenario, type TaskOutcome } from './helpers/asl-sim';
import { loadTemplate } from './helpers/template';

// Contract test between statemachines/daily-report.asl.json, template.yaml and the code, plus
// a walk through every path with the JSONata simulator (tests/helpers/asl-sim.ts).

const { text: aslText, asl } = loadAsl('daily-report.asl.json');
const template = loadTemplate();
type Policy = Record<string, unknown>;
const machine = template.Resources.DailyReportStateMachine;
const machineProps = machine?.Properties as {
  Type: string;
  DefinitionSubstitutions: Record<string, unknown>;
  Policies: Policy[];
  Logging: { Level: string; Destinations: { CloudWatchLogsLogGroup: { LogGroupArn: unknown } }[] };
  Tracing: { Enabled: boolean };
};
const states = allStates(asl);
const top = asl.States;

const S3_PUT = 'arn:aws:states:::aws-sdk:s3:putObject';

interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}
const statements = machineProps.Policies.flatMap(
  (p) => (p.Statement as Statement[] | undefined) ?? [],
);

describe('daily-report ASL contract', () => {
  it('is a Standard state machine in JSONata, with ALL-level logging and X-Ray', () => {
    expect(asl.QueryLanguage).toBe('JSONata');
    expect(machineProps.Type).toBe('STANDARD');
    expect(machineProps.Logging.Level).toBe('ALL');
    expect(machineProps.Logging.Destinations[0]?.CloudWatchLogsLogGroup.LogGroupArn).toEqual({
      'Fn::GetAtt': ['DailyReportLogGroup', 'Arn'],
    });
    expect(machineProps.Tracing.Enabled).toBe(true);
    const logGroup = template.Resources.DailyReportLogGroup?.Properties;
    expect(logGroup?.RetentionInDays).toBe(14);
    expect(logGroup?.LogGroupName).toEqual({
      'Fn::Sub': '/aws/vendedlogs/states/orderflow-${Stage}-daily-report',
    });
  });

  it('every ${placeholder} is a DefinitionSubstitution, each pointing at an existing resource', () => {
    expect(placeholdersOf(aslText)).toEqual(
      Object.keys(machineProps.DefinitionSubstitutions).sort(),
    );
    for (const [key, value] of Object.entries(machineProps.DefinitionSubstitutions)) {
      const v = value as { 'Fn::GetAtt'?: string[]; Ref?: string };
      const resource = v['Fn::GetAtt']?.[0] ?? v.Ref;
      expect(template.Resources[resource as string], `${key} -> ${resource}`).toBeDefined();
    }
  });

  it('least privilege: invokes only build-report and may only PutObject under reports/', () => {
    const templatesUsed = machineProps.Policies.flatMap((p) =>
      Object.keys(p).filter((k) => k !== 'Statement'),
    );
    expect(templatesUsed).toEqual(['LambdaInvokePolicy']);
    expect(machineProps.Policies[0]).toEqual({
      LambdaInvokePolicy: { FunctionName: { Ref: 'BuildReportFunction' } },
    });

    const s3 = statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:')));
    expect(s3).toEqual([
      {
        Effect: 'Allow',
        Action: 's3:PutObject',
        Resource: { 'Fn::Sub': '${DataBucket.Arn}/reports/*' },
      },
    ]);
    // The only wildcard resource is the logging/X-Ray statement, as in the order workflow.
    const wildcard = statements.filter((s) => s.Resource === '*');
    for (const action of wildcard.flatMap((s) => [s.Action].flat())) {
      expect(action, action).toMatch(/^(logs|xray):/);
    }
  });

  it('only retries/catches States.*, Lambda.* or S3.* errors', () => {
    const names = states.flatMap(({ state }) =>
      [...(state.Retry ?? []), ...(state.Catch ?? [])].flatMap((r) => r.ErrorEquals),
    );
    for (const name of names) expect(name, name).toMatch(/^(States|Lambda|S3)\./);
  });

  it('every Next/Choice/Catch target exists', () => {
    for (const { name, state, scope } of states) {
      const targets = [
        state.Next,
        state.Default,
        ...(state.Choices ?? []).map((c) => c.Next),
        ...(state.Catch ?? []).map((c) => c.Next),
      ].filter((t): t is string => t !== undefined);
      for (const target of targets) {
        expect(scope.States[target], `${name} -> ${target}`).toBeDefined();
      }
    }
  });

  it('has the planned shape: Lambda task, Choice, direct S3 task, Succeed, Fail', () => {
    expect(Object.entries(top).map(([name, s]) => [name, s.Type])).toEqual([
      ['Build Report', 'Task'],
      ['Has Orders?', 'Choice'],
      ['Put Report', 'Task'],
      ['Report Written', 'Succeed'],
      ['Report Failed', 'Fail'],
    ]);
    expect(top['Build Report']?.Resource).toBe('arn:aws:states:::lambda:invoke');
    expect(top['Put Report']?.Resource).toBe(S3_PUT);
    // Both branches of the Choice write a report.
    expect(top['Has Orders?']?.Choices?.map((c) => c.Next)).toEqual(['Put Report', 'Put Report']);
  });

  it('every Task retries transient errors and sends States.ALL to Report Failed', () => {
    const retried = (name: string) => top[name]?.Retry?.flatMap((r) => r.ErrorEquals) ?? [];
    expect(retried('Build Report')).toContain('Lambda.TooManyRequestsException');
    expect(retried('Put Report')).toEqual([
      'S3.S3Exception',
      'S3.SdkClientException',
      'States.TaskFailed',
    ]);
    for (const [name, state] of Object.entries(top).filter(([, s]) => s.Type === 'Task')) {
      expect(state.Catch?.at(-1), name).toMatchObject({
        ErrorEquals: ['States.ALL'],
        Next: 'Report Failed',
      });
    }
  });

  it('writes JSON to the bucket with the empty-period note the domain defines', () => {
    expect(top['Put Report']?.Arguments).toMatchObject({
      Bucket: '${DataBucketName}',
      ContentType: 'application/json',
    });
    expect(aslText).toContain(`'note': '${NO_ORDERS_NOTE}'`);
  });
});

// ---------------------------------------------------------------------------
// Paths: Build Report's stubbed result comes from the real domain functions.
// ---------------------------------------------------------------------------

const START_TIME = '2026-12-14T14:05:00.123Z';
const buildResult = (records: ReportRecord[]): TaskOutcome => {
  const report = summarizeOrders(
    records,
    { start: '2026-12-14T14:00:00.123Z', end: START_TIME },
    '2026-12-14T14:05:01.000Z',
  );
  return {
    result: {
      Payload: { report, reportKey: reportKey(START_TIME), hasOrders: hasOrders(report) },
    },
  };
};
const scenario = (tasks: Scenario['tasks']): Scenario => ({
  input: { windowMinutes: 5 },
  tasks: { 'Put Report': { result: { ETag: '"etag"' } }, ...tasks },
});
const bodyOf = (args: Record<string, unknown>) =>
  (args['Put Report'] as { Body: Record<string, unknown> }).Body;

describe('daily-report paths (every expression must return a value)', () => {
  const visited = new Set<string>();
  const run = async (s: Scenario) => {
    const outcome = await runPath(asl, s);
    outcome.path.forEach((name) => visited.add(name));
    return outcome;
  };

  it('a period with orders: report written without a note', async () => {
    const { path, args, output } = await run(
      scenario({
        'Build Report': buildResult([
          { SK: 'META', status: 'CONFIRMED', totalAmount: 48600 },
          { SK: 'META', status: 'REJECTED', rejectionReason: 'OUT_OF_STOCK' },
        ]),
      }),
    );
    expect(path).toEqual(['Build Report', 'Has Orders?', 'Put Report', 'Report Written']);
    // The window ends at the execution's start time, so a retry reports on the same window.
    expect(args['Build Report']).toEqual({ windowMinutes: 5, now: START_TIME });
    expect(args['Put Report']).toMatchObject({
      Bucket: '${DataBucketName}',
      Key: 'reports/2026-12-14/report-2026-12-14T14-05-00.123Z.json',
      ContentType: 'application/json',
    });
    const body = bodyOf(args);
    expect(body).toMatchObject({
      totalProcessed: 2,
      confirmed: 1,
      rejected: 1,
      totalRevenue: 48600,
    });
    expect(body).not.toHaveProperty('note');
    expect(output).toEqual({
      bucket: '${DataBucketName}',
      reportKey: 'reports/2026-12-14/report-2026-12-14T14-05-00.123Z.json',
      hasOrders: true,
      totalProcessed: 2,
    });
  });

  it('a scheduled run: the window ends at the planned time from EventBridge Scheduler', async () => {
    const scheduledTime = '2026-12-14T14:05:00Z';
    const { path, args } = await run({
      ...scenario({ 'Build Report': buildResult([]) }),
      input: { windowMinutes: 5, scheduledTime },
    });
    expect(path.at(-1)).toBe('Report Written');
    expect(args['Build Report']).toEqual({ windowMinutes: 5, now: scheduledTime });
  });

  it('an empty period: the report is still written, with the note', async () => {
    const { path, args, output } = await run(scenario({ 'Build Report': buildResult([]) }));
    expect(path).toEqual(['Build Report', 'Has Orders?', 'Put Report', 'Report Written']);
    expect(bodyOf(args)).toMatchObject({
      totalProcessed: 0,
      totalRevenue: 0,
      note: NO_ORDERS_NOTE,
    });
    expect(output).toMatchObject({ hasOrders: false, totalProcessed: 0 });
  });

  it('passes the report to S3 as an object, never as a pre-serialized string', async () => {
    // Step Functions serializes an object Body as JSON. A string Body (e.g. from $string()) is
    // serialized again and lands in S3 as a quoted, escaped JSON string - seen in the first
    // deployed smoke test on 2026-12-14.
    const { args } = await run(scenario({ 'Build Report': buildResult([]) }));
    const body: unknown = (args['Put Report'] as { Body: unknown }).Body;
    expect(typeof body).toBe('object');
    expect(top['Put Report']?.Arguments?.Body).toBe('{% $reportBody %}');
  });

  it('unexpected errors end in Report Failed, even without a Cause', async () => {
    const lambda = await run(
      scenario({ 'Build Report': { error: { Error: 'Lambda.Unknown', Cause: 'boom' } } }),
    );
    expect(lambda.path).toEqual(['Build Report', 'Report Failed']);
    expect(lambda.output).toEqual({ error: 'Lambda.Unknown', cause: 'boom' });

    const s3 = await run(
      scenario({
        'Build Report': buildResult([]),
        'Put Report': { error: { Error: 'S3.AccessDeniedException' } },
      }),
    );
    expect(s3.path.at(-1)).toBe('Report Failed');
    expect(s3.output).toEqual({ error: 'S3.AccessDeniedException', cause: 'No cause reported' });
  });

  it('the paths above visit every top-level state', () => {
    expect([...visited].sort()).toEqual(Object.keys(top).sort());
  });
});
