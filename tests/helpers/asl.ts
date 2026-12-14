import { readFileSync } from 'node:fs';

// Shared by the contract tests of both state machines: load an ASL file and list its states.

export interface State {
  Type: string;
  Comment?: string;
  Next?: string;
  Default?: string;
  End?: boolean;
  Resource?: string;
  Arguments?: Record<string, unknown>;
  Assign?: Record<string, unknown>;
  Output?: unknown;
  Choices?: { Condition: string; Next: string; Assign?: Record<string, unknown> }[];
  Retry?: { ErrorEquals: string[]; [field: string]: unknown }[];
  Catch?: { ErrorEquals: string[]; Next: string; Assign?: Record<string, unknown> }[];
  Branches?: Machine[];
  ItemProcessor?: Machine;
  ItemSelector?: Record<string, unknown>;
  MaxConcurrency?: number;
}
export interface Machine {
  StartAt: string;
  States: Record<string, State>;
}

/** Reads statemachines/<file>: the raw text (for ${placeholders}) and the parsed machine. */
export function loadAsl(file: string): { text: string; asl: Machine & { QueryLanguage: string } } {
  const text = readFileSync(new URL(`../../statemachines/${file}`, import.meta.url), 'utf8');
  return { text, asl: JSON.parse(text) as Machine & { QueryLanguage: string } };
}

/** Every state, with the machine (scope) it belongs to. */
export function allStates(machine: Machine): { name: string; state: State; scope: Machine }[] {
  return Object.entries(machine.States).flatMap(([name, state]) => [
    { name, state, scope: machine },
    ...(state.Branches ?? []).flatMap(allStates),
    ...(state.ItemProcessor ? allStates(state.ItemProcessor) : []),
  ]);
}

/** The ${placeholders} of an ASL text. */
export const placeholdersOf = (text: string): string[] =>
  [...new Set([...text.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1] as string))].sort();
