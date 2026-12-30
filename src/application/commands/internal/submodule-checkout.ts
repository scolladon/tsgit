/**
 * The repository a submodule's `.git` leads to, and the work tree that repository records
 * in `core.worktree`.
 */
import { fileNotFound, notADirectory } from '../../../domain/error.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { relativePathBetween } from '../../../domain/submodule/gitlink-path.js';
import type { Context } from '../../../ports/context.js';
import { findLastEntry } from '../../primitives/config-read.js';
import { deriveContext } from '../../primitives/derive-context.js';
import { gitPathSyntaxOf } from '../../primitives/internal/git-path-syntax.js';
import { realPathOutcomeOf } from '../../primitives/internal/real-path.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';
import { assertNoValuelessConfig } from '../../primitives/internal/valueless-config-guard.js';
import { worktreeScopedFs } from '../../primitives/internal/worktree-context.js';
import { commonGitDir } from '../../primitives/path-layout.js';
import { updateConfigOperations } from '../../primitives/update-config.js';
import { readableCheckout, realOrAsGiven } from './submodule-absorb.js';

/** The repository `<path>/.git` leads to, with the file system the reader opened; none when there is none. */
export const checkedOutRepository = async (
  ctx: Context,
  path: FilePath,
): Promise<Context | undefined> => (await readableCheckout(ctx, path))?.context();

/**
 * git's `ensure_core_worktree`: a recorded work tree is rewritten to the submodule's path, even
 * one already right, so it takes the lock and refuses a doubled key; an unset one stays unset.
 * The lock timeout is the one of `settings`, the superproject.
 */
export const recordWorkTree = async (child: Context, settings: Context): Promise<void> => {
  const recorded = await findLastEntry(child, 'core', 'worktree');
  if (recorded === undefined) return;
  const from = await realOrAsGiven(child, child.layout.gitDir);
  const to = await realOrAsGiven(child, requireWorkTree(child, 'recordWorkTree'));
  const value = relativePathBetween(from, to);
  await updateConfigOperations(
    child,
    [{ kind: 'set', section: 'core', key: 'worktree', value }],
    settings,
  );
};

/** Where `chdir` to `recorded` from the git directory lands, links followed; refuses as it fails. */
const directoryPathOf = async (child: Context, recorded: string): Promise<string> => {
  if (recorded === '') throw fileNotFound(recorded);
  const named = gitPathSyntaxOf(child).isAbsolute(recorded)
    ? recorded
    : `${child.layout.gitDir}/${recorded}`;
  const outcome = await realPathOutcomeOf(child, named);
  if (outcome.kind === 'resolved') return outcome.path;
  if (outcome.reason === 'PERMISSION_DENIED') throw outcome.cause;
  if (outcome.reason === 'FILE_NOT_FOUND') throw fileNotFound(outcome.path);
  throw notADirectory(outcome.path);
};

/** `child` moved to `workDir`, its file system reaching the repository and that directory only. */
const openedAt = async (child: Context, workDir: string): Promise<Context> => {
  const { gitDir } = child.layout;
  const fs = worktreeScopedFs(child, [gitDir, commonGitDir(child), workDir]);
  if (!(await fs.stat(workDir)).isDirectory) throw notADirectory(workDir);
  const layout = Object.freeze({ ...child.layout, workDir });
  return deriveContext(child, { fs, layout, cwd: workDir });
};

const enterWorkTree = async (child: Context, recorded: string): Promise<Context> => {
  const workDir = await directoryPathOf(child, recorded);
  const own = await directoryPathOf(child, requireWorkTree(child, 'inRecordedWorkTree'));
  return workDir === own ? child : openedAt(child, workDir);
};

/** The context at the work tree the repository records. */
export const inRecordedWorkTree = async (child: Context): Promise<Context> => {
  await assertNoValuelessConfig(child, 'core', undefined, ['worktree']);
  const recorded = await findLastEntry(child, 'core', 'worktree');
  return typeof recorded?.value === 'string' ? enterWorkTree(child, recorded.value) : child;
};
