/**
 * What git does to a submodule before `rm` touches the working tree, ported function
 * by function: `validate_submodule_path` refuses a symbolic link anywhere on the path,
 * `submodule_uses_gitfile` tells an absorbed checkout from an embedded one (nested
 * submodules included), `absorb_git_dir_into_superproject` moves every embedded
 * repository under `modules/` and `bad_to_remove_submodule` judges local changes.
 */
import { dirname, permissionDenied, TsgitError } from '../../../domain/error.js';
import type { IndexEntry } from '../../../domain/git-index/index.js';
import { FILE_MODE } from '../../../domain/objects/index.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { gitfileTooLarge } from '../../../domain/repository/error.js';
import {
  submoduleGitDirNested,
  submoduleHasWorktrees,
  submoduleNameNotFound,
  submodulePathIsSymlink,
} from '../../../domain/submodule/error.js';
import { relativePathBetween } from '../../../domain/submodule/gitlink-path.js';
import type { Context } from '../../../ports/context.js';
import type { FileStat, FileSystem } from '../../../ports/file-system.js';
import { checkedOutHead } from '../../primitives/compare-working-tree-entry.js';
import { warnPastConfigFault } from '../../primitives/internal/config-fault.js';
import { writeEscapedText } from '../../primitives/internal/escaped-text-file.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import {
  brokenCheckoutRefusal,
  isGitDirectory,
  probeGitlinkCheckout,
  statFollowed,
  statOrUnreachable,
} from '../../primitives/internal/gitlink-head.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { realPathOf } from '../../primitives/internal/real-path.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';
import { deriveGitlinkContext, moduleGitDir } from '../../primitives/internal/submodule-context.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import { worktreeScopedFs } from '../../primitives/internal/worktree-context.js';
import { type GitmodulesRow, gitmodulesRowAt } from '../../primitives/parse-gitmodules.js';
import { commonGitDir } from '../../primitives/path-layout.js';
import { readIndex } from '../../primitives/read-index.js';
import { updateConfigOperations } from '../../primitives/update-config.js';
import type { StatusResult } from '../status.js';
import { validateRows } from './submodule-rows.js';
import { type RepositoryCheckout, readGitmodulesRows } from './submodule-state.js';

const DOT_GIT = '.git';
const COMMAND = 'rm';
const UNREADABLE_DIRECTORY_CODES: ReadonlySet<string> = new Set([
  'FILE_NOT_FOUND',
  'NOT_A_DIRECTORY',
]);

const checkoutDirOf = (ctx: Context, path: FilePath): string =>
  joinPath(requireWorkTree(ctx, COMMAND), path);

const dotGitOf = (ctx: Context, path: FilePath): string => `${checkoutDirOf(ctx, path)}/${DOT_GIT}`;

/** git's `validate_submodule_path` refusal, or nothing: no component of a submodule's path, the leaf included, may be a symbolic link. */
const symlinkRefusal = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  path: FilePath,
): Promise<TsgitError | undefined> => {
  const component = await scanner.symlinkedLeadingComponent(path);
  if (component !== undefined) return submodulePathIsSymlink(path, component);
  const leaf = await lstatIfReachable(ctx.fs, checkoutDirOf(ctx, path));
  return leaf?.isSymbolicLink === true ? submodulePathIsSymlink(path) : undefined;
};

/** git's `validate_submodule_path`: no component of a submodule's path, the leaf included, may be a symbolic link. */
export const validateSubmodulePath = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  path: FilePath,
): Promise<void> => {
  const refusal = await symlinkRefusal(ctx, scanner, path);
  if (refusal !== undefined) throw refusal;
};

/** git's `is_empty_dir`: a directory listing nothing, through a link to one; whatever cannot be listed is not empty. */
export const isEmptyDirectory = async (ctx: Context, absolute: string): Promise<boolean> => {
  try {
    return (await ctx.fs.readdir(absolute)).length === 0;
  } catch (err) {
    if (err instanceof TsgitError && UNREADABLE_DIRECTORY_CODES.has(err.data.code)) return false;
    throw err;
  }
};

interface CheckoutGitlinks {
  readonly gitlinks: ReadonlyArray<FilePath>;
  readonly rows: ReadonlyArray<GitmodulesRow>;
}

