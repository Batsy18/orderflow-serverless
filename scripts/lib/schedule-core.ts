import type {
  GetScheduleCommandOutput,
  ScheduleState,
  UpdateScheduleCommandInput,
} from '@aws-sdk/client-scheduler';

// Pure helpers for scripts/schedule.ts (unit-tested in tests/scripts/schedule.test.ts).

export type ScheduleCommand = 'on' | 'off' | 'status';

export const SCHEDULE_USAGE = 'Usage: npm run schedule -- on|off|status';

export function parseScheduleArgs(argv: readonly string[]): ScheduleCommand {
  const [command, ...rest] = argv;
  if (rest.length > 0 || (command !== 'on' && command !== 'off' && command !== 'status')) {
    throw new Error(SCHEDULE_USAGE);
  }
  return command;
}

export const targetState = (command: 'on' | 'off'): ScheduleState =>
  command === 'on' ? 'ENABLED' : 'DISABLED';

/**
 * UpdateSchedule replaces the whole schedule: a field left out is reset to its default (e.g. the
 * time zone would fall back to UTC and the input would be dropped). So the request copies every
 * field of the current schedule and changes only State.
 */
export function buildUpdateRequest(
  current: GetScheduleCommandOutput,
  state: ScheduleState,
): UpdateScheduleCommandInput {
  const { Name, ScheduleExpression, FlexibleTimeWindow, Target } = current;
  if (!Name || !ScheduleExpression || !FlexibleTimeWindow || !Target) {
    throw new Error('GetSchedule returned an incomplete schedule; refusing to update it');
  }
  return {
    Name,
    GroupName: current.GroupName,
    Description: current.Description,
    ScheduleExpression,
    ScheduleExpressionTimezone: current.ScheduleExpressionTimezone,
    StartDate: current.StartDate,
    EndDate: current.EndDate,
    FlexibleTimeWindow,
    Target,
    KmsKeyArn: current.KmsKeyArn,
    ActionAfterCompletion: current.ActionAfterCompletion,
    State: state,
  };
}

/** Human-readable summary for `status` (no ARNs: they contain the account ID). */
export function describeSchedule(schedule: GetScheduleCommandOutput): string {
  return [
    `Schedule:  ${schedule.Name ?? '?'} (group ${schedule.GroupName ?? 'default'})`,
    `State:     ${schedule.State ?? '?'}`,
    `When:      ${schedule.ScheduleExpression ?? '?'} (${schedule.ScheduleExpressionTimezone ?? 'UTC'})`,
    `Input:     ${schedule.Target?.Input ?? '(none)'}`,
  ].join('\n');
}
