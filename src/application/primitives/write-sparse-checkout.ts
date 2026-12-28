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
import { permissionDenied, TsgitError } from '../../domain/error.js';
import { encodeEscaped } from '../../domain/objects/encoding.js';
import type { Context } from '../../ports/context.js';
import { withLockFile } from './atomic-write.js';
import { lstatIfPresent } from './internal/fs-probes.js';
import { sparseCheckoutPath } from './path-layout.js';

/**
 * git writes through a pattern file that is a symbolic link; this refuses it. The
 * file system port cannot resolve a path physically, and a target resolved as
 * text can name another file of the git directory.
 */
const refuseLinked = async (ctx: Context, path: string): Promise<void> => {
  if ((await lstatIfPresent(ctx.fs, path))?.isSymbolicLink === true) throw permissionDenied(path);
};

const patternsLocked = (lockPath: string): TsgitError =>
  new TsgitError({ code: 'RESOURCE_LOCKED', resource: 'sparse-checkout', path: lockPath });

/**
 * Hold `.git/info/sparse-checkout.lock` while `body` runs. `body` receives
 * `replace`, which writes a text in the lock and renames it onto the pattern
 * file. A pattern file that is a symbolic link refuses with `PERMISSION_DENIED`,
 * then a lock another process holds with `RESOURCE_LOCKED`, before `body`
 * starts. The lock is gone once `body` returns or throws, and the file keeps its
 * text unless `replace` succeeded. `.git/info` is created first, so something
 * that stands in its place is not taken for a held lock.
 */
export const withSparsePatternLock = async <T>(
  ctx: Context,
  body: (replace: (text: string) => Promise<void>) => Promise<T>,
): Promise<T> => {
  await ctx.fs.mkdir(`${ctx.layout.gitDir}/info`);
  const path = sparseCheckoutPath(ctx.layout.gitDir);
  await refuseLinked(ctx, path);
  return withLockFile(ctx, path, patternsLocked, (commit) =>
    body((text) => commit(encodeEscaped(text))),
  );
};

/**
 * Persist `text` to `.git/info/sparse-checkout`, created with its directory
 * when absent. The text is written under the file's lock and renamed into
 * place, so a reader sees the old text or the new one. A held lock refuses with
 * `RESOURCE_LOCKED`, and a pattern file that is a symbolic link with
 * `PERMISSION_DENIED`: git writes through the link.
 */
export const writeSparsePatternText = (ctx: Context, text: string): Promise<void> =>
  withSparsePatternLock(ctx, (replace) => replace(text));
