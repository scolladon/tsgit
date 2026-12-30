/**
 * `submodule` porcelain — the `repo.submodule.*` nested namespace.
 *
 * `list` materialises the streaming `walkSubmodules` primitive over a tree-ish
 * (mirrors `log` / `walkCommits`). The write verbs (`init` / `sync` / `deinit`)
 * operate on local state — the working-tree `.gitmodules`, `.git/config`
 * `[submodule "<name>"]` sections, and (for `deinit`) the submodule working
 * tree. Each verb is a Context-aware function returning a per-verb concrete
 * result (no discriminator); the namespace binder lives in
 * `internal/submodule-namespace.ts`.
 */
import {
  invalidOption,
  pathspecNoMatch,
  targetDirectoryNotEmpty,
} from '../../domain/commands/error.js';
import {
  dirname,
  fileExists,
  fileNotFound,
  notADirectory,
  TsgitError,
  unsupportedOperation,
} from '../../domain/error.js';
import { entriesAtLeadingDirectories } from '../../domain/git-index/directory-file-conflict.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import { type IndexPathKey, indexPathKey } from '../../domain/git-index/index-path-key.js';
import { NO_PARSER_OFFSET } from '../../domain/git-index/path-validator.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../domain/git-index/stage-zero-rewrite.js';
import { hasEscapedBytes } from '../../domain/objects/encoding.js';
import {
  FILE_MODE,
  type FilePath,
  type HashConfig,
  isOid,
  ObjectId,
  type RefName,
  zeroOid,
} from '../../domain/objects/index.js';
import { isDotGitWalkEntry } from '../../domain/path/verify-path.js';
import { branchCreatedFrom } from '../../domain/reflog/reflog-messages.js';
import { validateRefName } from '../../domain/refs/index.js';
import { HEADS_PREFIX } from '../../domain/refs/ref-prefixes.js';
import { shortBranchName } from '../../domain/refs/short-branch-name.js';
import { DEFAULT_REMOTE } from '../../domain/remote.js';
import { notARepository } from '../../domain/repository/error.js';
import {
  submoduleNameNotFound,
  submoduleObjectFormatMismatch,
  submodulePathExists,
} from '../../domain/submodule/error.js';
import { isUnsafeSubmoduleName } from '../../domain/submodule/name.js';
import {
  isRelativeSubmoduleUrl,
  resolveSubmoduleUrl,
  upPathOf,
} from '../../domain/submodule/relative-url.js';
import { parseUpdateMode, type SubmoduleUpdateMode } from '../../domain/submodule/update-mode.js';
import type { Context } from '../../ports/context.js';
import { type ParsedConfig, readConfig } from '../primitives/config-read.js';
import { deriveContext } from '../primitives/derive-context.js';
import { assertDiffConfigValid } from '../primitives/internal/diff-config-gate.js';
import { readEscapedText, writeEscapedText } from '../primitives/internal/escaped-text-file.js';
import { lstatIfReachable } from '../primitives/internal/fs-probes.js';
import { probeGitlinkCheckout, statOrUnreachable } from '../primitives/internal/gitlink-head.js';
import { indexEntryFromStat } from '../primitives/internal/index-entry-from-stat.js';
import { acquireIndexLock } from '../primitives/internal/index-lock.js';
import { indexPathRulesOf } from '../primitives/internal/index-path-rules.js';
import { joinPath } from '../primitives/internal/join-working-tree-path.js';
import { assertRepoSettingsValid } from '../primitives/internal/repo-settings-gate.js';
import {
  deriveSubmoduleCloneContext,
  deriveSubmoduleContext,
  moduleGitDir,
  reachesModule,
} from '../primitives/internal/submodule-context.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../primitives/internal/symlinked-leading-path.js';
import { leadingDirectoriesOf } from '../primitives/materialize-tree.js';
import { type GitmodulesRow, gitmodulesRowAt } from '../primitives/parse-gitmodules.js';
import { commonGitDir } from '../primitives/path-layout.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { loadSparseLookup } from '../primitives/read-sparse-checkout.js';
import { getRefStore } from '../primitives/ref-store.js';
import { resolveRef } from '../primitives/resolve-ref.js';
import { MAX_SUBMODULE_DEPTH, type SubmoduleEntry } from '../primitives/types.js';
import {
  applyConfigOpInText,
  type ConfigOperation,
  unsetConfigEntry,
  updateConfigOperations,
} from '../primitives/update-config.js';
import { type OwnedSubmoduleEntry, walkOwnedSubmodules } from '../primitives/walk-submodules.js';
import { add } from './add.js';
import { checkout } from './checkout.js';
import { type CloneResult, clone } from './clone.js';
import { type ConfigBatch, inConfigBatch } from './internal/config-batch.js';
import { defaultRemoteName } from './internal/default-remote.js';
import { buildRemoteTable } from './internal/remote-config.js';
import {
  assertOperationalRepository,
  currentBranchRef,
  requireWorkTree,
} from './internal/repo-state.js';
import {
  absorbGitDirs,
  connectWorkTreeAndGitDir,
  isPopulated,
  readableCheckout,
  realOrAsGiven,
  refuseNestedModuleDir,
  validateSubmodulePath,
} from './internal/submodule-absorb.js';
import {
  hasActivePathspecs,
  isCoveredByActivePathspecs,
  isSubmoduleActive,
  lastSubmoduleValue,
} from './internal/submodule-active.js';
import {
  checkedOutRepository,
  inRecordedWorkTree,
  recordWorkTree,
} from './internal/submodule-checkout.js';
import { createRemovalCheck, type RemovalCheck } from './internal/submodule-removal.js';
import { readSettledRows, validateRows } from './internal/submodule-rows.js';
import {
  type GitmodulesSource,
  headGitmodulesBlob,
  type RepositoryCheckout,
  readGitmodulesRows,
} from './internal/submodule-state.js';
import { mergeRun } from './merge.js';
import { rebaseRun } from './rebase.js';

export type { SubmoduleEntry };

const GITMODULES_FILE = '.gitmodules';
const HEAD_REF = 'HEAD' as RefName;

/** A `.gitmodules` row that is actionable by the write verbs (has a safe path). */
interface PathedRow extends GitmodulesRow {
  readonly path: string;
}

/**
 * A row the write verbs may act on: it has a `path` that is safe to join onto
 * the worktree root. The `path` is rejected by the same containment rules as
 * the subsection name (no `..`/empty segment, absolute, drive-prefixed,
 * backslash, a NUL), so `deinit`'s working-tree removal and the status
 * child Context can never escape the superproject — git's path hardening.
 */
const isActionableRow = (row: GitmodulesRow): row is PathedRow =>
  row.path !== undefined && !isUnsafeSubmoduleName(row.path);

/** git's `module_list_compute`: the gitlinks of the index in its order, one per path. */
const selectGitlinks = (
  { entries }: GitIndex,
  paths: ReadonlyArray<string> | undefined,
): ReadonlyArray<IndexEntry> => {
  const missing = paths?.find((path) => !entries.some((entry) => entry.path === path));
  if (missing !== undefined) throw pathspecNoMatch(missing);
  if (paths !== undefined) return namedGitlinks(entries, paths);
  // the gitlink stages of an unmerged path sit side by side in index order
  return onePerPath(entries.filter((entry) => entry.mode === FILE_MODE.GITLINK));
};

/** The first entry of each path; the stages of one path are adjacent. */
const onePerPath = (entries: ReadonlyArray<IndexEntry>): ReadonlyArray<IndexEntry> =>
  entries.filter((entry, at) => entry.path !== entries[at - 1]?.path);

/** A path git is given by name is spent on its first stage: a gitlink behind a file is not taken. */
const namedGitlinks = (
  entries: ReadonlyArray<IndexEntry>,
  paths: ReadonlyArray<string>,
): ReadonlyArray<IndexEntry> =>
  onePerPath(entries).filter(
    (entry) => entry.mode === FILE_MODE.GITLINK && paths.includes(entry.path),
  );