/** The gitlinks a checkout's index records, an unmerged one included as git's foreach lists it, and the `.gitmodules` rows naming them; a checkout recording none reads no `.gitmodules`, as git's foreach visits nothing. */
const checkoutGitlinks = async (child: Context): Promise<CheckoutGitlinks> => {
  const { entries } = await readIndex(child);
  const gitlinks = entries
    .filter((entry) => entry.mode === FILE_MODE.GITLINK)
    .map((entry) => entry.path);
  if (gitlinks.length === 0) return { gitlinks, rows: [] };
  const workDir = requireWorkTree(child, COMMAND);
  return { gitlinks, rows: await readGitmodulesRows(child, { workDir, entries }) };
};

/** Whether a directory stands at the gitlink's path: git's `stat` of `<path>/.git` fails beneath anything else. */
const isDirectoryAt = async (ctx: Context, path: FilePath): Promise<boolean> =>
  (await lstatIfReachable(ctx.fs, checkoutDirOf(ctx, path)))?.isDirectory === true;

/** `<path>/.git` as git's `stat` sees it, links followed: nothing, a regular file, or anything else (a directory, a FIFO, a socket, a link that loops). */
type DotGitShape = 'absent' | 'file' | 'other';

const dotGitShapeOf = async (ctx: Context, path: FilePath): Promise<DotGitShape> => {
  const followed = await statFollowed(ctx, dotGitOf(ctx, path));
  if (followed === 'nothing') return 'absent';
  // One that loops stands in the way of a gitfile: git fails to write there.
  if (followed === 'blocked') return 'other';
  return followed.isFile ? 'file' : 'other';
};

/**
 * `<path>/.git` as git's dying `read_gitfile` reads it: the repository it leads to, nothing
 * when it is no regular file and no repository (git's non-fatal `NOT_A_FILE`), a refusal for
 * a gitfile past the size git reads or one git cannot follow.
 */
export const readableCheckout = async (
  ctx: Context,
  path: FilePath,
): Promise<RepositoryCheckout | undefined> => {
  const checkout = await probeGitlinkCheckout(ctx, path);
  if (checkout.kind === 'oversized') throw gitfileTooLarge(checkout.shown);
  if (checkout.kind === 'repository') return checkout;
  if (checkout.kind === 'broken' && (await dotGitShapeOf(ctx, path)) === 'file') {
    throw brokenCheckoutRefusal(checkout);
  }
  return undefined;
};

/**
 * git's `submodule foreach --recursive test -f .git`, which runs every recorded gitlink through
 * `validate_submodule_path` and the `.gitmodules` name lookup before asking whether it is
 * populated: a symbolic link or a missing name fails the whole command, an unpopulated or
 * unreadable checkout is skipped, and a populated one must use a gitfile throughout.
 */
const nestedUseGitfiles = async (child: Context): Promise<boolean> => {
  const scanner = createLeadingPathScanner(child);
  const { gitlinks, rows } = await checkoutGitlinks(child);
  for (const path of gitlinks) {
    if ((await symlinkRefusal(child, scanner, path)) !== undefined) return false;
    if (gitmodulesRowAt(rows, path) === undefined) return false;
    if (!(await isDirectoryAt(child, path))) continue;
    if ((await probeGitlinkCheckout(child, path)).kind !== 'repository') continue;
    if ((await gitfileCheckoutOf(child, path)) === undefined) return false;
  }
  return true;
};

/**
 * git's `submodule_uses_gitfile`, answering the checkout it reaches: `<path>/.git` is a
 * gitfile and every populated nested submodule follows suit. `undefined` for a missing,
 * embedded or unreadable repository; a gitfile git cannot read refuses as its `read_gitfile` dies.
 */
export const gitfileCheckoutOf = async (
  ctx: Context,
  path: FilePath,
): Promise<RepositoryCheckout | undefined> => {
  const checkout = await readableCheckout(ctx, path);
  if (checkout?.via !== 'gitfile') return undefined;
  return (await nestedUseGitfiles(await checkout.context())) ? checkout : undefined;
};

/** git's `validate_submodule_git_dir`: no leading part of the module name may already be a repository under `modules/`. */
export const refuseNestedModuleDir = async (ctx: Context, name: string): Promise<void> => {
  for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) {
    const inside = name.slice(0, slash);
    if (await isGitDirectory(ctx.fs, `${ctx.layout.gitDir}/modules/${inside}`)) {
      throw submoduleGitDirNested(name, inside);
    }
  }
};

