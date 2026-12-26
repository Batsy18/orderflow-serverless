// Post-build step, run by `npm run build` after `sam build`: rewrites the `sources` of every
// source map in .aws-sam/build so they are project-relative (src/..., node_modules/...) instead of
// pointing into SAM's temporary build directory. See scripts/lib/sourcemap-paths.ts for why.
//
//   npm run build                 sam build && tsx scripts/fix-sourcemaps.ts
//   tsx scripts/fix-sourcemaps.ts [buildDir]    default .aws-sam/build
//
// Local files only; no AWS calls. Exits with code 1 if a source path cannot be resolved, so a
// local path can never slip into a deployment unnoticed.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rewriteSourceMap, type SourceMap } from './lib/sourcemap-paths';

function findMaps(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return findMaps(path);
    return name.endsWith('.map') ? [path] : [];
  });
}

function main() {
  const buildDir = process.argv[2] ?? join('.aws-sam', 'build');
  const maps = findMaps(buildDir);
  if (maps.length === 0) {
    console.error(`No source maps found under ${buildDir}. Run sam build first.`);
    process.exit(1);
  }

  let failed = false;
  for (const file of maps) {
    const { map, changed, unresolved } = rewriteSourceMap(
      JSON.parse(readFileSync(file, 'utf8')) as SourceMap,
    );
    writeFileSync(file, JSON.stringify(map));
    console.log(`${file}: ${changed} of ${map.sources.length} sources made project-relative`);
    if (unresolved.length > 0) {
      failed = true;
      console.error(`  could not resolve ${unresolved.length}, e.g. ${unresolved[0]}`);
    }
  }
  if (failed) process.exit(1);
}

main();