/** The `.gitmodules` row git finds at that path, when it is actionable. */
const rowAt = (rows: ReadonlyArray<GitmodulesRow>, path: FilePath): PathedRow | undefined => {
  const row = gitmodulesRowAt(rows, path);
  return row !== undefined && isActionableRow(row) ? row : undefined;
};

/** The short name of the branch HEAD is on; `undefined` when detached. */
const currentBranchName = async (ctx: Context): Promise<string | undefined> => {
  const ref = await currentBranchRef(ctx);
  return ref?.startsWith(HEADS_PREFIX) ? shortBranchName(ref) : undefined;
};

/**
 * The base URL relative `.gitmodules` URLs resolve against: the current
 * branch's upstream remote (`branch.<HEAD>.remote`, default `origin`) URL,
 * falling back to the superproject's worktree path when no remote URL is set
 * (git's "own authoritative upstream").
 */
const resolveBaseUrl = async (
  ctx: Context,
  workDir: string,
  config: ParsedConfig,
): Promise<string> => {
  const branch = await currentBranchName(ctx);
  const remoteName =
    (branch !== undefined ? config.branch?.get(branch)?.remote : undefined) ?? DEFAULT_REMOTE;
  return config.remote?.get(remoteName)?.url ?? workDir;
};

/**
 * Resolves a `.gitmodules` url to the url a submodule is registered under, or, given the way up
 * from the submodule to the superproject, to the url its own remote gets.
 */
type SubmoduleUrlResolver = (url: string, upPath?: string) => Promise<string>;

/**
 * git's `resolve_relative_url`: only a relative url reads the superproject's
 * remote table — logging its `/`-named remote warnings — and one command reads
 * it once, however many rows resolve against it.
 */
const createSubmoduleUrlResolver = (ctx: Context, workDir: string): SubmoduleUrlResolver => {
  let base: Promise<string> | undefined;
  const readBase = async (): Promise<string> => {
    await buildRemoteTable(ctx);
    return resolveBaseUrl(ctx, workDir, await readConfig(ctx));
  };
  return async (url, upPath) => {
    if (!isRelativeSubmoduleUrl(url)) return url;
    base ??= readBase();
    return resolveSubmoduleUrl(await base, url, upPath);
  };
};

export interface SubmoduleInitOptions {
  /** Gitlink paths to register. Default: every gitlink of the index, narrowed by `submodule.active`. */
  readonly paths?: ReadonlyArray<string>;
}

export interface SubmoduleInitEntry {
  readonly name: string;
  readonly path: FilePath;
  /** Resolved URL now in `.git/config` (newly written, or the preserved existing value). */
  readonly url: string;
  /** True when this call wrote the registration; false when it was already registered. */
  readonly registered: boolean;
  readonly update?: SubmoduleUpdateMode;
}

export interface SubmoduleInitResult {
  readonly entries: ReadonlyArray<SubmoduleInitEntry>;
}

/**
 * Register submodules into `.git/config` (`git submodule init`). Walks the
 * gitlinks of the index, each written before the next is read: an inactive one
 * gets `active = true`, then the resolved `url` and the validated `update` mode
 * are written where the config has none. A registered url is kept
 * (`registered: false`). Without `paths`, a set `submodule.active` narrows the
 * walk to the active submodules. Relative `.gitmodules` URLs resolve against
 * the superproject's default-remote URL.
 */
export const submoduleInit = (
  ctx: Context,
  opts: SubmoduleInitOptions = {},
): Promise<SubmoduleInitResult> => initSubmodules(ctx, opts);

