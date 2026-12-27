import { MAX_FLAT_TREE_ENTRIES } from '../../domain/diff/index.js';
import { operationAborted } from '../../domain/error.js';
import { treeDepthExceeded, treeEntryLimitExceeded } from '../../domain/objects/error.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import { isDotGitWalkEntry } from '../../domain/path/verify-path.js';
import { validateWalkedEntryPath } from '../../domain/working-tree-path.js';
import type { Context } from '../../ports/context.js';
import type { DirEntry, FileStat } from '../../ports/file-system.js';
import type { IgnorePredicate } from './internal/ignore-predicate.js';
import { joinPathSegment } from './internal/join-path-segment.js';
import { joinPath } from './internal/join-working-tree-path.js';
import {
  readDirectoryForRemoval,
  readWorkTreeDirectory,
  type WorkTreeDirEntry,
} from './internal/read-work-tree-directory.js';
import { requireWorkTree } from './internal/repo-state.js';
import { resolveMaxTreeDepth } from './internal/resolve-max-tree-depth.js';
import type { WalkWorkingTreeEntry, WalkWorkingTreeOptions } from './types.js';

type WalkNestedRepositoryPredicate = NonNullable<WalkWorkingTreeOptions['isNestedRepository']>;

interface WalkConfig {
  readonly ctx: Context;
  /** Resolved once per walk via `requireWorkTree` — every caller of this
   *  exported primitive is expected to have already proved a work tree
   *  exists, but the primitive re-checks so it never dereferences an absent
   *  `layout.workDir` under a misuse. */
  readonly workDir: string;
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly ignore: IgnorePredicate | undefined;
  readonly isNestedRepository: WalkNestedRepositoryPredicate | undefined;
  readonly reports: WalkReports;
}

/** Called with each entered directory whose `readdir` is empty; never with the root, and never counted as an entry. */
export type EmptyDirectoryReport = (directory: FilePath) => void;

/** Called with each listed path whose last name is not UTF-8, spelled exactly. */
export type RawNameReport = (path: FilePath) => void;

interface WalkReports {
  readonly emptyDirectory?: EmptyDirectoryReport;
  readonly rawName?: RawNameReport;
}

const NO_REPORTS: WalkReports = {};

interface Counter {
  value: number;
}

/**
 * One directory entered on the explicit DFS stack: its entries plus the
 * cursor (`index`) of the next one to process. Pushed once per directory, in
 * the same place the former recursive descent used to happen, so the depth
 * guard and embedded-repo gate fire exactly once per directory, not once per
 * entry.
 */
interface WalkFrame {
  readonly entries: ReadonlyArray<WorkTreeDirEntry>;
  index: number;
  readonly prefix: string;
  readonly depth: number;
}

/** The entries to walk in one directory: with a raw-name report, the names it takes are left out. */
async function listDirectory(
  config: WalkConfig,
  prefix: string,
): Promise<ReadonlyArray<WorkTreeDirEntry>> {
  const report = config.reports.rawName;
  const directory = directoryPath(config, prefix);
  if (report === undefined) return readWorkTreeDirectory(config.ctx.fs, directory);
  const { entries, raw } = await readDirectoryForRemoval(config.ctx.fs, directory);
  for (const { name } of raw) report(joinPathSegment(prefix, name) as FilePath);
  return entries;
}

/** Guard a directory on entry (depth), `readdir` it, and build its stack frame. */
async function readDirectoryFrame(
  config: WalkConfig,
  prefix: string,
  depth: number,
): Promise<WalkFrame> {
  if (depth > config.maxDepth) throw treeDepthExceeded(depth);
  const entries = await listDirectory(config, prefix);
  return { entries, index: 0, prefix, depth };
}

/**
 * `readDirectoryFrame` plus the embedded-repo gate: `undefined` when the
 * directory itself is an embedded repository (a `.git` directory or
 * worktree-pointer file among its entries), in which case nothing under it
 * is walked. Never applied to the workDir root — the host repository's own
 * `.git` is not an embedded-repo marker, so the root always enters via
 * `readDirectoryFrame` directly.
 */
async function enterSubdirectory(
  config: WalkConfig,
  counter: Counter,
  prefix: string,
  depth: number,
): Promise<StackStep> {
  const frame = await readDirectoryFrame(config, prefix, depth);
  const pushFrame: StackStep = { kind: 'push', frame };
  // Embedded-repo gate: a directory containing a `.git` DIRECTORY (or a
  // `.git` regular file pointing at a worktree gitdir) is treated as an
  // embedded clone and yields nothing. A spurious file literally named
  // `.git` is filtered by `isDotGitWalkEntry` in the main loop but must NOT
  // collapse the parent directory.
  if (config.isNestedRepository === undefined) {
    return frame.entries.some(isEmbeddedGitMarker) ? { kind: 'skip' } : pushFrame;
  }
  if (!frame.entries.some((entry) => isDotGitWalkEntry(entry.name))) return pushFrame;
  if (!(await config.isNestedRepository(prefix as FilePath))) return pushFrame;
  return leafStep(config, counter, prefix as FilePath, DIRECTORY_KIND);
}

