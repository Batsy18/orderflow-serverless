import type { GetScheduleCommandOutput } from '@aws-sdk/client-scheduler';
import { describe, expect, it } from 'vitest';
import {
  buildUpdateRequest,
  describeSchedule,
  parseScheduleArgs,
  targetState,
} from '../../scripts/lib/schedule-core';

const current: GetScheduleCommandOutput = {
  $metadata: {},
  Arn: 'arn:aws:scheduler:eu-north-1:000000000000:schedule/default/orderflow-dev-report',
  Name: 'orderflow-dev-report',
  GroupName: 'default',
  Description: 'Starts the report workflow.',
  ScheduleExpression: 'rate(5 minutes)',
  ScheduleExpressionTimezone: 'Europe/Istanbul',
  FlexibleTimeWindow: { Mode: 'OFF' },
  State: 'DISABLED',
  Target: {
    Arn: 'arn:aws:states:eu-north-1:000000000000:stateMachine:report',
    RoleArn: 'arn:aws:iam::000000000000:role/scheduler-role',
    Input: '{"windowMinutes": 5}',
    RetryPolicy: { MaximumRetryAttempts: 185, MaximumEventAgeInSeconds: 86400 },
  },
  ActionAfterCompletion: 'NONE',
  CreationDate: new Date('2026-12-14T00:00:00Z'),
  LastModificationDate: new Date('2026-12-14T00:00:00Z'),
};

describe('parseScheduleArgs', () => {
  it('accepts exactly one of on, off, status', () => {
    expect(parseScheduleArgs(['on'])).toBe('on');
    expect(parseScheduleArgs(['off'])).toBe('off');
    expect(parseScheduleArgs(['status'])).toBe('status');
    expect(() => parseScheduleArgs([])).toThrow(/Usage/);
    expect(() => parseScheduleArgs(['enable'])).toThrow(/Usage/);
    expect(() => parseScheduleArgs(['on', 'now'])).toThrow(/Usage/);
  });

  it('maps on/off to the Scheduler states', () => {
    expect(targetState('on')).toBe('ENABLED');
    expect(targetState('off')).toBe('DISABLED');
  });
});

describe('buildUpdateRequest', () => {
  it('keeps every field of the schedule and changes only State', () => {
    const request = buildUpdateRequest(current, 'ENABLED');
    expect(request).toEqual({
      Name: 'orderflow-dev-report',
      GroupName: 'default',
      Description: 'Starts the report workflow.',
      ScheduleExpression: 'rate(5 minutes)',
      ScheduleExpressionTimezone: 'Europe/Istanbul',
      StartDate: undefined,
      EndDate: undefined,
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: current.Target,
      KmsKeyArn: undefined,
      ActionAfterCompletion: 'NONE',
      State: 'ENABLED',
    });
  });

  it('does not send read-only fields (Arn, dates)', () => {
    const request = buildUpdateRequest(current, 'DISABLED');
    expect(request).not.toHaveProperty('Arn');
    expect(request).not.toHaveProperty('CreationDate');
    expect(request).not.toHaveProperty('LastModificationDate');
  });

  it('refuses to update when a required field is missing', () => {
    expect(() => buildUpdateRequest({ ...current, Target: undefined }, 'ENABLED')).toThrow(
      /incomplete/,
    );
  });
});

describe('describeSchedule', () => {
  it('shows the state, expression, time zone and input without any ARN', () => {
    const text = describeSchedule(current);
    expect(text).toContain('DISABLED');
    expect(text).toContain('rate(5 minutes) (Europe/Istanbul)');
    expect(text).toContain('{"windowMinutes": 5}');
    expect(text).not.toContain('arn:');
  });
});
