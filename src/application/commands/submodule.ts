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
  configMissingValue,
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
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import { type IndexPathKey, indexPathKey } from '../../domain/git-index/index-path-key.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../domain/git-index/stage-zero-rewrite.js';
import { encodeEscaped, hasEscapedBytes } from '../../domain/objects/encoding.js';
import {
  FILE_MODE,
  type FileMode,
  type FilePath,
  type HashConfig,
  isOid,
  ObjectId,
  type RefName,
  zeroOid,
} from '../../domain/objects/index.js';
import { branchCreatedFrom } from '../../domain/reflog/reflog-messages.js';
import { validateRefName } from '../../domain/refs/index.js';
import { HEADS_PREFIX } from '../../domain/refs/ref-prefixes.js';
import { shortBranchName } from '../../domain/refs/short-branch-name.js';
import { DEFAULT_REMOTE } from '../../domain/remote.js';
import { notARepository } from '../../domain/repository/error.js';
import {
  submoduleHasModifications,
  submoduleNameNotFound,
  submoduleObjectFormatMismatch,
  submodulePathExists,
} from '../../domain/submodule/error.js';
import { isUnsafeSubmoduleName } from '../../domain/submodule/name.js';
import {
  isRelativeSubmoduleUrl,
  resolveSubmoduleUrl,
} from '../../domain/submodule/relative-url.js';
import { parseUpdateMode, type SubmoduleUpdateMode } from '../../domain/submodule/update-mode.js';
import type { Context } from '../../ports/context.js';
import {
  findLastSubsectionEntry,
  type ParsedConfig,
  readConfig,
} from '../primitives/config-read.js';
import { deriveContext } from '../primitives/derive-context.js';
import { assertValidBooleanConfigInSection } from '../primitives/internal/boolean-config-guard.js';
import { assertDiffConfigValid } from '../primitives/internal/diff-config-gate.js';
import { readEscapedText, writeEscapedText } from '../primitives/internal/escaped-text-file.js';
import { lstatIfReachable } from '../primitives/internal/fs-probes.js';
import { probeGitlinkCheckout, statOrUnreachable } from '../primitives/internal/gitlink-head.js';
import { indexEntryFromStat } from '../primitives/internal/index-entry-from-stat.js';
import { acquireIndexLock } from '../primitives/internal/index-lock.js';
import { joinPath } from '../primitives/internal/join-working-tree-path.js';
import { assertRepoSettingsValid } from '../primitives/internal/repo-settings-gate.js';
import {
  deriveSubmoduleCloneContext,
  deriveSubmoduleContext,
  reachesModule,
} from '../primitives/internal/submodule-context.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../primitives/internal/symlinked-leading-path.js';
import { leadingDirectoriesOf } from '../primitives/materialize-tree.js';
import type { GitmodulesRow } from '../primitives/parse-gitmodules.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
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
import { writeObject } from '../primitives/write-object.js';
import { checkout } from './checkout.js';
import { type CloneResult, clone } from './clone.js';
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
  refuseNestedModuleDir,
  validateSubmodulePath,
} from './internal/submodule-absorb.js';
import { hasActivePathspecs, isSubmoduleActive } from './internal/submodule-active.js';
import {
  checkedOutRepository,
  inRecordedWorkTree,
  recordWorkTree,
} from './internal/submodule-checkout.js';
import {
  type GitmodulesSource,
  headGitmodulesBlob,
  readGitmodulesRows,
} from './internal/submodule-state.js';
import { mergeRun } from './merge.js';
import { rebaseRun } from './rebase.js';
import { guardRemoval } from './rm.js';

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

/**
 * Validate every declared `submodule.<name>.update` up front — git parses the
 * whole `.gitmodules` before acting, so a single invalid (`!command` / unknown)
 * value refuses the command before any write. Returns the validated mode per
 * row name.
 */
const validateUpdateModes = (
  rows: ReadonlyArray<GitmodulesRow>,
): ReadonlyMap<string, SubmoduleUpdateMode> => {
  const modes = new Map<string, SubmoduleUpdateMode>();
  for (const row of rows) {
    if (row.update === undefined) continue;
    const mode = parseUpdateMode(row.update);
    if (mode === undefined) {
      throw invalidOption(`submodule.${row.name}.update`, `invalid value '${row.update}'`);
    }
    modes.set(row.name, mode);
  }
  return modes;
};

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