/** git's `module_list_active`: each gitlink is judged before the first is registered. */
const activeGitlinks = async (
  ctx: Context,
  rows: ReadonlyArray<GitmodulesRow>,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<IndexEntry>> => {
  const active: IndexEntry[] = [];
  for (const gitlink of gitlinks) {
    const row = rowAt(rows, gitlink.path);
    if (row !== undefined && (await isSubmoduleActive(ctx, row.name, gitlink.path))) {
      active.push(gitlink);
    }
  }
  return active;
};

/** What every path of one `init` run reads. */
interface InitRun {
  readonly ctx: Context;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly updateModes: ReadonlyMap<string, SubmoduleUpdateMode>;
  readonly resolveUrl: SubmoduleUrlResolver;
  readonly batch: ConfigBatch;
}

const SUBMODULE_SECTION = 'submodule';

/** A `set` op on the submodule subsection of `.gitmodules` / `.git/config`. */
const setSubmoduleOp = (subsection: string, key: string, value: string): ConfigOperation => ({
  kind: 'set',
  section: SUBMODULE_SECTION,
  subsection,
  key,
  value,
});

const resolveRowUrl = (
  run: Pick<InitRun, 'resolveUrl'>,
  { name, url }: PathedRow,
): Promise<string> => {
  if (url === undefined) throw invalidOption(`submodule.${name}.url`, 'no url in .gitmodules');
  return run.resolveUrl(url);
};

/** The url, then the update mode, each written only where the config has none. */
const writeRegistration = async (
  { ctx, updateModes, batch, ...run }: InitRun,
  row: PathedRow,
  path: FilePath,
): Promise<SubmoduleInitEntry> => {
  const { name } = row;
  const known = await lastSubmoduleValue(ctx, name, 'url');
  const url = known ?? (await resolveRowUrl(run, row));
  const registered = known === undefined;
  if (registered) batch.add(setSubmoduleOp(name, 'url', url));
  const knownUpdate = await lastSubmoduleValue(ctx, name, 'update');
  const update = updateModes.get(name);
  if (update === undefined) return { name, path, url, registered };
  if (knownUpdate === undefined) batch.add(setSubmoduleOp(name, 'update', update));
  return { name, path, url, registered, update };
};

const registerSubmodule = async (run: InitRun, path: FilePath): Promise<SubmoduleInitEntry> => {
  const row = rowAt(run.rows, path);
  if (row === undefined) throw submoduleNameNotFound(path);
  if (!(await isSubmoduleActive(run.ctx, row.name, path))) {
    run.batch.add(setSubmoduleOp(row.name, 'active', 'true'));
  }
  return writeRegistration(run, row, path);
};

/** Each gitlink's registration in turn: what one sets stands when the next refuses. */
const registerEach = async (
  run: InitRun,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<SubmoduleInitEntry>> => {
  const entries: SubmoduleInitEntry[] = [];
  for (const { path } of gitlinks) entries.push(await registerSubmodule(run, path));
  return entries;
};

/** {@link submoduleInit}, resolving relative urls through `shared` when the caller
 *  resolves urls of its own within one command. */
const initSubmodules = async (
  ctx: Context,
  opts: SubmoduleInitOptions,
  shared?: SubmoduleUrlResolver,
): Promise<SubmoduleInitResult> => {
  await assertOperationalRepository(ctx);
  await assertRepoSettingsValid(ctx);
  const workDir = requireWorkTree(ctx, 'submodule init');
  const index = await readIndex(ctx);
  const gitlinks = selectGitlinks(index, opts.paths);
  const settled = await readSettledRows(ctx, { workDir, entries: index.entries }, gitlinks);
  const resolveUrl = shared ?? createSubmoduleUrlResolver(ctx, workDir);
  const narrows = opts.paths === undefined && (await hasActivePathspecs(ctx));
  const selected = narrows ? await activeGitlinks(ctx, settled.rows, gitlinks) : gitlinks;
  const entries = await inConfigBatch(ctx, (batch) =>
    registerEach({ ctx, ...settled, resolveUrl, batch }, selected),
  );
  return { entries };
};

export interface SubmoduleSyncOptions {
  /** Submodule paths to sync. Default: every active submodule of the index. */
  readonly paths?: ReadonlyArray<string>;
  /** `--recursive`: descend into checked-out submodules and sync all their nested ones. */
  readonly recursive?: boolean;
}

export interface SubmoduleSyncEntry {
  readonly name: string;
  readonly path: FilePath;
  /** Resolved URL written to `submodule.<name>.url`. */
  readonly url: string;
  /** True when the checked-out submodule's own remote url was updated too. */
  readonly syncedRemote: boolean;
}

export interface SubmoduleSyncResult {
  readonly entries: ReadonlyArray<SubmoduleSyncEntry>;
}

/** The child writing its own git directory's `config`: a linked worktree's common one is left alone. */
const atPrivateConfig = (child: Context): Context => {
  const { commonDir, ...layout } = child.layout;
  return commonDir === undefined ? child : deriveContext(child, { layout: Object.freeze(layout) });
};

/** The remote already on `url`, else the one the checkout fetches from by default. */
const remoteToSync = async (child: Context, url: string): Promise<string> => {
  const config = await readConfig(child);
  const named = [...(config.remote ?? [])].find(([, remote]) => remote.url === url);
  if (named !== undefined) return named[0];
  return defaultRemoteName(config, undefined, await currentBranchName(child));
};

const configFileOf = (ctx: Context): Promise<string> =>
  realOrAsGiven(ctx, `${ctx.layout.gitDir}/config`);

/**
 * Write `url` to the remote of what is checked out at `path`; false when nothing is. A `.git` file
 * may lead to the superproject's own config: its settings then go first, as they do in git.
 */
const syncSubmoduleRemote = async (
  { ctx, batch, ownConfig }: SyncRun,
  path: FilePath,
  url: string,
): Promise<boolean> => {
  const child = await checkedOutRepository(ctx, path);
  if (child === undefined) return false;
  if ((await configFileOf(child)) === ownConfig) await batch.flush();
  const subsection = await remoteToSync(child, url);
  await updateConfigOperations(atPrivateConfig(child), [
    { kind: 'set', section: 'remote', subsection, key: 'url', value: url },
  ]);
  return true;
};

/** What every path of one `sync` level reads. */
interface SyncRun {
  readonly ctx: Context;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly resolveUrl: SubmoduleUrlResolver;
  readonly batch: ConfigBatch;
  /** The real path of the config the batch writes. */
  readonly ownConfig: string;
}

/** One gitlink's url, set here and then in its checkout; `undefined` for one left alone. */
const syncSelected = async (
  run: SyncRun,
  path: FilePath,
): Promise<SubmoduleSyncEntry | undefined> => {
  const { ctx, rows, resolveUrl, batch } = run;
  const row = rowAt(rows, path);
  if (row === undefined || !(await isSubmoduleActive(ctx, row.name, path))) return undefined;
  const url = await resolveUrl(row.url ?? '');
  await reachesModule(ctx, row.name, path);
  await validateSubmodulePath(ctx, createLeadingPathScanner(ctx), path);
  batch.add(setSubmoduleOp(row.name, 'url', url));
  const remoteUrl = await resolveUrl(row.url ?? '', upPathOf(path));
  const syncedRemote = await syncSubmoduleRemote(run, path, remoteUrl);
  return { name: row.name, path, url, syncedRemote };
};

/** Where a level lies in the descent, and how what the level above it has taken is written. */
interface SyncLevel {
  readonly depth: number;
  readonly visited: ReadonlySet<string>;
  readonly settleAbove: () => Promise<void>;
}

const TOP_LEVEL: SyncLevel = {
  depth: 0,
  visited: new Set(),
  settleAbove: async () => undefined,
};

/** Sync every submodule of the repository checked out at `path`, unless it was already entered. */
const descend = async (
  ctx: Context,
  path: FilePath,
  { depth, visited, settleAbove }: SyncLevel,
): Promise<void> => {
  const child = await checkedOutRepository(ctx, path);
  if (child === undefined || visited.has(child.layout.gitDir)) return;
  const entered = new Set([...visited, child.layout.gitDir]);
  // Stryker disable next-line ArithmeticOperator: equivalent — `depth` is consumed only by the `depth < MAX_SUBMODULE_DEPTH` cap, never the terminating condition below a 100-deep tree (the descent ends where no deeper checkout is left), so +1 vs -1 is inert for the realistic domain.
  await syncLevel(child, { recursive: true }, { depth: depth + 1, visited: entered, settleAbove });
};

/**
 * Re-point this level's submodule URLs from `.gitmodules`, path by path in index order and,
 * when `recursive`, down each checked-out submodule before the next one. `depth`/`visited`
 * bound the descent. Returns this level's entries; nested syncs are on-disk side effects.
 */
const syncLevel = async (
  ctx: Context,
  opts: SubmoduleSyncOptions,
  { depth, visited, settleAbove }: SyncLevel,
): Promise<SubmoduleSyncResult> => {
  await assertOperationalRepository(ctx);
  await assertRepoSettingsValid(ctx);
  const workDir = requireWorkTree(ctx, 'submodule sync');
  const index = await readIndex(ctx);
  const gitlinks = selectGitlinks(index, opts.paths);
  // A checkout down here may lead back to the config of the level above; without one, nothing does.
  if (gitlinks.length > 0) await settleAbove();
  const { rows } = await readSettledRows(ctx, { workDir, entries: index.entries }, gitlinks);
  const resolveUrl = createSubmoduleUrlResolver(ctx, workDir);
  // Stryker disable next-line EqualityOperator: equivalent — `<` vs `<=` differs only at depth === MAX_SUBMODULE_DEPTH (100), reachable only with 100 actually-checked-out nested submodules; the descent ends where no deeper checkout is left, well below the cap, so the boundary is inert for the realistic domain.
  const descends = opts.recursive === true && depth < MAX_SUBMODULE_DEPTH;
  const ownConfig = await realOrAsGiven(ctx, `${commonGitDir(ctx)}/config`);
  const entries = await inConfigBatch(ctx, (batch) => {
    const below = async (path: FilePath): Promise<void> => {
      if (descends) await descend(ctx, path, { depth, visited, settleAbove: batch.flush });
    };
    return syncEach({ ctx, rows, resolveUrl, batch, ownConfig }, gitlinks, below);
  });
  return { entries };
};

/** Each gitlink in turn, and what lies `below` it before the next one. */
const syncEach = async (
  run: SyncRun,
  gitlinks: ReadonlyArray<IndexEntry>,
  below: (path: FilePath) => Promise<void>,
): Promise<ReadonlyArray<SubmoduleSyncEntry>> => {
  const entries: SubmoduleSyncEntry[] = [];
  for (const { path } of gitlinks) {
    const entry = await syncSelected(run, path);
    if (entry === undefined) continue;
    entries.push(entry);
    await below(path);
  }
  return entries;
};

/**
 * Re-point the submodule URLs from `.gitmodules` (`git submodule sync`). Acts on the active
 * gitlinks of the index; a fresh clone with nothing initialised is a no-op. Writes each
 * freshly resolved URL to `submodule.<name>.url` and, when the submodule is checked out, to
 * the remote of the repository its `.git` leads to. With `recursive`, descends into each
 * checked-out submodule and syncs all of its own.
 */
export const submoduleSync = (
  ctx: Context,
  opts: SubmoduleSyncOptions = {},
): Promise<SubmoduleSyncResult> => syncLevel(ctx, opts, TOP_LEVEL);

export interface SubmoduleDeinitOptions {
  /** Submodule paths to deinitialise. Required unless `all` is set. */
  readonly paths?: ReadonlyArray<string>;
  /** Deinitialise every submodule. Required when `paths` is empty/omitted. */
  readonly all?: boolean;
  /** Discard a submodule working tree that has local modifications. */
  readonly force?: boolean;
}

export interface SubmoduleDeinitEntry {
  readonly name: string;
  readonly path: FilePath;
  /** The raw `.gitmodules` URL (git's unregister message reports this form). */
  readonly url: string;
  /** True when a populated working tree was cleared. */
  readonly cleared: boolean;
}

export interface SubmoduleDeinitResult {
  readonly entries: ReadonlyArray<SubmoduleDeinitEntry>;
}

/**
 * The submodule's config stops naming a working tree nothing is checked out in: git cannot run in
 * a git directory whose `core.worktree` is gone. A key held twice, or a config git cannot read, is
 * a warning there and stays as it is, for the submodule is already cleared.
 */
const forgetWorkTree = async (child: Context): Promise<void> => {
  try {
    await unsetConfigEntry({ ctx: child, key: 'core.worktree', scope: 'local' });
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
  }
};

/** Clear a submodule working-tree directory's contents, keeping the empty dir. */
const clearDirectory = async (ctx: Context, dir: string): Promise<boolean> => {
  if ((await ctx.fs.readdir(dir)).length === 0) return false;
  await ctx.fs.rmRecursive(dir);
  await ctx.fs.mkdir(dir);
  return true;
};

/** Clear what is checked out in `dir`, which stands. */
const clearWorktree = async (
  ctx: Context,
  dir: string,
  child: Context | undefined,
): Promise<boolean> => {
  const cleared = await clearDirectory(ctx, dir);
  if (child !== undefined) await forgetWorkTree(child);
  return cleared;
};

/** What every path of one `deinit` run reads. */
interface DeinitRun {
  readonly ctx: Context;
  readonly workDir: string;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  /** Asked before a directory is emptied; none under `force`. */
  readonly assertRemovable: RemovalCheck | undefined;
}

const assertDeinitScope = ({ paths, all }: SubmoduleDeinitOptions): void => {
  const hasPaths = paths !== undefined && paths.length > 0;
  if (all === true && hasPaths) {
    throw invalidOption('submodule.deinit', 'pathspec and --all are incompatible');
  }
  if (all !== true && !hasPaths) {
    throw invalidOption('submodule.deinit', "use 'all: true' to deinitialise every submodule");
  }
};

/** A repository inside the directory, or behind a link to one, leaves it before anything goes. */
const keepRepository = async (ctx: Context, path: FilePath, row: PathedRow): Promise<void> => {
  const dotGit = `${joinPath(requireWorkTree(ctx, 'submodule deinit'), path)}/.git`;
  if ((await statOrUnreachable(ctx, dotGit))?.isDirectory !== true) return;
  await absorbGitDirs(ctx, createLeadingPathScanner(ctx), [path], [row], 'write-through');
};

/** Empty the directory at `path`, unless git's removal check refuses it. */
const clearCheckout = async (run: DeinitRun, path: FilePath, row: PathedRow): Promise<boolean> => {
  await keepRepository(run.ctx, path, row);
  await run.assertRemovable?.(path);
  const child = await deriveSubmoduleContext(run.ctx, row.name, path);
  return clearWorktree(run.ctx, joinPath(run.workDir, path), child);
};

/** git's `mkdir`: what stands at the path stays, and no parent is made. */
const restoreDirectory = async (ctx: Context, absolute: string): Promise<void> => {
  if ((await lstatIfReachable(ctx.fs, absolute)) !== undefined) return;
  if ((await lstatIfReachable(ctx.fs, dirname(absolute)))?.isDirectory !== true) return;
  await ctx.fs.mkdir(absolute);
};

const unregister = async (ctx: Context, name: string): Promise<void> => {
  if ((await readConfig(ctx)).submodule?.has(name) !== true) return;
  await updateConfigOperations(ctx, [
    { kind: 'removeSection', section: SUBMODULE_SECTION, subsection: name },
  ]);
};

/** One gitlink, finished before the next; `undefined` for one without a row. */
const deinitOne = async (
  run: DeinitRun,
  path: FilePath,
): Promise<SubmoduleDeinitEntry | undefined> => {
  await validateSubmodulePath(run.ctx, createLeadingPathScanner(run.ctx), path);
  const row = rowAt(run.rows, path);
  if (row === undefined) return undefined;
  await reachesModule(run.ctx, row.name, path);
  const directory = joinPath(run.workDir, path);
  const standing = (await lstatIfReachable(run.ctx.fs, directory))?.isDirectory === true;
  const cleared = standing && (await clearCheckout(run, path, row));
  await restoreDirectory(run.ctx, directory);
  await unregister(run.ctx, row.name);
  return { name: row.name, path, url: row.url ?? '', cleared };
};

/**
 * Unregister submodules and clear their working trees (`git submodule deinit`).
 * Requires `paths` or `all`, and takes the gitlinks of the index in its order. A
 * repository inside a submodule's directory moves under `.git/modules/<name>`, the
 * directory is emptied, `core.worktree` is unset there and the `.git/config` section
 * goes. Without `force`, a submodule `git rm` would refuse to remove is left as it is.
 */
export const submoduleDeinit = async (
  ctx: Context,
  opts: SubmoduleDeinitOptions = {},
): Promise<SubmoduleDeinitResult> => {
  await assertOperationalRepository(ctx);
  const workDir = requireWorkTree(ctx, 'submodule deinit');
  assertDeinitScope(opts);
  const index = await readIndex(ctx);
  const gitlinks = selectGitlinks(index, opts.all === true ? undefined : opts.paths);
  const { rows } = await readSettledRows(ctx, { workDir, entries: index.entries }, gitlinks);
  const assertRemovable = opts.force === true ? undefined : createRemovalCheck(ctx, workDir, index);
  const run = { ctx, workDir, rows, assertRemovable };
  const entries: SubmoduleDeinitEntry[] = [];
  for (const { path } of gitlinks) {
    const entry = await deinitOne(run, path);
    if (entry !== undefined) entries.push(entry);
  }
  return { entries };
};

export interface SubmoduleListOptions {
  /** Tree-ish to walk. Default: `'HEAD'`. */
  readonly ref?: string;
  /** Descend into nested submodules' own `.gitmodules`. Default: `false`. */
  readonly recursive?: boolean;
  /**
   * Cap on recursion depth. Default: `MAX_SUBMODULE_DEPTH`. Entries at exactly
   * this depth are yielded but not recursed into.
   */
  readonly maxDepth?: number;
}

export interface SubmoduleListResult {
  readonly entries: ReadonlyArray<SubmoduleEntry>;
}

const coerceRef = (ref: string, config: HashConfig): RefName | ObjectId =>
  isOid(ref, config) ? ObjectId.from(ref) : validateRefName(ref);

/** The entry's path within the repository whose tree records it. */
const ownerRelativePath = ({ path, parent }: SubmoduleEntry): FilePath =>
  parent === undefined ? path : (path.slice(parent.length + 1) as FilePath);

const isActiveEntry = ({ entry, owner }: OwnedSubmoduleEntry): Promise<boolean> =>
  isSubmoduleActive(owner, entry.name, ownerRelativePath(entry));

/** git's status goes into a submodule only once it is active and its `.git` leads to a repository. */
const isEntered = async (ctx: Context, owned: OwnedSubmoduleEntry): Promise<boolean> =>
  (await isActiveEntry(owned)) &&
  (await probeGitlinkCheckout(ctx, owned.entry.path)).kind === 'repository';

/** The gitlinks git's status goes through in a repository: with none, it reads no `.gitmodules`. */
const statusGitlinks = async (owner: Context): Promise<ReadonlySet<string>> => {
  const workDir = requireWorkTree(owner, 'submodule status');
  const index = await readIndex(owner);
  const gitlinks = selectGitlinks(index, undefined);
  await readSettledRows(owner, { workDir, entries: index.entries }, gitlinks);
  return new Set(gitlinks.map(({ path }) => path));
};

type RowsCheck = (owned: OwnedSubmoduleEntry) => Promise<void>;

/**
 * Refuse, once per repository, the `.gitmodules` git's status would read there. git goes into a
 * submodule from the index that holds it, so one that only the walked tree holds is not read.
 */
const createRowsCheck = (): RowsCheck => {
  const gitlinksOf = new Map<Context, ReadonlySet<string>>();
  const entered = new Set<string>();
  return async ({ entry, owner }) => {
    if (entry.parent !== undefined && !entered.has(entry.parent)) return;
    const gitlinks = gitlinksOf.get(owner) ?? (await statusGitlinks(owner));
    gitlinksOf.set(owner, gitlinks);
    if (gitlinks.has(ownerRelativePath(entry))) entered.add(entry.path);
  };
};

/** What is checked out at the entry. git refuses a link along a submodule's path, a `.gitmodules` it cannot take, and a `.git` file it cannot follow. */
const assertListable = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  checkRows: RowsCheck,
  owned: OwnedSubmoduleEntry,
): Promise<RepositoryCheckout | undefined> => {
  const { path } = owned.entry;
  await validateSubmodulePath(ctx, scanner, path);
  await checkRows(owned);
  return readableCheckout(ctx, path);
};

/**
 * Drain the walk in order. git checks each entry's path and `.git`, and runs the repository's
 * diff config pass at each active checked-out submodule, before reaching the next entry.
 */
const collectCheckingDiffConfig = async (
  ctx: Context,
  walk: AsyncIterable<OwnedSubmoduleEntry>,
): Promise<SubmoduleEntry[]> => {
  const scanner = createLeadingPathScanner(ctx);
  const checkRows = createRowsCheck();
  const entries: SubmoduleEntry[] = [];
  for await (const owned of walk) {
    const checkout = await assertListable(ctx, scanner, checkRows, owned);
    const active = await isActiveEntry(owned);
    if (active && checkout !== undefined) await assertDiffConfigValid(owned.owner, 'basic');
    entries.push(owned.entry);
  }
  return entries;
};

export const submoduleList = async (
  ctx: Context,
  opts: SubmoduleListOptions = {},
): Promise<SubmoduleListResult> => {
  await assertOperationalRepository(ctx);
  requireWorkTree(ctx, 'submodule status');
  const ref = coerceRef(opts.ref ?? 'HEAD', ctx.hashConfig);
  const recursive = opts.recursive === true;
  const walk = walkOwnedSubmodules(
    ctx,
    {
      ref,
      recursive,
      // Stryker disable next-line ConditionalExpression,ObjectLiteral: equivalent — `walkOwnedSubmodules` reads `options?.maxDepth ?? MAX_SUBMODULE_DEPTH`, so spreading `{ maxDepth: undefined }` is identical to spreading `{}`; the conditional only exists to keep the spread well-typed under `exactOptionalPropertyTypes`.
      ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    },
    (owned) => isEntered(ctx, owned),
  );
  return { entries: await collectCheckingDiffConfig(ctx, walk) };
};

export interface SubmoduleAddOptions {
  /** Submodule URL — stored verbatim in `.gitmodules`, resolved for `.git/config`. */
  readonly url: string;
  /** Worktree-relative checkout path. */
  readonly path: string;
  /** `.gitmodules` subsection name. Default: `path` (git's `--name` default). */
  readonly name?: string;
  /** `-b`: track this branch instead of the remote default HEAD. */
  readonly branch?: string;
}

export interface SubmoduleAddEntry {
  readonly name: string;
  readonly path: FilePath;
  /** Resolved URL written to `.git/config` + the module's `remote.origin.url`. */
  readonly url: string;
  /** Submodule HEAD oid staged as the gitlink. */
  readonly id: ObjectId;
  /** Checked-out branch (remote default HEAD branch, or `branch`). */
  readonly branch: string;
}

export type SubmoduleAddResult = SubmoduleAddEntry;

/** Reject empty/unsafe `name`/`path`/`url` before any filesystem mutation. */
const assertAddInputs = (name: string, path: string, url: string): void => {
  if (url === '') throw invalidOption('submodule.add', 'url must not be empty');
  if (path === '') throw invalidOption('submodule.add', 'path must not be empty');
  // The index names it with U+FFFD, so the checkout would stand under another name than the entry.
  if (hasEscapedBytes(path))
    throw unsupportedOperation('submodule.add', 'the path holds a byte that is not UTF-8');
  if (isUnsafeSubmoduleName(name))
    throw invalidOption('submodule.add.name', `unsafe name '${name}'`);
  if (isUnsafeSubmoduleName(path))
    throw invalidOption('submodule.add.path', `unsafe path '${path}'`);
};

/** Refuse when the index tracks the target path, or anything below it. */
const assertPathFree = (entries: ReadonlyArray<IndexEntry>, path: string): void => {
  const below = `${path}/`;
  if (entries.some((entry) => entry.path === path || entry.path.startsWith(below))) {
    throw submodulePathExists(path);
  }
};

/** git's `is_writing_gitmodules_ok`: a `.gitmodules` recorded in the index or in HEAD but gone from the work tree would be written anew, without its rows. */
const assertGitmodulesWritable = async (
  ctx: Context,
  { workDir, entries }: GitmodulesSource,
): Promise<void> => {
  if (await ctx.fs.exists(joinPath(workDir, GITMODULES_FILE))) return;
  const staged = entries.some((entry) => entry.path === GITMODULES_FILE && isStageZero(entry));
  if (staged || (await headGitmodulesBlob(ctx)) !== undefined) {
    throw fileNotFound(GITMODULES_FILE);
  }
};

/** A directory at the target, whatever it holds, is not cloned into. */
const assertNoDirectory = async (ctx: Context, workDir: string, path: string): Promise<void> => {
  const found = await lstatIfReachable(ctx.fs, joinPath(workDir, path));
  if (found?.isDirectory === true) throw fileExists(path);
};

/** A name has one path, the last one the file gives it; a name held for another path is taken. */
const assertNameFree = async (
  ctx: Context,
  source: GitmodulesSource,
  name: string,
  path: string,
): Promise<void> => {
  const rows = await readGitmodulesRows(ctx, source);
  validateRows(rows);
  const used = rows.find((row) => row.name === name)?.path;
  if (used !== undefined && used !== path) {
    throw invalidOption('submodule.add.name', `'${name}' already used for path '${used}'`);
  }
};

/** A directory where the repository of the name goes, whatever it holds, is not cloned into. */
const assertNoModule = async (ctx: Context, name: string): Promise<void> => {
  if (await isModuleThere(ctx, moduleGitDir(ctx, name))) {
    throw fileExists(`.git/modules/${name}`);
  }
};

/** git runs a dry `git add` of the path before it clones, and that one takes the index lock. */
const assertIndexUnlocked = async (ctx: Context): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  await lock.release();
};

