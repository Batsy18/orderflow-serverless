import jsonata from 'jsonata';

// A tiny, test-only interpreter for the JSONata subset our ASL uses. It walks one path through
// the state machine with stubbed task results and evaluates every expression on the way exactly
// where Step Functions would: Arguments, ItemSelector, Items, Choice conditions, Assign (state,
// Choice rule and Catch), Output, and the Fail state's Error/Cause.
//
// Why: in JSONata mode Step Functions fails the state (States.QueryEvaluationError) when a field's
// expression returns nothing (undefined), and a Choice condition must return a boolean. The
// jsonata library alone just returns undefined, so these rules are checked here.

export interface AslState {
  Type: string;
  Next?: string;
  Default?: string;
  End?: boolean;
  Resource?: string;
  Arguments?: unknown;
  Assign?: Record<string, unknown>;
  Output?: unknown;
  Items?: unknown;
  ItemSelector?: unknown;
  Choices?: { Condition: string; Next: string; Assign?: Record<string, unknown> }[];
  Catch?: { ErrorEquals: string[]; Next: string; Assign?: Record<string, unknown> }[];
  Branches?: AslMachine[];
  ItemProcessor?: AslMachine;
  Error?: string;
  Cause?: string;
}
export interface AslMachine {
  StartAt: string;
  States: Record<string, AslState>;
}

/** What a Task returns in this scenario: a result (`{ Payload }` for Lambda) or an error. */
export type TaskOutcome = { result: unknown } | { error: { Error: string; Cause?: string } };

export interface Scenario {
  /** Execution input (what the EventBridge InputTransformer sends). */
  input: unknown;
  /** Outcome per Task name. The Parallel state takes [itemCheckPayloads, customerCheckPayload]. */
  tasks: Record<string, TaskOutcome>;
}

export interface PathResult {
  /** Top-level states in visiting order, ending with the terminal state. */
  path: string[];
  /** Final variables. */
  vars: Record<string, unknown>;
  /** What each top-level Task on the path sends: the Lambda Payload, or the whole Arguments. */
  args: Record<string, unknown>;
  /** The Succeed state's output, or the Fail state's error and cause. */
  output: unknown;
}

const context = {
  Execution: {
    Id: 'arn:aws:states:eu-north-1:000000000000:execution:sm:exec-1',
    Name: 'exec-1',
    StartTime: '2026-12-14T14:05:00.123Z',
  },
};

/** Thrown when an expression breaks one of the Step Functions rules above. */
export class AslEvaluationError extends Error {
  override name = 'AslEvaluationError';
}

async function evaluateText(
  text: string,
  where: string,
  vars: Record<string, unknown>,
  states: Record<string, unknown>,
): Promise<unknown> {
  const match = /^\{%([\s\S]*)%\}$/.exec(text);
  if (!match) return text;
  const bindings = {
    ...vars,
    states: { context, ...states },
    parse: (s: string) => JSON.parse(s) as unknown,
  };
  const value: unknown = await jsonata(match[1] ?? '').evaluate({}, bindings);
  if (value === undefined) {
    throw new AslEvaluationError(`${where}: '${text}' returned nothing (undefined)`);
  }
  // jsonata marks result arrays with an extra `sequence` flag; normalise to plain JSON.
  return JSON.parse(JSON.stringify(value)) as unknown;
}

/** Evaluates a field template: strings with {% %} are expressions, objects/arrays recurse. */
export async function evaluateField(
  field: unknown,
  where: string,
  vars: Record<string, unknown>,
  states: Record<string, unknown>,
): Promise<unknown> {
  if (typeof field === 'string') return evaluateText(field, where, vars, states);
  if (Array.isArray(field)) {
    return Promise.all(field.map((item, i) => evaluateField(item, `${where}[${i}]`, vars, states)));
  }
  if (field !== null && typeof field === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(field)) {
      out[key] = await evaluateField(value, `${where}/${key}`, vars, states);
    }
    return out;
  }
  return field;
}

async function evaluateAssign(
  assign: Record<string, unknown> | undefined,
  where: string,
  vars: Record<string, unknown>,
  states: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!assign) return {};
  return (await evaluateField(assign, `${where}/Assign`, vars, states)) as Record<string, unknown>;
}

function outcomeOf(scenario: Scenario, name: string): TaskOutcome {
  const outcome = scenario.tasks[name];
  if (!outcome) throw new Error(`scenario has no outcome for task '${name}'`);
  return outcome;
}

