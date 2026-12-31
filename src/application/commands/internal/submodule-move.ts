import type { FilePath } from '../../../domain/objects/object-id.js';
import { gitmodulesUnmerged } from '../../../domain/submodule/error.js';
import type { Context } from '../../../ports/context.js';
import { warnPastConfigFault } from '../../primitives/internal/config-fault.js';
import { lstatIfPresent } from '../../primitives/internal/fs-probes.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { lazily } from '../../primitives/internal/lazily.js';
import { type GitmodulesRow, gitmodulesRowAt } from '../../primitives/parse-gitmodules.js';
import { updateConfigFileEntries } from '../../primitives/update-config.js';
import { GITMODULES_EDIT_SKIPPED, GITMODULES_FILE } from './gitmodules-file.js';
import {
  connectWorkTreeAndGitDir,
  readableCheckout,
  writeThroughDotGit,
} from './submodule-absorb.js';
import { validateRows } from './submodule-rows.js';
import {
  type GitmodulesSource,
  isGitmodulesUnmerged,
  type RepositoryCheckout,
  readGitmodulesRows,
} from './submodule-state.js';

/** A gitlink a move takes along, and the repository it is connected to. */
export interface GitlinkMove {
  readonly from: FilePath;
  readonly to: FilePath;
  readonly repository: RepositoryCheckout | undefined;
}

/** The repository a populated gitlink is connected to; none for an empty directory or a `.git` directory. */
export const connectedRepository = async (
  ctx: Context,
  path: FilePath,
): Promise<RepositoryCheckout | undefined> => {
  const checkout = await readableCheckout(ctx, path);
  return checkout?.via === 'gitfile' ? checkout : undefined;
};

const NO_SECTION = '.gitmodules has no section for the path of a moved submodule';

/** What `mv` writes for the gitlinks it moves. */
export interface SubmoduleMover {
  readonly follow: (move: GitlinkMove) => Promise<void>;
  /** Whether `.gitmodules` was edited and has to be staged. */
  readonly editedGitmodules: () => boolean;
}

export const createSubmoduleMover = (ctx: Context, source: GitmodulesSource): SubmoduleMover => {
  let edited = false;
  const gitmodules: MovedGitmodules = {
    file: joinPath(source.workDir, GITMODULES_FILE),
    entries: source.entries,
    rows: lazily(() => checkedRows(ctx, source)),
  };
  return {
    follow: async (move) => {
      if (await followedInGitmodules(ctx, gitmodules, move)) edited = true;
      await followedInRepository(ctx, source.workDir, move);
    },
    editedGitmodules: () => edited,
  };
};

interface MovedGitmodules {
  readonly file: string;
  readonly entries: GitmodulesSource['entries'];
  readonly rows: () => Promise<ReadonlyArray<GitmodulesRow>>;
}

/** `true` when the path of the moved submodule was rewritten. */
const followedInGitmodules = async (
  ctx: Context,
  { file, entries, rows }: MovedGitmodules,
  { from, to }: GitlinkMove,
): Promise<boolean> => {
  if ((await lstatIfPresent(ctx.fs, file)) === undefined) return false;
  if (isGitmodulesUnmerged(entries)) throw gitmodulesUnmerged();
  const row = gitmodulesRowAt(await rows(), from);
  if (row !== undefined) return rewrotePath(ctx, file, row, to);
  ctx.logger?.warn?.(NO_SECTION, { path: from });
  return false;
};

/** The `.git` file, then `core.worktree`, of a checkout connected to a repository. */
const followedInRepository = async (
  ctx: Context,
  workDir: string,
  { to, repository }: GitlinkMove,
): Promise<void> => {
  if (repository === undefined) return;
  await madeIfAbsent(ctx, joinPath(workDir, to));
  const reached = await repository.context();
  await connectWorkTreeAndGitDir(ctx, to, reached.layout.gitDir, {
    fs: reached.fs,
    writePointer: writeThroughDotGit,
  });
};

// A refused rename leaves no directory at the new place, and the links on the way there are
// resolved only once it exists.
const madeIfAbsent = async (ctx: Context, directory: string): Promise<void> => {
  if ((await lstatIfPresent(ctx.fs, directory)) === undefined) await ctx.fs.mkdir(directory);
};

const checkedRows = async (
  ctx: Context,
  source: GitmodulesSource,
): Promise<ReadonlyArray<GitmodulesRow>> => {
  const rows = await readGitmodulesRows(ctx, source);
  validateRows(rows);
  return rows;
};

/** `false` when the write was refused where git warns and goes on. */
const rewrotePath = async (
  ctx: Context,
  file: string,
  row: GitmodulesRow,
  to: FilePath,
): Promise<boolean> => {
  const written = await warnPastConfigFault(ctx, GITMODULES_EDIT_SKIPPED, async () => {
    await updateConfigFileEntries(ctx, file, [
      { section: 'submodule', subsection: row.name, key: 'path', value: to },
    ]);
    return true;
  });
  return written === true;
};