/** The rules' verdict on a listed entry; a predicate gets a third argument only for a raw name. */
const isIgnoredEntry = (
  { ignore }: WalkConfig,
  prefix: string,
  path: FilePath,
  { exactName, isDirectory: isTree, isSymbolicLink }: WorkTreeDirEntry,
): boolean | Promise<boolean> => {
  if (ignore === undefined) return false;
  const isDirectory = isTree && !isSymbolicLink;
  if (exactName === undefined) return ignore(path, isDirectory);
  return ignore(path, isDirectory, joinPathSegment(prefix, exactName) as FilePath);
};

type StackStep =
  | { readonly kind: 'skip' }
  | { readonly kind: 'push'; readonly frame: WalkFrame }
  | { readonly kind: 'yield'; readonly entry: WalkWorkingTreeEntry };

/**
 * Decide what one directory entry does to the walk: descend (`push` a new
 * frame, or `skip` when ignored / gated as embedded), drop (`skip`, a
 * non-file/dir/symlink entry or an ignored leaf), or surface (`yield`).
 * Extracted so the driving loop in {@link walkWorkingTree} stays flat.
 */
async function stepEntry(
  config: WalkConfig,
  counter: Counter,
  frame: WalkFrame,
  entry: WorkTreeDirEntry,
): Promise<StackStep> {
  const path = joinPathSegment(frame.prefix, entry.name) as FilePath;
  // Defence-in-depth: a malicious adapter could return `..` etc. Narrow
  // (validateWalkedEntryPath, not validateWorkingTreePath): a legitimate
  // on-disk `git~1`/`.git:stream`/HFS-alias entry is not a traversal hazard
  // and must reach the yield below, exactly as git's own directory walk
  // treats it.
  validateWalkedEntryPath(path, config.ctx);

  if (entry.isDirectory && !entry.isSymbolicLink) {
    if (await isIgnoredEntry(config, frame.prefix, path, entry)) return { kind: 'skip' };
    return enterSubdirectory(config, counter, path, frame.depth + 1);
  }
  if (!entry.isFile && !entry.isSymbolicLink) return { kind: 'skip' };
  if (await isIgnoredEntry(config, frame.prefix, path, entry)) return { kind: 'skip' };
  return leafStep(config, counter, path, entry);
}

const DIRECTORY_KIND = { isFile: false, isDirectory: true, isSymbolicLink: false } as const;

/** Count one leaf against `maxEntries` and surface it; shared by files, symlinks and nested repositories. */
function leafStep(
  config: WalkConfig,
  counter: Counter,
  path: FilePath,
  kind: Pick<DirEntry, 'isFile' | 'isDirectory' | 'isSymbolicLink'>,
): StackStep {
  counter.value += 1;
  if (counter.value > config.maxEntries) {
    throw treeEntryLimitExceeded(counter.value, config.maxEntries);
  }
  return {
    kind: 'yield',
    entry: {
      path,
      isFile: kind.isFile,
      isDirectory: kind.isDirectory,
      isSymbolicLink: kind.isSymbolicLink,
      stat: lazyStat(config, path),
    },
  };
}

/**
 * Depth-first walk of the working tree starting at `ctx.layout.workDir`.
 *
 * Yields leaf entries (files and symlinks) as `{ path, isFile, isDirectory,
 * isSymbolicLink, stat }`. The three kind bits come straight off the
 * underlying `readdir` `DirEntry`; `stat` is a lazily fetched, per-entry
 * memoised accessor — a consumer that only reads `path` never pays an
 * `lstat`. Directories are descended into, not yielded. `.git` at any level
 * is skipped, folded only by case (`isDotGitWalkEntry`, matching git's own
 * `read_directory` under `core.ignorecase`) — an NTFS/HFS-obscured alias
 * (`git~1`, a `.git:`-stream name, a trailing-dot/space variant, an HFS
 * ignorable-codepoint form) is walked like any other entry, exactly as
 * real git's directory walk does; that widened matrix applies only at the
 * index-write boundary (`verifyPath`), not here. Embedded repositories
 * (directories containing a `.git` child) are skipped entirely — yields
 * nothing under them — unless the caller passes `isNestedRepository`: it is
 * asked about each such directory (a `.git` of any kind, symlink included,
 * never walked through) and `true` yields the directory as one leaf. Symlinks are surfaced via `lstat` (no follow); a
 * symlink to a directory is yielded as a leaf, not descended into.
 *
 * The host repository's own `.git` is NOT treated as an embedded-repo
 * marker — at the workDir root we only skip the `.git` entry itself, not
 * the workDir.
 *
 * Descends with an explicit stack of directory frames instead of recursion
 * — depth costs an array push, not a JS/generator call frame — so `maxDepth`
 * is the only ceiling on how deep a walk can go.
 *
 * `maxDepth` defaults to `core.maxTreeDepth`, read from the repository-local
 * config (default 2048, honoured unclamped) — never from `~/.gitconfig` or
 * any other scope, which tsgit does not read for this key.
 */
