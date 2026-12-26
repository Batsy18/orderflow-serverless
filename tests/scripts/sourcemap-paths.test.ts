import { describe, expect, it } from 'vitest';
import {
  isLeakyPath,
  projectRelativeSource,
  rewriteSourceMap,
  type SourceMap,
} from '../../scripts/lib/sourcemap-paths';

const WIN = '../../../../../Users/someone/AppData/Local/Temp/tmpjhnvw52k/';
const LINUX = '../../../../tmp/tmpab12_cd/';

describe('projectRelativeSource', () => {
  it('cuts a Windows scratch-directory path down to the project path', () => {
    expect(projectRelativeSource(`${WIN}src/lib/errors.ts`)).toBe('src/lib/errors.ts');
    expect(projectRelativeSource(`${WIN}node_modules/@aws-sdk/client-s3/dist-es/index.js`)).toBe(
      'node_modules/@aws-sdk/client-s3/dist-es/index.js',
    );
  });

  it('handles a Linux /tmp scratch directory (the "tmp" folder itself is not the scratch dir)', () => {
    expect(projectRelativeSource(`${LINUX}src/functions/load-order/handler.ts`)).toBe(
      'src/functions/load-order/handler.ts',
    );
  });

  it('handles backslashes and absolute paths', () => {
    expect(projectRelativeSource('C:\\Users\\x\\Temp\\tmpq1w2e3r4\\src\\domain\\order.ts')).toBe(
      'src/domain/order.ts',
    );
    expect(projectRelativeSource('/home/ci/work/project/src/lib/types.ts')).toBe(
      'src/lib/types.ts',
    );
  });

  it('keeps a package whose name looks like a scratch dir intact', () => {
    expect(projectRelativeSource(`${WIN}node_modules/tmpfile/lib/index.js`)).toBe(
      'node_modules/tmpfile/lib/index.js',
    );
    expect(projectRelativeSource('/home/tmpdev/AppData/tmpk2j3/src/lib/dynamo.ts')).toBe(
      'src/lib/dynamo.ts',
    );
  });

  it('returns project-relative paths unchanged and gives up on unknown layouts', () => {
    expect(projectRelativeSource('src/lib/logger.ts')).toBe('src/lib/logger.ts');
    expect(projectRelativeSource('../../somewhere/else.js')).toBeUndefined();
  });
});

describe('isLeakyPath', () => {
  it('flags paths that leave the build folder or are absolute', () => {
    expect(isLeakyPath('../x.ts')).toBe(true);
    expect(isLeakyPath('/abs/x.ts')).toBe(true);
    expect(isLeakyPath('D:/abs/x.ts')).toBe(true);
    expect(isLeakyPath('src/x.ts')).toBe(false);
  });
});

describe('rewriteSourceMap', () => {
  const map: SourceMap = {
    version: 3,
    sourceRoot: '',
    sources: [`${WIN}src/lib/errors.ts`, 'src/already.ts', '../../unknown.js'],
    sourcesContent: ['a', 'b', 'c'],
    names: ['x'],
    mappings: 'AAAA,SAAS;AACT',
  };

  it('rewrites only `sources`, keeps mappings and content, and reports what it could not fix', () => {
    const { map: out, changed, unresolved } = rewriteSourceMap(map);
    expect(out.sources).toEqual(['src/lib/errors.ts', 'src/already.ts', '../../unknown.js']);
    expect(out.mappings).toBe(map.mappings);
    expect(out.sourcesContent).toEqual(map.sourcesContent);
    expect(out.names).toEqual(map.names);
    expect(out).not.toHaveProperty('sourceRoot');
    expect(changed).toBe(1);
    expect(unresolved).toEqual(['../../unknown.js']);
  });

  it('gives the same output for two builds that differ only in the scratch directory', () => {
    const other = {
      ...map,
      sources: map.sources.map((s) => s.replace('tmpjhnvw52k', 'tmpzz99yy88')),
    };
    expect(JSON.stringify(rewriteSourceMap(other).map)).toBe(
      JSON.stringify(rewriteSourceMap(map).map),
    );
  });
});