/** git's checks on the target of `add`, in git's order, all before anything is requested. */
const assertAddTarget = async (
  ctx: Context,
  workDir: string,
  name: string,
  path: FilePath,
): Promise<void> => {
  const source = { workDir, entries: (await readIndex(ctx)).entries };
  await assertGitmodulesWritable(ctx, source);
  await validateSubmodulePath(ctx, createLeadingPathScanner(ctx), path);
  assertPathFree(source.entries, path);
  await assertIndexUnlocked(ctx);
  await assertNoDirectory(ctx, workDir, path);
  await assertNameFree(ctx, source, name, path);
  await assertNoModule(ctx, name);
};

/**
 * Write the `.gitmodules` `[submodule "<name>"]` block (`path`, `url`, optional
 * `branch`). End-of-section insertion preserves forward order: `path`→`url`→`branch`.
 */
const writeGitmodulesEntry = async (
  ctx: Context,
  workDir: string,
  name: string,
  path: string,
  rawUrl: string,
  branch: string | undefined,
): Promise<void> => {
  const file = joinPath(workDir, GITMODULES_FILE);
  const existing = (await ctx.fs.exists(file)) ? await readEscapedText(ctx, file) : '';
  const ordered = [setSubmoduleOp(name, 'path', path), setSubmoduleOp(name, 'url', rawUrl)];
  if (branch !== undefined) ordered.push(setSubmoduleOp(name, 'branch', branch));
  let text = existing;
  for (const op of ordered) text = applyConfigOpInText(text, op);
  await writeEscapedText(ctx, file, text);
};

