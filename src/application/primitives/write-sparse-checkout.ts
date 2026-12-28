/**
 * Write the `.git/info/sparse-checkout` pattern file. The command tier
 * computes the text (via `serializeCone` or raw non-cone lines); this
 * primitive only persists it.
 *
 * @writes
 *   surface: sparseCheckoutFile
 *   kind:    byte-identical
 *   format:  git-sparse-checkout
 */
import { TsgitError } from '../../domain/error.js';
import { encodeEscaped } from '../../domain/objects/encoding.js';
import { resolveWorktreePath } from '../../domain/worktree/resolve-path.js';
import type { Context } from '../../ports/context.js';
import { withLockFile } from './atomic-write.js';
import { lstatIfPresent } from './internal/fs-probes.js';
import { sparseCheckoutPath } from './path-layout.js';

/** git's `resolve_symlink` follows this many links, then takes what it reached. */
const MAX_LINKS = 5;

/** Where the pattern file really is: git locks and replaces the file a link leads to, not the link. */
const writtenPathOf = async ({ fs, layout }: Context): Promise<string> => {
  let path = sparseCheckoutPath(layout.gitDir);
  for (let hop = 0; hop < MAX_LINKS; hop += 1) {
    if ((await lstatIfPresent(fs, path))?.isSymbolicLink !== true) return path;
    path = resolveWorktreePath(path.slice(0, path.lastIndexOf('/')), await fs.readlink(path));
  }
  return path;
};

const patternsLocked = (lockPath: string): TsgitError =>
  new TsgitError({ code: 'RESOURCE_LOCKED', resource: 'sparse-checkout', path: lockPath });

/**
 * Hold `.git/info/sparse-checkout.lock` while `body` runs. `body` receives
 * `replace`, which writes a text in the lock and renames it onto the pattern
 * file. A lock another process holds refuses with `RESOURCE_LOCKED` before
 * `body` starts. The lock is gone once `body` returns or throws, and the file
 * keeps its text unless `replace` succeeded. `.git/info` is created first, so
 * something that stands in its place is not taken for a held lock.
 */
export const withSparsePatternLock = async <T>(
  ctx: Context,
  body: (replace: (text: string) => Promise<void>) => Promise<T>,
): Promise<T> => {
  await ctx.fs.mkdir(`${ctx.layout.gitDir}/info`);
  return withLockFile(ctx, await writtenPathOf(ctx), patternsLocked, (commit) =>
    body((text) => commit(encodeEscaped(text))),
  );
};

/**
 * Persist `text` to `.git/info/sparse-checkout`, created with its directory
 * when absent. The text is written under the file's lock and renamed into
 * place, so a reader sees the old text or the new one; a held lock refuses with
 * `RESOURCE_LOCKED`.
 */
export const writeSparsePatternText = (ctx: Context, text: string): Promise<void> =>
  withSparsePatternLock(ctx, (replace) => replace(text));