/** The `.gitmodules` name git files the path's repository under; none is git's `could not lookup name` refusal. */
const moduleNameOf = (path: FilePath, rows: ReadonlyArray<GitmodulesRow>): string => {
  validateRows(rows);
  const row = gitmodulesRowAt(rows, path);
  if (row === undefined) throw submoduleNameNotFound(path);
  return row.name;
};

/** The real path of `absolute`, as given when its links cannot be resolved. */
export const realOrAsGiven = async (ctx: Context, absolute: string): Promise<string> =>
  (await realPathOf(ctx, absolute)) ?? absolute;

/** Whether a repository already lies inside the superproject's own git directory, where git leaves it: git's bare `starts_with` over the real paths, so a sibling spelled `.gitx` counts too. */
const isInsideGitDir = async (ctx: Context, realGitDir: string): Promise<boolean> => {
  const common = await realOrAsGiven(ctx, commonGitDir(ctx));
  return realGitDir.startsWith(common);
};

/** The repository a checkout's `.git` really leads to, every link resolved; a chain git cannot resolve refuses before anything moves. */
const realRepositoryOf = async (
  ctx: Context,
  path: FilePath,
  reached: Context,
): Promise<string> => {
  const real = await realPathOf(ctx, reached.layout.gitDir);
  if (real === undefined) throw permissionDenied(dotGitOf(ctx, path));
  return real;
};

/** git's `submodule_uses_worktrees`: anything among the repository's worktrees counts, a stale or locked entry too. */
const usesWorktrees = async (reached: Context): Promise<boolean> => {
  const worktrees = `${commonGitDir(reached)}/worktrees`;
  if ((await statOrUnreachable(reached, worktrees))?.isDirectory !== true) return false;
  return (await reached.fs.readdir(worktrees)).length > 0;
};

/** What a file system answers for a path outside its reach: the adapter's code, then the guard's in front of it. */
const OUT_OF_REACH_CODES: ReadonlySet<string> = new Set([
  'PERMISSION_DENIED',
  'PATHSPEC_OUTSIDE_REPO',
]);

/** Writes the text of the gitfile that leads the checkout at `path` to its repository. */
type PointerWriter = (ctx: Context, path: FilePath, pointer: string) => Promise<void>;

const writeInCheckout: PointerWriter = (ctx, path, pointer) =>
  writeEscapedText(ctx, dotGitOf(ctx, path), pointer);

/**
 * git writes the gitfile through a `.git` link and leaves the link. Only a target the file system
 * reaches is written. The file system alone knows its roots, which a nested repository widens, so
 * its refusal is the containment check; some refuse while the link is resolved, others at the write.
 */
export const writeThroughDotGit: PointerWriter = async (ctx, path, pointer) => {
  const dotGit = dotGitOf(ctx, path);
  const entry = await lstatIfReachable(ctx.fs, dotGit);
  if (entry?.isSymbolicLink !== true) return writeInCheckout(ctx, path, pointer);
  try {
    await writeEscapedText(ctx, await realOrAsGiven(ctx, dotGit), pointer);
  } catch (err) {
    const refused = err instanceof TsgitError && OUT_OF_REACH_CODES.has(err.data.code);
    throw refused ? permissionDenied(dotGit) : err;
  }
};

/**
 * What becomes of a `.git` link whose repository just moved away. git writes the gitfile
 * through it (`write-through`), which lands the file at the link's old target, outside the
 * checkout; `replace` puts the file in the link's place.
 */
export type DotGitLink = 'replace' | 'write-through';

/** Where the gitfile of a relocated repository goes, given what `.git` is after the move. */
const pointerWriter = async (
  ctx: Context,
  path: FilePath,
  realGitDir: string,
  link: DotGitLink,
): Promise<PointerWriter> => {
  const dotGit = dotGitOf(ctx, path);
  const entry = await lstatIfReachable(ctx.fs, dotGit);
  if (entry?.isSymbolicLink !== true) return writeInCheckout;
  if (link === 'write-through') {
    const oldPlace = { ...ctx, fs: worktreeScopedFs(ctx, realGitDir) };
    return (_ctx, _path, pointer) => writeEscapedText(oldPlace, realGitDir, pointer);
  }
  await ctx.fs.rm(dotGit);
  return writeInCheckout;
};

