import { invalidOption } from '../../../domain/commands/error.js';
import {
  fileExists,
  fileNotFound,
  type TsgitError,
  unsupportedOperation,
} from '../../../domain/error.js';
import { entriesAtLeadingDirectories } from '../../../domain/git-index/directory-file-conflict.js';
import type { IndexEntry } from '../../../domain/git-index/index.js';
import { type IndexPathKey, indexPathKey } from '../../../domain/git-index/index-path-key.js';
import { NO_PARSER_OFFSET } from '../../../domain/git-index/path-validator.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../../domain/git-index/stage-zero-rewrite.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import {
  FILE_MODE,
  type FilePath,
  type ObjectId,
  type RefName,
  zeroOid,
} from '../../../domain/objects/index.js';
import { isDotGitWalkEntry } from '../../../domain/path/verify-path.js';
import { branchCreatedFrom } from '../../../domain/reflog/reflog-messages.js';
import { validateRefName } from '../../../domain/refs/index.js';
import { HEADS_PREFIX } from '../../../domain/refs/ref-prefixes.js';
import { submodulePathExists } from '../../../domain/submodule/error.js';
import { isUnsafeSubmoduleName } from '../../../domain/submodule/name.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { warnPastConfigFault } from '../../primitives/internal/config-fault.js';
import { editConfigFile } from '../../primitives/internal/config-lock.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { indexEntryFromStat } from '../../primitives/internal/index-entry-from-stat.js';
import { acquireIndexLock } from '../../primitives/internal/index-lock.js';
import { indexPathRulesOf } from '../../primitives/internal/index-path-rules.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import {
  deriveSubmoduleCloneContext,
  moduleGitDir,
} from '../../primitives/internal/submodule-context.js';
import { createLeadingPathScanner } from '../../primitives/internal/symlinked-leading-path.js';
import { readIndex } from '../../primitives/read-index.js';
import { loadSparseLookup } from '../../primitives/read-sparse-checkout.js';
import { getRefStore } from '../../primitives/ref-store.js';
import { resolveRef } from '../../primitives/resolve-ref.js';
import { applyConfigOpInText, updateConfigOperations } from '../../primitives/update-config.js';
import { add } from '../add.js';
import { checkout } from '../checkout.js';
import { HEAD } from './replay-sequence.js';
import { assertOperationalRepository, requireWorkTree } from './repo-state.js';
import { validateSubmodulePath } from './submodule-absorb.js';
import { isCoveredByActivePathspecs } from './submodule-active.js';
import { inRecordedWorkTree } from './submodule-checkout.js';
import { cloneSubmoduleInto, isModuleThere, reachedRepository } from './submodule-clone.js';
import { validateRows } from './submodule-rows.js';
import { setSubmoduleOp } from './submodule-setting.js';
import {
  type GitmodulesSource,
  headGitmodulesBlob,
  readGitmodulesRows,
} from './submodule-state.js';
import { createSubmoduleUrlResolver } from './submodule-url.js';

const GITMODULES_FILE = '.gitmodules';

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

/** What `add` checks out where, and under which name. */
interface AddTarget {
  readonly name: string;
  readonly path: FilePath;
}

/** The caller's strings, before any is checked. `rawUrl` is the url as given, not the resolved one. */
interface AddInputs {
  readonly name: string;
  readonly path: string;
  readonly rawUrl: string;
}

/** The `.gitmodules` block of an added submodule: it records the url as given, not the resolved one. */
interface GitmodulesEntry extends AddTarget {
  readonly rawUrl: string;
  readonly branch: string | undefined;
}

/** Reject empty/unsafe `name`/`path`/`url` before any filesystem mutation. */
const assertAddInputs = ({ name, path, rawUrl }: AddInputs): void => {
  if (rawUrl === '') throw invalidOption('submodule.add', 'url must not be empty');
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
  { name, path }: AddTarget,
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
  { name, path, rawUrl, branch }: GitmodulesEntry,
): Promise<void> => {
  const file = joinPath(workDir, GITMODULES_FILE);
  const ordered = [setSubmoduleOp(name, 'path', path), setSubmoduleOp(name, 'url', rawUrl)];
  if (branch !== undefined) ordered.push(setSubmoduleOp(name, 'branch', branch));
  await editConfigFile(ctx, file, (text) => ordered.reduce(applyConfigOpInText, text));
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

/** The short branch name HEAD points at, or `''` when detached. */
const headBranchName = (head: { kind: string; target?: string }): string =>
  head.target?.startsWith(HEADS_PREFIX) === true ? head.target.slice(HEADS_PREFIX.length) : '';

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
  const head = await getRefStore(reached).resolveDirect(HEAD);
  return { id: await resolveRef(reached, HEAD), branch: headBranchName(head) };
};

const LINE_FEED = '\n';

/** git goes on when it cannot write the url: a name no section header can hold is refused at `.gitmodules`. */
const registerUrl = async (ctx: Context, name: string, url: string): Promise<void> => {
  if (name.includes(LINE_FEED)) return;
  await warnPastConfigFault(ctx, 'submodule url left unregistered in the config', () =>
    updateConfigOperations(ctx, [setSubmoduleOp(name, 'url', url)]),
  );
};

/** `active`, unless `submodule.active` covers the path; git goes on without this write too. */
const registerActive = async (ctx: Context, name: string, path: FilePath): Promise<void> => {
  if (await isCoveredByActivePathspecs(ctx, path)) return;
  await warnPastConfigFault(ctx, 'submodule left not marked active in the config', () =>
    updateConfigOperations(ctx, [setSubmoduleOp(name, 'active', 'true')]),
  );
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
  await writeGitmodulesEntry(ctx, workDir, { name, path, rawUrl: opts.url, branch: opts.branch });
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
  assertAddInputs({ name, path: opts.path, rawUrl: opts.url });
  // Validate `branch` as a ref component — it is joined into `refs/heads/<branch>`
  // and written as a file, so an unchecked `../`-laden value could traverse out
  // of the module gitdir.
  if (opts.branch !== undefined) validateRefName(`${HEADS_PREFIX}${opts.branch}`);
  const path = opts.path as FilePath;
  await assertAddTarget(ctx, workDir, { name, path });
  const url = await createSubmoduleUrlResolver(ctx, workDir)(opts.url);
  const child = deriveSubmoduleCloneContext(ctx, name, path);
  await cloneSubmoduleInto(ctx, workDir, child, { name, path, url });
  const reached = await inRecordedWorkTree(await reachedRepository(ctx, path));
  const added = await checkOutAdded(reached, opts.branch);
  await recordAdded(ctx, workDir, opts, { name, id: added.id, url });
  return { name, path, url, ...added };
};
