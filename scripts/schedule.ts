// Turns the report workflow's EventBridge Scheduler schedule on or off, or shows its state.
//
//   npm run schedule -- status     read-only
//   npm run schedule -- on         for a test or the demo only - turn it off again afterwards!
//   npm run schedule -- off
//
// The next `sam deploy` resets the state to the ReportScheduleState parameter (DISABLED by default).

import {
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import {
  buildUpdateRequest,
  describeSchedule,
  parseScheduleArgs,
  targetState,
} from './lib/schedule-core';
import { explainAwsError, getStackOutputs, region, requireOutput } from './lib/stack';

async function main() {
  const command = parseScheduleArgs(process.argv.slice(2));
  const name = requireOutput(await getStackOutputs(), 'ReportScheduleName');
  const client = new SchedulerClient({ region: region() });
  const current = await client.send(new GetScheduleCommand({ Name: name }));

  if (command === 'status') {
    console.log(describeSchedule(current));
    return;
  }

  const state = targetState(command);
  if (current.State === state) {
    console.log(`${name} is already ${state}; nothing changed.`);
  } else {
    await client.send(new UpdateScheduleCommand(buildUpdateRequest(current, state)));
    console.log(`${name}: ${current.State ?? '?'} -> ${state}`);
  }
  console.log(describeSchedule(await client.send(new GetScheduleCommand({ Name: name }))));
  if (state === 'ENABLED') {
    console.log('\nReminder: reports are now written on every run. Turn it off afterwards:');
    console.log('  npm run schedule -- off');
  }
}

main().catch((error: unknown) => {
  console.error(`Schedule command failed: ${explainAwsError(error)}`);
  process.exitCode = 1;
});