interface ConnectOptions {
  readonly writePointer?: PointerWriter;
  /** What a fault of the `core.worktree` write does; the gitfile's own faults always refuse. */
  readonly configFault?: 'refuse' | 'warn';
  /** Reaches the repository when it lies outside the superproject, the superproject's own by default. */
  readonly fs?: FileSystem;
  /** The repository whose lock timeout counts, the connecting one by default. */
  readonly settings?: Context;
}

/** Records the work tree in the module's config, under the lock timeout of `settings`. */
const writeCoreWorktree = async (
  settings: Context,
  child: Context,
  value: string,
  configFault: 'refuse' | 'warn',
): Promise<void> => {
  const write = (): Promise<void> =>
    updateConfigOperations(
      child,
      [{ kind: 'set', section: 'core', key: 'worktree', value }],
      settings,
    );
  if (configFault === 'refuse') return write();
  await warnPastConfigFault(settings, 'core.worktree of the submodule is not recorded', write);
};

/**
 * git's `connect_work_tree_and_git_dir`: the gitfile first, then `core.worktree` in the
 * module's config, both relative. A `.git` that cannot be written as a file — a directory,
 * a FIFO — fails or blocks exactly where git's `write_file` does.
 */
export const connectWorkTreeAndGitDir = async (
  ctx: Context,
  path: FilePath,
  moduleDir: string,
  {
    writePointer = writeInCheckout,
    configFault = 'refuse',
    fs = ctx.fs,
    settings = ctx,
  }: ConnectOptions = {},
): Promise<Context> => {
  const checkoutDir = checkoutDirOf(ctx, path);
  const from = await realOrAsGiven(ctx, checkoutDir);
  const to = await realOrAsGiven(ctx, moduleDir);
  const pointer = `gitdir: ${relativePathBetween(from, to)}`;
  await writePointer(ctx, path, pointer.endsWith('\n') ? pointer : `${pointer}\n`);
  const child = deriveGitlinkContext(ctx, moduleDir, path, { fs });
  await writeCoreWorktree(settings, child, relativePathBetween(to, from), configFault);
  return child;
};

/**
 * git's `relocate_single_git_dir_into_superproject`: the repository `.git` really reaches — the
 * directory itself, or the one a chain of links leads to — moves under `modules/<name>` unless
 * it already lies inside the superproject's git directory, and the checkout is connected back
 * to it. A repository with linked worktrees is refused before its name is looked up. The move
 * runs through a filesystem reaching the resolved repository, wherever it lies.
 * Answers the checkout's context as it is reached afterwards.
 */
const relocateGitDir = async (
  ctx: Context,
  path: FilePath,
  rows: ReadonlyArray<GitmodulesRow>,
  checkout: RepositoryCheckout,
  link: DotGitLink,
): Promise<Context> => {
  const reached = await checkout.context();
  const realGitDir = await realRepositoryOf(ctx, path, reached);
  if (await isInsideGitDir(ctx, realGitDir)) return reached;
  if (await usesWorktrees(reached)) throw submoduleHasWorktrees(path);
  const name = moduleNameOf(path, rows);
  const moduleDir = moduleGitDir(ctx, name);
  await refuseNestedModuleDir(ctx, name);
  await ctx.fs.mkdir(dirname(moduleDir));
  await worktreeScopedFs(ctx, realGitDir).rename(realGitDir, moduleDir);
  const writePointer = await pointerWriter(ctx, path, realGitDir, link);
  return connectWorkTreeAndGitDir(ctx, path, moduleDir, { writePointer });
};

/** git's arm for a populated path whose `.git` leads to no repository: the name is looked up, then the checkout is connected to `modules/<name>`. */
const connectUnreadableCheckout = async (
  ctx: Context,
  path: FilePath,
  rows: ReadonlyArray<GitmodulesRow>,
): Promise<void> => {
  const name = moduleNameOf(path, rows);
  const moduleDir = moduleGitDir(ctx, name);
  await refuseNestedModuleDir(ctx, name);
  await ctx.fs.mkdir(moduleDir);
  await connectWorkTreeAndGitDir(ctx, path, moduleDir);
};

/**
 * git's `absorb_git_dir_into_superproject` for one path: an embedded repository relocates, a
 * gitfile one is entered, then the checkout's own submodules are absorbed. A `.git` that is
 * present but leads to no repository — a directory that is not one, a FIFO — is connected
 * to `modules/<name>` as git does, which needs the name first.
 */