/** Runs the Parallel state's branches: Map over the items plus the customer check. */
async function runParallel(
  name: string,
  state: AslState,
  input: unknown,
  scenario: Scenario,
  vars: Record<string, unknown>,
): Promise<unknown[]> {
  const [itemPayloads, customerPayload] = (scenario.tasks[name] as { result: unknown[] })
    .result as [unknown[], unknown];
  const results: unknown[] = [];
  for (const branch of state.Branches ?? []) {
    const start = branch.States[branch.StartAt] as AslState;
    if (start.Type === 'Map') {
      const items = (await evaluateField(start.Items, `${branch.StartAt}/Items`, vars, {
        input,
      })) as unknown[];
      if (items.length !== itemPayloads.length) {
        throw new Error(
          `${name}: scenario has ${itemPayloads.length} item checks for ${items.length} items`,
        );
      }
      const inner = start.ItemProcessor as AslMachine;
      const task = inner.States[inner.StartAt] as AslState;
      const outputs: unknown[] = [];
      for (const [i, item] of items.entries()) {
        const mapContext = { ...context, Map: { Item: { Index: i, Value: item } } };
        const selected = await evaluateField(
          start.ItemSelector,
          `${branch.StartAt}/ItemSelector`,
          vars,
          { input, context: mapContext },
        );
        await evaluateField(task.Arguments, `${inner.StartAt}/Arguments`, vars, {
          input: selected,
        });
        const result = { Payload: itemPayloads[i] };
        outputs.push(
          await evaluateField(task.Output, `${inner.StartAt}/Output`, vars, {
            input: selected,
            result,
          }),
        );
      }
      results.push(outputs);
    } else {
      await evaluateField(start.Arguments, `${branch.StartAt}/Arguments`, vars, { input });
      results.push(
        await evaluateField(start.Output, `${branch.StartAt}/Output`, vars, {
          input,
          result: { Payload: customerPayload },
        }),
      );
    }
  }
  return results;
}

/** Walks the top level of `machine` from StartAt to a Succeed or Fail state. */
export async function runPath(machine: AslMachine, scenario: Scenario): Promise<PathResult> {
  const path: string[] = [];
  const args: Record<string, unknown> = {};
  let vars: Record<string, unknown> = {};
  let input = scenario.input;
  let name = machine.StartAt;

  for (let step = 0; step < 50; step++) {
    const state = machine.States[name];
    if (!state) throw new Error(`unknown state '${name}'`);
    path.push(name);

    if (state.Type === 'Succeed') {
      const output =
        state.Output === undefined
          ? input
          : await evaluateField(state.Output, `${name}/Output`, vars, { input });
      return { path, vars, args, output };
    }

    if (state.Type === 'Fail') {
      const error = await evaluateField(state.Error, `${name}/Error`, vars, { input });
      const cause = await evaluateField(state.Cause, `${name}/Cause`, vars, { input });
      for (const [field, value] of [
        ['Error', error],
        ['Cause', cause],
      ] as const) {
        if (typeof value !== 'string') {
          throw new AslEvaluationError(`${name}/${field} must be a string`);
        }
      }
      return { path, vars, args, output: { error, cause } };
    }

    if (state.Type === 'Choice') {
      let next = state.Default;
      for (const [i, rule] of (state.Choices ?? []).entries()) {
        const where = `${name}/Choices[${i}]`;
        const matched = await evaluateText(rule.Condition, `${where}/Condition`, vars, { input });
        if (typeof matched !== 'boolean') {
          throw new AslEvaluationError(`${where}/Condition must return a boolean`);
        }
        if (matched) {
          vars = { ...vars, ...(await evaluateAssign(rule.Assign, where, vars, { input })) };
          next = rule.Next;
          break;
        }
      }
      if (!next) throw new AslEvaluationError(`${name}: no rule matched and there is no Default`);
      name = next;
      continue;
    }

    // Task or Parallel.
    let result: unknown;
    if (state.Type === 'Parallel') {
      const branchInput = await evaluateField(state.Arguments, `${name}/Arguments`, vars, {
        input,
      });
      result = await runParallel(name, state, branchInput, scenario, vars);
    } else {
      const evaluated = (await evaluateField(state.Arguments, `${name}/Arguments`, vars, {
        input,
      })) as Record<string, unknown>;
      args[name] = 'Payload' in evaluated ? evaluated.Payload : evaluated;
      const outcome = outcomeOf(scenario, name);
      if ('error' in outcome) {
        const catcher = state.Catch?.find(
          (c) =>
            c.ErrorEquals.includes(outcome.error.Error) || c.ErrorEquals.includes('States.ALL'),
        );
        if (!catcher) throw new Error(`${name}: nothing catches ${outcome.error.Error}`);
        const states = { input, errorOutput: outcome.error };
        vars = {
          ...vars,
          ...(await evaluateAssign(catcher.Assign, `${name}/Catch`, vars, states)),
        };
        input = outcome.error;
        name = catcher.Next;
        continue;
      }
      result = outcome.result;
    }

    // Assign and Output both see the variables as they were before this state's Assign.
    const states = { input, result };
    const assigned = await evaluateAssign(state.Assign, name, vars, states);
    input =
      state.Output === undefined
        ? result
        : await evaluateField(state.Output, `${name}/Output`, vars, states);
    vars = { ...vars, ...assigned };
    if (!state.Next) throw new Error(`${name} has no Next`);
    name = state.Next;
  }
  throw new Error('path did not terminate within 50 states');
}
