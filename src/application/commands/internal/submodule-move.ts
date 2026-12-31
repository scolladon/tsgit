import type { IndexEntry } from '../../../domain/git-index/index.js';
import { FILE_MODE } from '../../../domain/objects/index.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { gitmodulesUnmerged } from '../../../domain/submodule/error.js';
import type { Context } from '../../../ports/context.js';
import type { FileSystem } from '../../../ports/file-system.js';
import { deriveContext } from '../../primitives/derive-context.js';
import { warnPastConfigFault } from '../../primitives/internal/config-fault.js';
import { lstatIfPresent } from '../../primitives/internal/fs-probes.js';
import { sharedFilesAt } from '../../primitives/internal/gitlink-head.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { lazily } from '../../primitives/internal/lazily.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';
import { moduleGitDir } from '../../primitives/internal/submodule-context.js';
import { worktreeScopedFs } from '../../primitives/internal/worktree-context.js';
import { type GitmodulesRow, gitmodulesRowAt } from '../../primitives/parse-gitmodules.js';
import { readIndex } from '../../primitives/read-index.js';
import { updateConfigFileEntries } from '../../primitives/update-config.js';
import { GITMODULES_EDIT_SKIPPED, GITMODULES_FILE } from './gitmodules-file.js';
import {
  connectWorkTreeAndGitDir,
  readableCheckout,
  refuseNestedModuleDir,
  writeThroughDotGit,
} from './submodule-absorb.js';
import { isSubmoduleActive } from './submodule-active.js';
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

const COMMAND = 'mv';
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
  await madeIfAbsent(ctx.fs, joinPath(workDir, to));
  const { gitDir } = (await repository.context()).layout;
  // `commondir` may name any repository on disk: what it adds to the reach is read, never written.
  const fs = worktreeScopedFs(ctx, gitDir);
  // A repository inside the checkout was renamed with it: git writes its config at the old place.
  await madeIfAbsent(fs, gitDir);
  const connected = await connectWorkTreeAndGitDir(ctx, to, gitDir, {
    fs,
    writePointer: writeThroughDotGit,
  });
  await connectNested(ctx, connected);
};

/** Each gitlink path once: an unmerged one has up to three entries. */
const gitlinksOf = (entries: ReadonlyArray<IndexEntry>): ReadonlySet<FilePath> =>
  new Set(entries.filter((entry) => entry.mode === FILE_MODE.GITLINK).map((entry) => entry.path));

/**
 * `repository` as git reads it: the config and the objects where `commondir` leads. For reading
 * alone, its file system reaches further than a move may write.
 */
const readerOf = async (
  superproject: Context,
  repository: Context,
): Promise<Context | undefined> => {
  const { layout } = repository;
  const shared = await sharedFilesAt(superproject, layout.gitDir);
  if (shared === undefined) return undefined;
  const { fs, commonDir } = shared;
  return deriveContext(repository, { fs, layout: Object.freeze({ ...layout, commonDir }) });
};

/** git's `connect_wt_gitdir_in_nested`: every active submodule of a connected repository, at any depth. */
const connectNested = async (superproject: Context, repository: Context): Promise<void> => {
  const reader = await readerOf(superproject, repository);
  if (reader === undefined) return;
  const { entries } = await readIndex(reader);
  const workDir = requireWorkTree(reader, COMMAND);
  const rows = lazily(() => checkedRows(reader, { workDir, entries }));
  for (const path of gitlinksOf(entries)) {
    const row = gitmodulesRowAt(await rows(), path);
    if (row === undefined || !(await isSubmoduleActive(reader, row.name, path))) continue;
    await connectNestedSubmodule(superproject, { repository, path, name: row.name });
  }
};

interface NestedSubmodule {
  /** The repository that holds it, its file system the one a move writes through. */
  readonly repository: Context;
  readonly path: FilePath;
  readonly name: string;
}

const connectNestedSubmodule = async (
  superproject: Context,
  { repository, path, name }: NestedSubmodule,
): Promise<void> => {
  const moduleDir = moduleGitDir(repository, name);
  await refuseNestedModuleDir(repository, name);
  // git makes both before it connects them: the config is not written into a missing directory.
  await madeIfAbsent(repository.fs, moduleDir);
  await madeIfAbsent(repository.fs, joinPath(requireWorkTree(repository, COMMAND), path));
  const connected = await connectWorkTreeAndGitDir(repository, path, moduleDir, {
    fs: repository.fs,
    writePointer: writeThroughDotGit,
    settings: superproject,
  });
  await connectNested(superproject, connected);
};

// The links on the way to a place are resolved only once it exists: a refused rename leaves none
// at the new one, and a nested checkout may be gone.
const madeIfAbsent = async (fs: FileSystem, directory: string): Promise<void> => {
  if ((await lstatIfPresent(fs, directory)) === undefined) await fs.mkdir(directory);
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