const absorbGitDir = async (
  ctx: Context,
  path: FilePath,
  rows: ReadonlyArray<GitmodulesRow>,
  link: DotGitLink,
): Promise<void> => {
  if ((await dotGitShapeOf(ctx, path)) === 'absent') return;
  const checkout = await readableCheckout(ctx, path);
  if (checkout === undefined) {
    await connectUnreadableCheckout(ctx, path, rows);
    return;
  }
  const child =
    checkout.via === 'directory'
      ? await relocateGitDir(ctx, path, rows, checkout, link)
      : await checkout.context();
  // git reads `.git` back before entering the checkout, so a file it cannot follow refuses here.
  await readableCheckout(ctx, path);
  await absorbNested(child, link);
};

/** git's absorb-gitdirs helper run inside a checkout: every gitlink it records is validated and absorbed. */
const absorbNested = async (child: Context, link: DotGitLink): Promise<void> => {
  const scanner = createLeadingPathScanner(child);
  const { gitlinks, rows } = await checkoutGitlinks(child);
  for (const path of gitlinks) {
    await validateSubmodulePath(child, scanner, path);
    await absorbGitDir(child, path, rows, link);
  }
};

/** git's `file_exists(path) && !is_empty_dir(path)`: something lives at the path. */
export const isPopulated = async (ctx: Context, absolute: string): Promise<boolean> =>
  (await lstatIfReachable(ctx.fs, absolute)) !== undefined &&
  !(await isEmptyDirectory(ctx, absolute));

/**
 * git's `submodules_absorb_gitdir_if_needed`: before `rm` removes anything, every matched
 * gitlink that is populated and does not already use a gitfile throughout is validated and
 * absorbed, so no repository dies with its directory.
 */
export const absorbGitDirs = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  gitlinks: ReadonlyArray<FilePath>,
  rows: ReadonlyArray<GitmodulesRow>,
  link: DotGitLink = 'replace',
): Promise<void> => {
  for (const path of gitlinks) {
    if (!(await isPopulated(ctx, checkoutDirOf(ctx, path)))) continue;
    await validateSubmodulePath(ctx, scanner, path);
    if (!(await isDirectoryAt(ctx, path))) continue;
    if ((await gitfileCheckoutOf(ctx, path)) !== undefined) continue;
    await absorbGitDir(ctx, path, rows, link);
  }
};

export type GitlinkLocalModification = 'vanished' | 'clean' | 'modified';

export type ChildStatus = (child: Context) => Promise<StatusResult>;

/** git's `ie_match_stat` on a gitlink: nothing for an entry marked valid or skip-worktree, else a type change or a moved HEAD. */
const statDiffers = async (ctx: Context, entry: IndexEntry, stat: FileStat): Promise<boolean> => {
  if (entry.flags.assumeValid || entry.flags.skipWorktree) return false;
  if (!stat.isDirectory) return true;
  const head = await checkedOutHead(ctx, entry.path);
  return head !== undefined && head !== entry.id;
};

const isDirty = ({ clean }: StatusResult): boolean => !clean;

/** git's `bad_to_remove_submodule`: an empty directory is clean, one not using gitfiles throughout is modified, else the checkout's own status decides. */
const badToRemoveSubmodule = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  path: FilePath,
  childStatus: ChildStatus,
): Promise<GitlinkLocalModification> => {
  if (await isEmptyDirectory(ctx, checkoutDirOf(ctx, path))) return 'clean';
  await validateSubmodulePath(ctx, scanner, path);
  const checkout = await gitfileCheckoutOf(ctx, path);
  if (checkout === undefined) return 'modified';
  return isDirty(await childStatus(await checkout.context())) ? 'modified' : 'clean';
};

/**
 * `git rm`'s `check_local_mod` on a gitlink: vanished when nothing is at the path, modified
 * when the stat arm or git's `bad_to_remove_submodule` says so, clean otherwise.
 */
export const gitlinkLocalModification = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  entry: IndexEntry,
  childStatus: ChildStatus,
): Promise<GitlinkLocalModification> => {
  const stat = await lstatIfReachable(ctx.fs, checkoutDirOf(ctx, entry.path));
  if (stat === undefined) return 'vanished';
  if (await statDiffers(ctx, entry, stat)) return 'modified';
  return badToRemoveSubmodule(ctx, scanner, entry.path, childStatus);
};
