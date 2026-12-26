// Pure helpers for scripts/fix-sourcemaps.ts.
//
// `sam build` bundles every function with esbuild inside a scratch copy of the project, a fresh
// temp directory such as C:/Users/<name>/AppData/Local/Temp/tmpjhnvw52k (or /tmp/tmpabc123 on
// Linux). esbuild writes each source map's `sources` relative to the output folder, so every
// entry climbs out of .aws-sam/build/<Function>/ into that scratch directory:
//
//   ../../../../../Users/<name>/AppData/Local/Temp/tmpjhnvw52k/src/lib/errors.ts
//
// That leaks the local user path into stack traces in CloudWatch and, because the temp name
// changes on every build, makes the bundles differ from build to build (so every deploy uploads
// all functions again). Rewriting each entry to its path inside the project (src/lib/errors.ts)
// fixes both. Only `sources` changes; `mappings` (the line and column data) is left untouched.

export interface SourceMap {
  version: number;
  sources: string[];
  sourceRoot?: string;
  [key: string]: unknown;
}

/** A scratch directory created by Python's tempfile.mkdtemp(), which SAM uses: "tmp" + random. */
const SCRATCH_DIR = /^tmp[a-z0-9_]+$/i;
/** Top-level folders of the project that can appear in a bundle. */
const PROJECT_ROOTS = new Set(['src', 'node_modules']);

/** True if a source path points outside the build folder or is absolute. */
export function isLeakyPath(source: string): boolean {
  const path = source.replace(/\\/g, '/');
  return path.startsWith('../') || path.startsWith('/') || /^[a-z]:\//i.test(path);
}

/**
 * Returns the path of a source inside the project (e.g. "src/lib/errors.ts"), or undefined if it
 * cannot be determined. Sources that are already project-relative are returned unchanged.
 */
export function projectRelativeSource(source: string): string | undefined {
  if (!isLeakyPath(source)) return source;
  const segments = source.replace(/\\/g, '/').split('/');

  // Preferred: everything after the mkdtemp scratch directory, i.e. the first "tmp..." folder that
  // is directly followed by a project root (so neither a user name such as "tmpdev" nor a package
  // such as node_modules/tmpfile is mistaken for it).
  const scratch = segments.findIndex(
    (segment, i) => SCRATCH_DIR.test(segment) && PROJECT_ROOTS.has(segments[i + 1] ?? ''),
  );
  if (scratch >= 0) return segments.slice(scratch + 1).join('/');

  // Fallback: from the first project root folder onwards.
  const root = segments.findIndex((segment) => PROJECT_ROOTS.has(segment));
  return root >= 0 ? segments.slice(root).join('/') : undefined;
}

export interface RewriteResult {
  map: SourceMap;
  changed: number;
  /** Sources that still point outside the project after the rewrite. */
  unresolved: string[];
}

/** Rewrites every leaky entry of `sources`; all other fields are returned as they were. */
export function rewriteSourceMap(map: SourceMap): RewriteResult {
  let changed = 0;
  const unresolved: string[] = [];
  const sources = map.sources.map((source) => {
    const rewritten = projectRelativeSource(source);
    if (rewritten === undefined) {
      unresolved.push(source);
      return source;
    }
    if (rewritten !== source) changed += 1;
    return rewritten;
  });
  const result: SourceMap = { ...map, sources };
  delete result.sourceRoot;
  return { map: result, changed, unresolved };
}