export function walkWorkingTree(
  ctx: Context,
  options?: WalkWorkingTreeOptions,
): AsyncIterable<WalkWorkingTreeEntry> {
  return walkEntries(ctx, options, NO_REPORTS);
}

/**
 * {@link walkWorkingTree} that also reports every entered directory holding
 * nothing, which the leaf-only walk cannot surface, and, asked for, the names that are not UTF-8
 * as {@link walkWorkingTreeForRemoval} does. A plain wrapper over the
 * shared generator, so the unreported walk pays no per-entry delegation hop.
 */
export function walkWorkingTreeReporting(
  ctx: Context,
  options: WalkWorkingTreeOptions | undefined,
  onEmptyDirectory: EmptyDirectoryReport,
  onRawName?: RawNameReport,
): AsyncIterable<WalkWorkingTreeEntry> {
  return walkEntries(ctx, options, {
    emptyDirectory: onEmptyDirectory,
    ...(onRawName !== undefined && { rawName: onRawName }),
  });
}

/**
 * {@link walkWorkingTree} for a check that lets a directory be removed: an entry whose name is not
 * UTF-8 is reported, never yielded under the decoded view nor entered.
 */
export function walkWorkingTreeForRemoval(
  ctx: Context,
  options: WalkWorkingTreeOptions | undefined,
  onRawName: RawNameReport,
): AsyncIterable<WalkWorkingTreeEntry> {
  return walkEntries(ctx, options, { rawName: onRawName });
}

async function* walkEntries(
  ctx: Context,
  options: WalkWorkingTreeOptions | undefined,
  reports: WalkReports,
): AsyncIterable<WalkWorkingTreeEntry> {
  const config: WalkConfig = {
    ctx,
    workDir: requireWorkTree(ctx, 'walkWorkingTree'),
    maxDepth: options?.maxDepth ?? (await resolveMaxTreeDepth(ctx)),
    maxEntries: options?.maxEntries ?? MAX_FLAT_TREE_ENTRIES,
    ignore: options?.ignore,
    isNestedRepository: options?.isNestedRepository,
    reports,
  };
  const counter: Counter = { value: 0 };
  const stack: WalkFrame[] = [await readDirectoryFrame(config, '', 0)];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.entries.length) {
      stack.pop();
      continue;
    }
    const entry = frame.entries[frame.index]!;
    frame.index += 1;
    if (config.ctx.signal?.aborted) throw operationAborted();
    if (isDotGitWalkEntry(entry.name)) continue;

    const step = await stepEntry(config, counter, frame, entry);
    if (step.kind === 'push') descend(config, stack, step.frame);
    if (step.kind === 'yield') yield step.entry;
  }
}

const descend = (config: WalkConfig, stack: WalkFrame[], frame: WalkFrame): void => {
  if (frame.entries.length === 0) config.reports.emptyDirectory?.(frame.prefix as FilePath);
  stack.push(frame);
};

/**
 * Builds a memoised stat accessor for one leaf entry. `lstat` is deferred
 * until a consumer actually reads the stat, and — unchanged from the prior
 * eager fetch — carries no `.catch()`: a file deleted between `readdir` and
 * the accessor's first call still throws, just later (on first read instead
 * of on yield).
 */
const lazyStat = (config: WalkConfig, path: FilePath): (() => Promise<FileStat>) => {
  let memo: Promise<FileStat> | undefined;
  return () => {
    memo ??= config.ctx.fs.lstat(joinPath(config.workDir, path));
    return memo;
  };
};

const directoryPath = (config: WalkConfig, prefix: string): string =>
  prefix === '' ? config.workDir : joinPath(config.workDir, prefix);

const isEmbeddedGitMarker = (entry: {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}): boolean => {
  if (!isDotGitWalkEntry(entry.name)) return false;
  // A `.git` directory marks an embedded clone. A `.git` regular file is
  // git's worktree-pointer (`gitdir: /path/to/.git/worktrees/...`) — also
  // an embedded checkout. Symlinks are NOT treated as markers because the
  // walker never follows symlinks; treating a stray `.git` symlink as a
  // marker would let an attacker silently hide siblings.
  return entry.isDirectory || (entry.isFile && !entry.isSymbolicLink);
};