/** The last actionable `.gitmodules` row with that path. */
const rowAt = (rows: ReadonlyArray<GitmodulesRow>, path: FilePath): PathedRow | undefined =>
  rows
    .filter(isActionableRow)
    .filter((row) => row.path === path)
    .at(-1);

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

/** Resolves a `.gitmodules` url to the url a submodule is registered under. */
type SubmoduleUrlResolver = (url: string) => Promise<string>;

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
  return async (url) => {
    if (!isRelativeSubmoduleUrl(url)) return url;
    base ??= readBase();
    return resolveSubmoduleUrl(await base, url);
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

/** Which of the selected gitlinks `init` registers. */
type InitScope = 'every-selected' | 'active-only';

const initScope = async (
  ctx: Context,
  paths: ReadonlyArray<string> | undefined,
): Promise<InitScope> =>
  paths === undefined && (await hasActivePathspecs(ctx)) ? 'active-only' : 'every-selected';

/** What every path of one `init` run reads. */
interface InitRun {
  readonly ctx: Context;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly updateModes: ReadonlyMap<string, SubmoduleUpdateMode>;
  readonly resolveUrl: SubmoduleUrlResolver;
  readonly scope: InitScope;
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

/** git reads a key by its last line, and dies when that line gives it no value. */
const assertLastLineHasValue = async (
  ctx: Context,
  name: string,
  key: 'url' | 'update',
): Promise<void> => {
  const last = await findLastSubsectionEntry(ctx, SUBMODULE_SECTION, name, key);
  if (last?.value === null) throw configMissingValue(last.key, last.source, last.line);
};

/** The url, then the update mode, each written only where the config has none. */
const writeRegistration = async (
  { ctx, updateModes, ...run }: InitRun,
  row: PathedRow,
  path: FilePath,
): Promise<SubmoduleInitEntry> => {
  const { name } = row;
  const known = (await readConfig(ctx)).submodule?.get(name);
  const url = known?.url ?? (await resolveRowUrl(run, row));
  const registered = known?.url === undefined;
  if (registered) await updateConfigOperations(ctx, [setSubmoduleOp(name, 'url', url)]);
  await assertLastLineHasValue(ctx, name, 'update');
  const update = updateModes.get(name);
  if (update === undefined) return { name, path, url, registered };
  if (known?.update === undefined) {
    await updateConfigOperations(ctx, [setSubmoduleOp(name, 'update', update)]);
  }
  return { name, path, url, registered, update };
};

/** One gitlink's registration; `undefined` for one the scope leaves out. */
const registerSubmodule = async (
  run: InitRun,
  path: FilePath,
): Promise<SubmoduleInitEntry | undefined> => {
  const row = rowAt(run.rows, path);
  const active = row !== undefined && (await isSubmoduleActive(run.ctx, row.name, path));
  if (run.scope === 'active-only' && !active) return undefined;
  if (row === undefined) throw submoduleNameNotFound(path);
  await assertLastLineHasValue(run.ctx, row.name, 'url');
  if (!active) {
    await updateConfigOperations(run.ctx, [setSubmoduleOp(row.name, 'active', 'true')]);
  }
  return writeRegistration(run, row, path);
};

const createInitRun = async (
  ctx: Context,
  workDir: string,
  { entries }: GitIndex,
  { paths }: SubmoduleInitOptions,
  shared: SubmoduleUrlResolver | undefined,
): Promise<InitRun> => {
  const rows = await readGitmodulesRows(ctx, { workDir, entries });
  const updateModes = validateUpdateModes(rows);
  const resolveUrl = shared ?? createSubmoduleUrlResolver(ctx, workDir);
  return { ctx, rows, updateModes, resolveUrl, scope: await initScope(ctx, paths) };
};

/** Each gitlink's registration in turn: the writes of one precede the refusal of the next. */
const registerEach = async (
  run: InitRun,
  gitlinks: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<SubmoduleInitEntry>> => {
  const entries: SubmoduleInitEntry[] = [];
  for (const { path } of gitlinks) {
    const entry = await registerSubmodule(run, path);
    if (entry !== undefined) entries.push(entry);
  }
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
  const run = await createInitRun(ctx, workDir, index, opts, shared);
  return { entries: await registerEach(run, selectGitlinks(index, opts.paths)) };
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

/** Write `url` to the remote of what is checked out at `path`; false when nothing is. */
const syncSubmoduleRemote = async (ctx: Context, path: FilePath, url: string): Promise<boolean> => {
  const child = await checkedOutRepository(ctx, path);
  if (child === undefined) return false;
  const subsection = await remoteToSync(child, url);
  await updateConfigOperations(atPrivateConfig(child), [
    { kind: 'set', section: 'remote', subsection, key: 'url', value: url },
  ]);
  return true;
};

/**
 * git's `is_submodule_active` for `sync`: when neither `submodule.<name>.active` nor
 * `submodule.active` answers, it reads the url and dies on a last line without a value.
 */
const isActiveForSync = async (ctx: Context, name: string, path: FilePath): Promise<boolean> => {
  const own = (await readConfig(ctx)).submodule?.get(name);
  if (own?.active === undefined && !(await hasActivePathspecs(ctx))) {
    await assertLastLineHasValue(ctx, name, 'url');
  }
  return isSubmoduleActive(ctx, name, path);
};

/** What every path of one `sync` level reads. */
interface SyncRun {
  readonly ctx: Context;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly resolveUrl: SubmoduleUrlResolver;
}

/** One gitlink's url, written here and then in its checkout; `undefined` for one left alone. */
const syncSelected = async (
  { ctx, rows, resolveUrl }: SyncRun,
  path: FilePath,
): Promise<SubmoduleSyncEntry | undefined> => {
  const row = rowAt(rows, path);
  if (row === undefined || !(await isActiveForSync(ctx, row.name, path))) return undefined;
  const url = await resolveUrl(row.url ?? '');
  await reachesModule(ctx, row.name, path);
  await validateSubmodulePath(ctx, createLeadingPathScanner(ctx), path);
  await updateConfigOperations(ctx, [setSubmoduleOp(row.name, 'url', url)]);
  const syncedRemote = await syncSubmoduleRemote(ctx, path, url);
  return { name: row.name, path, url, syncedRemote };
};

/** Sync every submodule of the repository checked out at `path`, unless it was already entered. */
const descend = async (
  ctx: Context,
  path: FilePath,
  depth: number,
  visited: ReadonlySet<string>,
): Promise<void> => {
  const child = await checkedOutRepository(ctx, path);
  if (child === undefined || visited.has(child.layout.gitDir)) return;
  const entered = new Set([...visited, child.layout.gitDir]);
  // Stryker disable next-line ArithmeticOperator: equivalent — `depth` is consumed only by the `depth < MAX_SUBMODULE_DEPTH` cap, never the terminating condition below a 100-deep tree (the descent ends where no deeper checkout is left), so +1 vs -1 is inert for the realistic domain.
  await syncLevel(child, { recursive: true }, depth + 1, entered);
};

/**
 * Re-point this level's submodule URLs from `.gitmodules`, path by path in index order and,
 * when `recursive`, down each checked-out submodule before the next one. `depth`/`visited`
 * bound the descent. Returns this level's entries; nested syncs are on-disk side effects.
 */
const syncLevel = async (
  ctx: Context,
  opts: SubmoduleSyncOptions,
  depth: number,
  visited: ReadonlySet<string>,
): Promise<SubmoduleSyncResult> => {
  await assertOperationalRepository(ctx);
  await assertRepoSettingsValid(ctx);
  const workDir = requireWorkTree(ctx, 'submodule sync');
  const index = await readIndex(ctx);
  const rows = await readGitmodulesRows(ctx, { workDir, entries: index.entries });
  const run = { ctx, rows, resolveUrl: createSubmoduleUrlResolver(ctx, workDir) };
  // Stryker disable next-line EqualityOperator: equivalent — `<` vs `<=` differs only at depth === MAX_SUBMODULE_DEPTH (100), reachable only with 100 actually-checked-out nested submodules; the descent ends where no deeper checkout is left, well below the cap, so the boundary is inert for the realistic domain.
  const descends = opts.recursive === true && depth < MAX_SUBMODULE_DEPTH;
  const entries: SubmoduleSyncEntry[] = [];
  for (const { path } of selectGitlinks(index, opts.paths)) {
    const entry = await syncSelected(run, path);
    if (entry === undefined) continue;
    entries.push(entry);
    if (descends) await descend(ctx, path, depth, visited);
  }
  return { entries };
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
): Promise<SubmoduleSyncResult> => syncLevel(ctx, opts, 0, new Set());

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

/** Clear what is checked out in `dir`; git leaves the config alone when the directory is gone. */
const clearWorktree = async (
  ctx: Context,
  dir: string,
  child: Context | undefined,
): Promise<boolean> => {
  if (!(await ctx.fs.exists(dir))) return false;
  const cleared = await clearDirectory(ctx, dir);
  if (child !== undefined) await forgetWorkTree(child);
  return cleared;
};

/** The refusals of `git rm -n` that `deinit` reports as local modifications. */
const REMOVAL_REFUSALS: ReadonlySet<string> = new Set([
  'RM_STAGED_AND_LOCAL_CHANGES',
  'RM_STAGED_CHANGES',
  'RM_LOCAL_MODIFICATIONS',
  'GITMODULES_NOT_STAGED',
]);

/** What every path of one `deinit` run reads. */
interface DeinitRun {
  readonly ctx: Context;
  readonly workDir: string;
  readonly index: GitIndex;
  readonly rows: ReadonlyArray<GitmodulesRow>;
  readonly force: boolean;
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

/** The gitlink `git rm` judges: the merged entry, else our side of a conflict. */
const judgedEntries = ({ entries }: GitIndex, path: FilePath): ReadonlyArray<IndexEntry> =>
  entries.filter(
    (entry) =>
      entry.path === path &&
      entry.mode === FILE_MODE.GITLINK &&
      (isStageZero(entry) || entry.flags.stage === 2),
  );

const wouldRefuseRemoval = (error: unknown): boolean =>
  error instanceof TsgitError && REMOVAL_REFUSALS.has(error.data.code);

/** git runs `rm -n` on the path and keeps the work tree when that refuses. */
const assertRemovable = async (
  { ctx, workDir, index }: DeinitRun,
  path: FilePath,
): Promise<void> => {
  try {
    await guardRemoval(ctx, workDir, index, judgedEntries(index, path), {});
  } catch (error) {
    if (!wouldRefuseRemoval(error)) throw error;
    throw submoduleHasModifications(path);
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
  if (!run.force) await assertRemovable(run, path);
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
  const rows = await readGitmodulesRows(ctx, { workDir, entries: index.entries });
  const run = { ctx, workDir, index, rows, force: opts.force === true };
  const entries: SubmoduleDeinitEntry[] = [];
  for (const { path } of selectGitlinks(index, opts.all === true ? undefined : opts.paths)) {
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

/** git reads the diff config at a submodule only once it is active and its `.git` leads to a repository. */
const readsDiffConfig = async (
  ctx: Context,
  { entry, owner }: OwnedSubmoduleEntry,
): Promise<boolean> =>
  (await isSubmoduleActive(owner, entry.name, ownerRelativePath(entry))) &&
  (await probeGitlinkCheckout(ctx, entry.path)).kind === 'repository';

/** git refuses a link along a submodule's path, and a `.git` file it cannot follow. */
const assertListable = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  path: FilePath,
): Promise<void> => {
  await validateSubmodulePath(ctx, scanner, path);
  await readableCheckout(ctx, path);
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
  const entries: SubmoduleEntry[] = [];
  for await (const owned of walk) {
    await assertListable(ctx, scanner, owned.entry.path);
    if (await readsDiffConfig(ctx, owned)) await assertDiffConfigValid(owned.owner, 'basic');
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
  // A subsectionless `[submodule] active` is inert in git — only the
  // per-instance `submodule.<name>.active` form can refuse.
  await assertValidBooleanConfigInSection(ctx, 'submodule', ['active'], {
    requireSubsection: true,
  });
  const ref = coerceRef(opts.ref ?? 'HEAD', ctx.hashConfig);
  const recursive = opts.recursive === true;
  // git's status recurses only into a submodule it judges active and checked out.
  const walk = walkOwnedSubmodules(
    ctx,
    {
      ref,
      recursive,
      // Stryker disable next-line ConditionalExpression,ObjectLiteral: equivalent — `walkOwnedSubmodules` reads `options?.maxDepth ?? MAX_SUBMODULE_DEPTH`, so spreading `{ maxDepth: undefined }` is identical to spreading `{}`; the conditional only exists to keep the spread well-typed under `exactOptionalPropertyTypes`.
      ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    },
    (owned) => readsDiffConfig(ctx, owned),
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

/** git keeps the first `path` a name is given; a name it holds for another path is taken. */
const assertNameFree = async (
  ctx: Context,
  source: GitmodulesSource,
  name: string,
  path: string,
): Promise<void> => {
  const rows = await readGitmodulesRows(ctx, source);
  const used = rows.find((row) => row.name === name && row.path !== undefined)?.path;
  if (used !== undefined && used !== path) {
    throw invalidOption('submodule.add.name', `'${name}' already used for path '${used}'`);
  }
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
  await assertNoDirectory(ctx, workDir, path);
  await assertNameFree(ctx, source, name, path);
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
): Promise<Uint8Array> => {
  const file = joinPath(workDir, GITMODULES_FILE);
  const existing = (await ctx.fs.exists(file)) ? await readEscapedText(ctx, file) : '';
  const ordered = [setSubmoduleOp(name, 'path', path), setSubmoduleOp(name, 'url', rawUrl)];
  if (branch !== undefined) ordered.push(setSubmoduleOp(name, 'branch', branch));
  let text = existing;
  for (const op of ordered) text = applyConfigOpInText(text, op);
  await writeEscapedText(ctx, file, text);
  return encodeEscaped(text);
};

/** One `git add` of an entry: the index locked, read, rewritten and replaced. */
const stageEntry = async (ctx: Context, entry: StageZeroEntry): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const index = await readIndex(ctx);
    const entries = new Map<IndexPathKey, StageZeroEntry>(
      index.entries.filter(isStageZero).map((e) => [indexPathKey(e), e]),
    );
    entries.set(indexPathKey(entry), entry);
    await lock.commit(
      rewriteStageZero(index.entries, () => [...entries.values()]),
      'update',
    );
  } finally {
    await lock.release();
  }
};

/** The stage-0 entry of what stands in the work tree at `path`, naming the object `id`. */
const worktreeEntry = async (
  ctx: Context,
  workDir: string,
  { path, mode, id }: { readonly path: FilePath; readonly mode: FileMode; readonly id: ObjectId },
): Promise<StageZeroEntry> =>
  indexEntryFromStat(await ctx.fs.lstat(joinPath(workDir, path)), mode, id, path);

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

/** The gitlink staged, `.gitmodules` written and staged, then the registration: git's order. */
const recordAdded = async (
  ctx: Context,
  workDir: string,
  opts: SubmoduleAddOptions,
  { name, id, url }: { readonly name: string; readonly id: ObjectId; readonly url: string },
): Promise<void> => {
  const path = opts.path as FilePath;
  const gitlink = { path, mode: FILE_MODE.GITLINK, id };
  await stageEntry(ctx, await worktreeEntry(ctx, workDir, gitlink));
  const content = await writeGitmodulesEntry(ctx, workDir, name, path, opts.url, opts.branch);
  const blob = await writeObject(ctx, { type: 'blob', id: '' as ObjectId, content });
  const gitmodules = { path: GITMODULES_FILE as FilePath, mode: FILE_MODE.REGULAR, id: blob };
  await stageEntry(ctx, await worktreeEntry(ctx, workDir, gitmodules));
  await updateConfigOperations(ctx, [
    setSubmoduleOp(name, 'url', url),
    setSubmoduleOp(name, 'active', 'true'),
  ]);
};

/**
 * Clone a new submodule into the worktree + `.git/modules/<name>` and register
 * it (`git submodule add`). Clones the remote into the absorbed gitdir, connects
 * the worktree to it, checks out in the repository the `.git` file leads to and
 * in the work tree that repository records, stages the gitlink, writes and stages
 * `.gitmodules`, and records `submodule.<name>.{url,active}` in `.git/config`.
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
 * The update mode git applies, by precedence: `opts.mode` (CLI) over config
 * `submodule.<n>.update` over the `.gitmodules` mode over the `checkout` default.
 * The config mode overrides `.gitmodules` in both directions. An unrecognised
 * config value refuses with the same `invalidOption` shape as the `.gitmodules`
 * path (`validateUpdateModes`) — but only when no CLI mode shadows it: git
 * validates the config value at the point it would be consumed, so a CLI mode
 * overrides an invalid config value without reading it.
 */
const resolveUpdateMode = (
  opts: SubmoduleUpdateOptions,
  config: ParsedConfig,
  gitmodulesMode: SubmoduleUpdateMode | undefined,
  name: string,
): SubmoduleUpdateMode => {
  // A CLI mode wins without consuming the config value, so it is never validated.
  if (opts.mode !== undefined) return opts.mode;
  const configRaw = config.submodule?.get(name)?.update;
  const configMode = configRaw === undefined ? undefined : parseUpdateMode(configRaw);
  if (configRaw !== undefined && configMode === undefined) {
    throw invalidOption(`submodule.${name}.update`, `invalid value '${configRaw}'`);
  }
  return configMode ?? gitmodulesMode ?? 'checkout';
};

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
  readonly config: ParsedConfig;
  readonly resolveUrl: SubmoduleUrlResolver;
}

type SelectedSubmodule = Omit<SubmoduleUpdateEntry, 'cloned' | 'changed'>;

/** The url the config records, else the one of `.gitmodules`, resolved. */
const updateUrl = async (run: UpdateRun, row: PathedRow): Promise<string> =>
  run.config.submodule?.get(row.name)?.url ?? resolveRowUrl(run, row);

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

/** Write `.git` over the module, cloned first when it is not there; true when it was cloned. */
const layDown = async (
  run: UpdateRun,
  selected: SelectedSubmodule,
  child: Context,
  url: string,
): Promise<boolean> => {
  const { name, path } = selected;
  // Verdict: discovery-tier — a presence probe, not a content read.
  if (await run.ctx.fs.exists(`${child.layout.gitDir}/HEAD`)) {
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
  // git reads `submodule.<n>.update` before `url` and refuses a valueless one
  // with strict priority, regardless of file-line order.
  await assertLastLineHasValue(run.ctx, row.name, 'update');
  await assertLastLineHasValue(run.ctx, row.name, 'url');
  if (!(await isSubmoduleActive(run.ctx, row.name, entry.path))) return undefined;
  const mode = resolveUpdateMode(run.opts, run.config, run.updateModes.get(row.name), row.name);
  const selected = { name: row.name, path: entry.path, id: entry.id, mode };
  if (mode === 'none') {
    return () => Promise.resolve({ ...selected, connected: false, cloned: false });
  }
  const url = await updateUrl(run, row);
  return () => prepareOne(run, selected, url);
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
  const rows = await readGitmodulesRows(ctx, { workDir, entries: index.entries });
  const updateModes = validateUpdateModes(rows);
  const resolveUrl = createSubmoduleUrlResolver(ctx, workDir);
  // A subsectionless `[submodule] active` is a pathspec, not a boolean — only
  // the per-instance `submodule.<name>.active` form can refuse.
  await assertValidBooleanConfigInSection(ctx, 'submodule', ['active'], {
    requireSubsection: true,
  });
  if (opts.init === true) await initSubmodules(ctx, opts, resolveUrl);
  const config = await readConfig(ctx);
  const run = { ctx, workDir, opts, rows, updateModes, config, resolveUrl };
  const prepared = await prepareUpdates(run, gitlinks);
  return { entries: await checkOutPrepared(ctx, prepared) };
};
