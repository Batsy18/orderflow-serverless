import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse, type CollectionTag, type ScalarTag } from 'yaml';

// template.yaml uses CloudFormation short-form tags (!Ref, !GetAtt, !Sub, ...). A plain YAML
// parser throws on unknown tags, so each one is mapped to its long form ({ "Fn::Sub": ... }).

const INTRINSICS = [
  'Base64',
  'Cidr',
  'FindInMap',
  'GetAZs',
  'ImportValue',
  'Join',
  'Select',
  'Split',
  'Sub',
  'Transform',
  'And',
  'Equals',
  'If',
  'Not',
  'Or',
] as const;

type Tag = ScalarTag | CollectionTag;
const toJson = (node: unknown): unknown =>
  typeof (node as { toJSON?: unknown })?.toJSON === 'function'
    ? (node as { toJSON: () => unknown }).toJSON()
    : node;

const cfnTags: Tag[] = [
  { tag: '!Ref', resolve: (value: string) => ({ Ref: value }) },
  { tag: '!Condition', resolve: (value: string) => ({ Condition: value }) },
  { tag: '!GetAtt', resolve: (value: string) => ({ 'Fn::GetAtt': value.split('.') }) },
  {
    tag: '!GetAtt',
    collection: 'seq',
    resolve: (seq) => ({ 'Fn::GetAtt': toJson(seq) }),
  },
  ...INTRINSICS.flatMap((name): Tag[] => [
    { tag: `!${name}`, resolve: (value: string) => ({ [`Fn::${name}`]: value }) },
    {
      tag: `!${name}`,
      collection: 'seq',
      resolve: (seq) => ({ [`Fn::${name}`]: toJson(seq) }),
    },
    {
      tag: `!${name}`,
      collection: 'map',
      resolve: (map) => ({ [`Fn::${name}`]: toJson(map) }),
    },
  ]),
];

interface Resource {
  Type: string;
  Properties?: Record<string, unknown>;
  Metadata?: { BuildMethod?: string; BuildProperties?: Record<string, unknown> };
}
interface Template {
  Globals: { Function: Record<string, unknown> };
  Parameters: Record<string, { Default?: string }>;
  Resources: Record<string, Resource>;
}

const template = parse(readFileSync(new URL('../template.yaml', import.meta.url), 'utf8'), {
  customTags: cfnTags,
}) as Template;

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
