import type { IndexEntry } from '../../../domain/git-index/index.js';
import { escapedPathOf } from '../../../domain/git-index/index-path-key.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfReachable } from './fs-probes.js';
import { joinPath } from './join-working-tree-path.js';
import { lazily } from './lazily.js';

/** Whether something the index tracks under a name that is not UTF-8 stands beneath a directory. */
export type TrackedRawProbe = (absDir: string) => Promise<boolean>;

/**
 * No check compares such a file with its entry, so its edits are unknown: it is content to keep,
 * even in a directory the ignore rules let go.
 */
export const createTrackedRawProbe = (
  ctx: Context,
  workdir: string,
  entriesOf: () => Promise<Iterable<IndexEntry>>,
): TrackedRawProbe => {
  const rawPaths = lazily(async () =>
    [...(await entriesOf())]
      .map(escapedPathOf)
      .filter(hasEscapedBytes)
      .map((path) => joinPath(workdir, path)),
  );
  return async (absDir) => {
    if (ctx.fs.holdsRawBytes !== true) return false;
    for (const path of await rawPaths()) {
      if (!path.startsWith(`${absDir}/`)) continue;
      if ((await lstatIfReachable(ctx.fs, path)) !== undefined) return true;
    }
    return false;
  };
};