/** The entries once `entry` is among them: it takes its path, and that of a file it now stands below. */
const withEntry = (
  merged: ReadonlyArray<StageZeroEntry>,
  entry: StageZeroEntry,
): ReadonlyArray<StageZeroEntry> => {
  const entries = new Map<IndexPathKey, StageZeroEntry>(merged.map((e) => [indexPathKey(e), e]));
  for (const above of entriesAtLeadingDirectories(entries, entry.path)) {
    entries.delete(indexPathKey(above));
  }
  entries.set(indexPathKey(entry), entry);
  return [...entries.values()];
};

/** One `git add` of an entry: the index locked, read, rewritten and replaced. */
const stageEntry = async (ctx: Context, entry: StageZeroEntry): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const index = await readIndex(ctx);
    await lock.commit(
      rewriteStageZero(index.entries, (merged) => withEntry(merged, entry)),
      'update',
    );
  } finally {
    await lock.release();
  }
};

const DOT_GIT = '.git';

/** Whether git's walk takes a component of `path` for a git directory, which it never looks into. */
const runsThroughDotGit = async (ctx: Context, path: FilePath): Promise<boolean> => {
  const components = path.split('/');
  if (components.includes(DOT_GIT)) return true;
  const folds = (await readConfig(ctx)).core?.ignoreCase === true;
  return folds && components.some(isDotGitWalkEntry);
};

