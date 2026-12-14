import { readFileSync } from 'node:fs';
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

export interface Resource {
  Type: string;
  Properties?: Record<string, unknown>;
  Metadata?: { BuildMethod?: string; BuildProperties?: Record<string, unknown> };
}
export interface Template {
  Globals: { Function: Record<string, unknown> };
  Parameters: Record<string, { Type?: string; Default?: string | number; MinValue?: number }>;
  Resources: Record<string, Resource>;
  Outputs: Record<string, { Value: unknown }>;
}

export function loadTemplate(): Template {
  return parse(readFileSync(new URL('../../template.yaml', import.meta.url), 'utf8'), {
    customTags: cfnTags,
  }) as Template;
}
