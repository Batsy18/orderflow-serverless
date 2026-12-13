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
});