const outsideSparseCheckout = (path: string): TsgitError =>
  unsupportedOperation('submodule.add', `${path} is outside the sparse checkout`);

/** git looks a repository it adds up by its path and a final slash: a pattern for the directory holds it. */
const assertInsideSparseCheckout = async (ctx: Context, path: FilePath): Promise<void> => {
  const isInside = await loadSparseLookup(ctx);
  if (isInside === undefined || isInside(`${path}/` as FilePath)) return;
  throw outsideSparseCheckout(path);
};

/**
 * The gitlink of what is checked out at `path`, staged. git passes over one below a git directory,
 * and refuses, before it stages anything, a path outside the sparse checkout, then one its index
 * cannot hold.
 */
const stageGitlink = async (
  ctx: Context,
  workDir: string,
  path: FilePath,
  id: ObjectId,
): Promise<void> => {
  if (await runsThroughDotGit(ctx, path)) return;
  await assertInsideSparseCheckout(ctx, path);
  indexPathRulesOf(ctx).validateIndexPath(path, NO_PARSER_OFFSET, FILE_MODE.GITLINK);
  const stat = await ctx.fs.lstat(joinPath(workDir, path));
  await stageEntry(ctx, indexEntryFromStat(stat, FILE_MODE.GITLINK, id, path));
};

/** git's `git add --force .gitmodules`: its mode and its conversion are those of any tracked file. */
const stageGitmodules = async (ctx: Context): Promise<void> => {
  const { sparse } = await add(ctx, [GITMODULES_FILE], { force: true });
  if (sparse.length > 0) throw outsideSparseCheckout(GITMODULES_FILE);
};

/**
 * git refuses a submodule whose object format differs from the
 * superproject's — a cross-width gitlink oid cannot be represented in the
 * superproject's own tree (`error: cannot add a submodule of a different
 * hash algorithm`). `clone` always ADOPTS the peer's algorithm for the
 * child's own on-disk repository (its own doc comment), so by the time this
 * runs the absorbed gitdir already holds the submodule's true width. The
 * check compares `clone`'s REPORTED adopted format against the
 * superproject's — never a width read through `child`, whose Context still
 * carries the SUPERPROJECT's inherited `hashConfig` here (Context is
 * immutable, and `clone`'s internally-adopted context never escapes it), and
 * never an inference from a fetched oid's width. Reading the width off
 * `fetchedRefs` would leave a hole: `writeFetchedRefs` drops `HEAD`, unsafe
 * names, and every namespace outside `refs/heads/*` and `refs/tags/*`, so a
 * peer advertising only e.g. `refs/pull/1/head` clones successfully with an
 * EMPTY `fetchedRefs` and the guard would silently pass. The submodule URL
 * comes from `.gitmodules`, so that peer is attacker-influenceable.
 */
const assertSameObjectFormat = (ctx: Context, cloned: CloneResult): void => {
  const remote = cloned.objectFormat;
  if (remote === ctx.hashConfig.algorithm) return;
  throw submoduleObjectFormatMismatch(ctx.hashConfig.algorithm, remote);
};

/** git cannot make the leading directories of a clone beneath a file: refused before the clone. */
const assertNoFileAbove = async (ctx: Context, workDir: string, path: string): Promise<void> => {
  for (const above of leadingDirectoriesOf(path)) {
    const found = await lstatIfReachable(ctx.fs, joinPath(workDir, above));
    if (found?.isFile === true) throw notADirectory(path);
  }
};

/**
 * Clone a submodule into its absorbed gitdir (`child`) and connect the worktree to it:
 * the `.git` gitfile, then the module's `core.worktree`. Shared by `add` and `update`'s
 * clone-if-missing step; the caller then materialises / checks out the worktree.
 */
const cloneSubmoduleInto = async (
  ctx: Context,
  workDir: string,
  child: Context,
  resolvedUrl: string,
  name: string,
  path: string,
): Promise<void> => {
  await refuseNestedModuleDir(ctx, name);
  // git makes this before its clone looks at the target, so a refused target leaves it behind.
  await ctx.fs.mkdir(dirname(child.layout.gitDir));
  if (await isPopulated(ctx, joinPath(workDir, path))) {
    throw targetDirectoryNotEmpty(path as FilePath);
  }
  await assertNoFileAbove(ctx, workDir, path);
  // A file in the module's place refuses the clone, and git has made the work tree by then.
  if ((await lstatIfReachable(ctx.fs, child.layout.gitDir)) !== undefined) {
    await ctx.fs.mkdir(joinPath(workDir, path));
  }
  const cloned = await clone(child, { url: resolvedUrl });
  assertSameObjectFormat(ctx, cloned);
  await connectWorkTreeAndGitDir(ctx, path as FilePath, child.layout.gitDir);
};

/** The short branch name HEAD points at, or `''` when detached. */
const headBranchName = (head: { kind: string; target?: string }): string =>
  head.kind === 'symbolic' && head.target?.startsWith(HEADS_PREFIX) === true
    ? head.target.slice(HEADS_PREFIX.length)
    : '';

/**
 * Create the local tracking branch `refs/heads/<branch>` at `origin/<branch>`
 * with `branch.<branch>.{remote,merge}`, mirroring git's `checkout -b <branch>
 * origin/<branch>` (reflog `branch: Created from origin/<branch>`). Then switch
 * the submodule onto it — `add -b`'s post-clone step.
 */
const checkoutTrackingBranch = async (child: Context, branch: string): Promise<void> => {
  const oid = await resolveRef(child, `refs/remotes/origin/${branch}` as RefName);
  const ref = `${HEADS_PREFIX}${branch}` as RefName;
  await getRefStore(child).applyRefUpdates([
    {
      kind: 'set',
      name: ref,
      id: oid,
      reflog: {
        oldId: zeroOid(child.hashConfig),
        newId: oid,
        message: branchCreatedFrom(`origin/${branch}`),
      },
    },
  ]);
  await updateConfigOperations(child, [
    { kind: 'set', section: 'branch', subsection: branch, key: 'remote', value: 'origin' },
    { kind: 'set', section: 'branch', subsection: branch, key: 'merge', value: ref },
  ]);
  // The fresh clone has no index yet; git checks the branch out forced (`checkout -f -B`).
  await checkout(child, { rev: branch, force: true });
};

/** The repository `<path>/.git` leads to; a path without one is refused. */
const reachedRepository = async (ctx: Context, path: FilePath): Promise<Context> => {
  const reached = await checkedOutRepository(ctx, path);
  if (reached === undefined) throw notARepository(`${path}/.git` as FilePath);
  return reached;
};

/** What `add` records of the checkout it made. */
interface AddedCheckout {
  readonly id: ObjectId;
  readonly branch: string;
}

/** git's `checkout -f` in the repository reached: onto `branch` when one is asked for. */
const checkOutAdded = async (
  reached: Context,
  branch: string | undefined,
): Promise<AddedCheckout> => {
  if (branch !== undefined) await checkoutTrackingBranch(reached, branch);
  else await checkout(reached, { rev: 'HEAD', force: true });
  const head = await getRefStore(reached).resolveDirect(HEAD_REF);
  return { id: await resolveRef(reached, HEAD_REF), branch: headBranchName(head) };
};

const LINE_FEED = '\n';

/** git goes on when it cannot write the url: a name no section header can hold is refused at `.gitmodules`. */
const registerUrl = async (ctx: Context, name: string, url: string): Promise<void> => {
  if (name.includes(LINE_FEED)) return;
  await updateConfigOperations(ctx, [setSubmoduleOp(name, 'url', url)]);
};

/** `active`, unless `submodule.active` covers the path. */
const registerActive = async (ctx: Context, name: string, path: FilePath): Promise<void> => {
  if (await isCoveredByActivePathspecs(ctx, path)) return;
  await updateConfigOperations(ctx, [setSubmoduleOp(name, 'active', 'true')]);
};

/** The url registered, the gitlink staged, `.gitmodules` written and staged, then `active`: git's order. */
const recordAdded = async (
  ctx: Context,
  workDir: string,
  opts: SubmoduleAddOptions,
  { name, id, url }: { readonly name: string; readonly id: ObjectId; readonly url: string },
): Promise<void> => {
  const path = opts.path as FilePath;
  await registerUrl(ctx, name, url);
  await stageGitlink(ctx, workDir, path, id);
  await writeGitmodulesEntry(ctx, workDir, name, path, opts.url, opts.branch);
  await stageGitmodules(ctx);
  await registerActive(ctx, name, path);
};

/**
 * Clone a new submodule into the worktree + `.git/modules/<name>` and register
 * it (`git submodule add`). Clones the remote into the absorbed gitdir, connects
 * the worktree to it, checks out in the repository the `.git` file leads to and
 * in the work tree that repository records, registers the url in `.git/config`, stages the
 * gitlink, writes and stages `.gitmodules`, and records `submodule.<name>.active` where
 * `submodule.active` does not cover the path.
 * Refuses, before anything is requested, an unsafe or empty name/path/url, a
 * target git would not write to and a name already used.
 */
export const submoduleAdd = async (
  ctx: Context,
  opts: SubmoduleAddOptions,
): Promise<SubmoduleAddResult> => {
  await assertOperationalRepository(ctx);
  const workDir = requireWorkTree(ctx, 'submodule add');
  const name = opts.name ?? opts.path;
  assertAddInputs(name, opts.path, opts.url);
  // Validate `branch` as a ref component — it is joined into `refs/heads/<branch>`
  // and written as a file, so an unchecked `../`-laden value could traverse out
  // of the module gitdir.
  if (opts.branch !== undefined) validateRefName(`${HEADS_PREFIX}${opts.branch}`);
  const path = opts.path as FilePath;
  await assertAddTarget(ctx, workDir, name, path);
  const url = await createSubmoduleUrlResolver(ctx, workDir)(opts.url);
  const child = deriveSubmoduleCloneContext(ctx, name, path);
  await cloneSubmoduleInto(ctx, workDir, child, url, name, path);
  const reached = await inRecordedWorkTree(await reachedRepository(ctx, path));
  const added = await checkOutAdded(reached, opts.branch);
  await recordAdded(ctx, workDir, opts, { name, id: added.id, url });
  return { name, path, url, ...added };
};

export interface SubmoduleUpdateOptions {
  /** Submodule paths to update. Default: every active submodule of the index. */
  readonly paths?: ReadonlyArray<string>;
  /** `--init`: register an unregistered submodule before updating it. */
  readonly init?: boolean;
  /** `--checkout`/`--rebase`/`--merge`: override the configured update mode. */
  readonly mode?: SubmoduleUpdateMode;
}

export interface SubmoduleUpdateEntry {
  readonly name: string;
  readonly path: FilePath;
  /** Pinned gitlink oid the submodule was reconciled to. */
  readonly id: ObjectId;
  /** Mode actually applied. */
  readonly mode: SubmoduleUpdateMode;
  /** True when this call cloned the module gitdir. */
  readonly cloned: boolean;
  /** True when the submodule HEAD/branch moved (false ⇒ already in sync / none). */
  readonly changed: boolean;
}

export interface SubmoduleUpdateResult {
  readonly entries: ReadonlyArray<SubmoduleUpdateEntry>;
}

/**
 * Reconcile a submodule to the pinned oid per `mode`, unless `HEAD` is there
 * already. `checkout` detaches HEAD at the pin; `rebase`/`merge` delegate to the
 * faithful `rebaseRun`/`mergeRun` on the submodule's current branch. Returns
 * whether the submodule HEAD moved.
 */
const reconcileSubmodule = async (
  child: Context,
  pinned: ObjectId,
  mode: SubmoduleUpdateMode,
): Promise<boolean> => {
  const before = await resolveRef(child, HEAD_REF);
  // git compares the commit `HEAD` resolves to: a branch already at the pin stays.
  if (before === pinned) return false;
  if (mode === 'checkout') {
    // Stryker disable next-line BooleanLiteral: equivalent — `pinned` is always a raw commit oid (never a branch name), and checking out a raw oid detaches HEAD unconditionally, so `detach: false` yields the identical detached-at-pin HEAD as `detach: true`.
    await checkout(child, { rev: pinned, detach: true });
    return true;
  }
  if (mode === 'rebase') await rebaseRun(child, { upstream: pinned });
  else await mergeRun(child, { rev: pinned });
  return (await resolveRef(child, HEAD_REF)) !== before;
};

/** What every submodule of one `update` run reads. */
interface UpdateRun {
  readonly ctx: Context;
  readonly workDir: string;
  readonly opts: SubmoduleUpdateOptions;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly updateModes: ReadonlyMap<string, SubmoduleUpdateMode>;
  readonly resolveUrl: SubmoduleUrlResolver;
}

type SelectedSubmodule = Omit<SubmoduleUpdateEntry, 'cloned' | 'changed'>;

/**
 * The update mode a submodule declares, by precedence: `opts.mode` (CLI) over config
 * `submodule.<n>.update` over the `.gitmodules` mode over the `checkout` default. The config is
 * read, and refuses a last line without a value, whichever wins.
 */
const declaredUpdate = async (run: UpdateRun, name: string): Promise<string> => {
  const configured = await lastSubmoduleValue(run.ctx, name, 'update');
  return run.opts.mode ?? configured ?? run.updateModes.get(name) ?? 'checkout';
};

/** The declared mode, refused as the `.gitmodules` one is when git has none of that name. */
const settledMode = (name: string, declared: string): SubmoduleUpdateMode => {
  const mode = parseUpdateMode(declared);
  if (mode === undefined) {
    throw invalidOption(`submodule.${name}.update`, `invalid value '${declared}'`);
  }
  return mode;
};

/** The url the config records, else the one of `.gitmodules`, resolved. */
const updateUrl = async (run: UpdateRun, row: PathedRow): Promise<string> =>
  (await lastSubmoduleValue(run.ctx, row.name, 'url')) ?? resolveRowUrl(run, row);

/** A submodule after the first pass: `connected` when this call wrote its `.git`. */
interface Prepared extends Omit<SubmoduleUpdateEntry, 'changed'> {
  readonly connected: boolean;
}

/** Git's `connect_work_tree_and_git_dir` over a module that is there: its index goes first. */
const reconnectModule = async (
  { ctx, workDir }: UpdateRun,
  { name, path }: SelectedSubmodule,
  moduleDir: string,
): Promise<void> => {
  await refuseNestedModuleDir(ctx, name);
  // git makes the leading directories before it drops the index: a file there keeps it.
  await assertNoFileAbove(ctx, workDir, path);
  const index = `${moduleDir}/index`;
  if (await ctx.fs.exists(index)) await ctx.fs.rm(index);
  await connectWorkTreeAndGitDir(ctx, path, moduleDir);
};

/** git takes any directory for the module, a repository or not: it never clones into one. */
const isModuleThere = async (ctx: Context, moduleDir: string): Promise<boolean> =>
  (await statOrUnreachable(ctx, moduleDir))?.isDirectory === true;

/** Write `.git` over the module, cloned first when it is not there; true when it was cloned. */
const layDown = async (
  run: UpdateRun,
  selected: SelectedSubmodule,
  child: Context,
  url: string,
): Promise<boolean> => {
  const { name, path } = selected;
  if (await isModuleThere(run.ctx, child.layout.gitDir)) {
    await reconnectModule(run, selected, child.layout.gitDir);
    return false;
  }
  await cloneSubmoduleInto(run.ctx, run.workDir, child, url, name, path);
  return true;
};

/** The first pass of one submodule: `.git`, not the module directory, says what is laid down. */
const prepareOne = async (
  run: UpdateRun,
  selected: SelectedSubmodule,
  url: string,
): Promise<Prepared> => {
  const { name, path } = selected;
  // A name the file system cannot hold is refused, whether or not anything is laid down.
  const child = deriveSubmoduleCloneContext(run.ctx, name, path);
  // A scanner per submodule: the clone of an earlier one can change the tree.
  await validateSubmodulePath(run.ctx, createLeadingPathScanner(run.ctx), path);
  const dotGit = joinPath(run.workDir, `${path}/.git`);
  const connected = (await lstatIfReachable(run.ctx.fs, dotGit)) === undefined;
  const cloned = connected && (await layDown(run, selected, child, url));
  return { ...selected, connected, cloned };
};

/**
 * What the first pass does for one gitlink; `undefined` for one git leaves out. The refusals
 * here stop the run at once, those of the returned step let the next submodules have theirs.
 */
const selectedUpdate = async (
  run: UpdateRun,
  entry: IndexEntry,
): Promise<(() => Promise<Prepared>) | undefined> => {
  const row = isStageZero(entry) ? rowAt(run.rows, entry.path) : undefined;
  if (row === undefined) return undefined;
  const selected = { name: row.name, path: entry.path, id: entry.id };
  const declared = await declaredUpdate(run, row.name);
  // git leaves such a submodule before it asks whether it is active, or for its url.
  if (declared === 'none') {
    return async () => ({ ...selected, mode: 'none', connected: false, cloned: false });
  }
  if (!(await isSubmoduleActive(run.ctx, row.name, entry.path))) return undefined;
  const mode = settledMode(row.name, declared);
  const url = await updateUrl(run, row);
  return () => prepareOne(run, { ...selected, mode }, url);
};

/**
 * Run the step planned for each item. A tolerated refusal lets the following items run; the
 * first one is thrown when all have.
 */
const runTolerating = async <Item, Done>(
  items: ReadonlyArray<Item>,
  tolerated: (refusal: TsgitError) => boolean,
  plan: (item: Item) => Promise<(() => Promise<Done>) | undefined>,
): Promise<ReadonlyArray<Done>> => {
  const done: Done[] = [];
  const refusals: TsgitError[] = [];
  for (const item of items) {
    const step = await plan(item);
    if (step === undefined) continue;
    try {
      done.push(await step());
    } catch (error) {
      if (!(error instanceof TsgitError) || !tolerated(error)) throw error;
      refusals.push(error);
    }
  }
  const [first] = refusals;
  if (first !== undefined) throw first;
  return done;
};

const prepareUpdates = (
  run: UpdateRun,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<Prepared>> =>
  runTolerating(
    gitlinks,
    ({ data }) => data.code !== 'OPERATION_ABORTED',
    (gitlink) => selectedUpdate(run, gitlink),
  );

/**
 * git's `checkout -f` where `.git` was missing. A repository this call has just cloned is
 * checked out unforced: whatever stands at the path by then is not of its making.
 */
const checkOutConnected = async (
  ctx: Context,
  child: Context,
  { name, path, id, cloned }: Prepared,
): Promise<void> => {
  const own = deriveSubmoduleCloneContext(ctx, name, path).layout.gitDir;
  const force = !(cloned && child.layout.gitDir === own);
  await checkout(child, { rev: id, detach: true, force });
};

/** The second pass of one submodule, in the repository its `.git` leads to. */
const updateOne = async (ctx: Context, prepared: Prepared): Promise<SubmoduleUpdateEntry> => {
  const { connected, ...entry } = prepared;
  if (entry.mode === 'none') return { ...entry, changed: false };
  await validateSubmodulePath(ctx, createLeadingPathScanner(ctx), entry.path);
  const child = await reachedRepository(ctx, entry.path);
  await recordWorkTree(child);
  await readObject(child, entry.id);
  if (!connected) {
    return { ...entry, changed: await reconcileSubmodule(child, entry.id, entry.mode) };
  }
  await checkOutConnected(ctx, child, prepared);
  return { ...entry, mode: 'checkout', changed: true };
};

const checkOutPrepared = (
  ctx: Context,
  prepared: ReadonlyArray<Prepared>,
): Promise<ReadonlyArray<SubmoduleUpdateEntry>> =>
  runTolerating(
    prepared,
    ({ data }) => data.code === 'CHECKOUT_OVERWRITE_DIRTY',
    async (one) => () => updateOne(ctx, one),
  );

/**
 * Bring each active, selected submodule to its pinned commit (`git submodule
 * update`), in the order of the gitlinks of the index; an unmerged one and one
 * without a `.gitmodules` row are left out. With `init`, the whole of `init` runs
 * first. `<path>/.git` decides, not the module directory, and the work is done in
 * two passes. The first writes a missing `.git`, cloning into
 * `.git/modules/<name>` when the module is not there. The second works in the
 * repository `.git` leads to: a `.git` just written is checked out detached at
 * the pin, the others follow their `update` mode
 * (`checkout`/`rebase`/`merge`/`none`; `opts.mode` overrides). A submodule that
 * cannot be laid down, or whose local changes are in the way, lets the others
 * run; the first refusal is thrown at the end of its pass, and nothing is checked
 * out after a refusal of the first. Refuses `OBJECT_NOT_FOUND` when the
 * repository does not hold the pin (the remote-advanced case — tsgit has no
 * incremental fetch).
 */
export const submoduleUpdate = async (
  ctx: Context,
  opts: SubmoduleUpdateOptions = {},
): Promise<SubmoduleUpdateResult> => {
  await assertOperationalRepository(ctx);
  const workDir = requireWorkTree(ctx, 'submodule update');
  const index = await readIndex(ctx);
  const gitlinks = selectGitlinks(index, opts.paths);
  // git reads the file for its own settings too, so one it cannot parse refuses without a gitlink.
  const rows = await readGitmodulesRows(ctx, { workDir, entries: index.entries });
  const updateModes = validateRows(gitlinks.some(isStageZero) ? rows : []);
  const resolveUrl = createSubmoduleUrlResolver(ctx, workDir);
  if (opts.init === true) await initSubmodules(ctx, opts, resolveUrl);
  const run = { ctx, workDir, opts, rows, updateModes, resolveUrl };
  const prepared = await prepareUpdates(run, gitlinks);
  return { entries: await checkOutPrepared(ctx, prepared) };
};
