import { invalidOption } from '../../../domain/commands/error.js';
import { TsgitError } from '../../../domain/error.js';
import type { IndexEntry } from '../../../domain/git-index/index.js';
import { isStageZero } from '../../../domain/git-index/stage-zero-rewrite.js';
import type { FilePath, ObjectId } from '../../../domain/objects/index.js';
import {
  parseUpdateMode,
  type SubmoduleUpdateMode,
} from '../../../domain/submodule/update-mode.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { deriveSubmoduleCloneContext } from '../../primitives/internal/submodule-context.js';
import { createLeadingPathScanner } from '../../primitives/internal/symlinked-leading-path.js';
import type { GitmodulesRow } from '../../primitives/parse-gitmodules.js';
import { readIndex } from '../../primitives/read-index.js';
import { readObject } from '../../primitives/read-object.js';
import { resolveRef } from '../../primitives/resolve-ref.js';
import { checkout } from '../checkout.js';
import { mergeRun } from '../merge.js';
import { rebaseRun } from '../rebase.js';
import { HEAD } from './replay-sequence.js';
import { assertOperationalRepository, requireWorkTree } from './repo-state.js';
import {
  connectWorkTreeAndGitDir,
  realOrAsGiven,
  refuseNestedModuleDir,
  validateSubmodulePath,
} from './submodule-absorb.js';
import { isSubmoduleActive, lastSubmoduleValue } from './submodule-active.js';
import { recordWorkTree } from './submodule-checkout.js';
import {
  assertNoFileAbove,
  cloneSubmoduleInto,
  isModuleThere,
  reachedRepository,
} from './submodule-clone.js';
import { initSubmodules } from './submodule-init.js';
import { validateRows } from './submodule-rows.js';
import { type PathedRow, rowAt, selectGitlinks } from './submodule-selection.js';
import { readGitmodulesRows } from './submodule-state.js';
import {
  createSubmoduleUrlResolver,
  resolveRowUrl,
  type SubmoduleUrlResolver,
} from './submodule-url.js';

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
  const before = await resolveRef(child, HEAD);
  // git compares the commit `HEAD` resolves to: a branch already at the pin stays.
  if (before === pinned) return false;
  if (mode === 'checkout') {
    // Stryker disable next-line BooleanLiteral: equivalent — `pinned` is always a raw commit oid (never a branch name), and checking out a raw oid detaches HEAD unconditionally, so `detach: false` yields the identical detached-at-pin HEAD as `detach: true`.
    await checkout(child, { rev: pinned, detach: true });
    return true;
  }
  if (mode === 'rebase') await rebaseRun(child, { upstream: pinned });
  else await mergeRun(child, { rev: pinned });
  return (await resolveRef(child, HEAD)) !== before;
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
  await connectWorkTreeAndGitDir(ctx, path, moduleDir, { configFault: 'warn' });
};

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
  await cloneSubmoduleInto(run.ctx, run.workDir, child, { name, path, url });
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

// One is read through `.git`, links followed, the other is spelled from the superproject.
const realGitDirOf = (ctx: Context): Promise<string> => realOrAsGiven(ctx, ctx.layout.gitDir);

/**
 * git's `checkout -f` where `.git` was missing. A repository this call has just cloned is
 * checked out unforced: whatever stands at the path by then is not of its making.
 */
const checkOutConnected = async (
  ctx: Context,
  child: Context,
  { name, path, id, cloned }: Prepared,
): Promise<void> => {
  const own = deriveSubmoduleCloneContext(ctx, name, path);
  const force = !(cloned && (await realGitDirOf(child)) === (await realGitDirOf(own)));
  // Stryker disable next-line BooleanLiteral: equivalent — `id` is a raw commit oid, never a branch name, and checking one out detaches HEAD whatever `detach` says.
  await checkout(child, { rev: id, detach: true, force });
};

/** The second pass of one submodule, in the repository its `.git` leads to. */
const updateOne = async (ctx: Context, prepared: Prepared): Promise<SubmoduleUpdateEntry> => {
  const { connected, ...entry } = prepared;
  if (entry.mode === 'none') return { ...entry, changed: false };
  await validateSubmodulePath(ctx, createLeadingPathScanner(ctx), entry.path);
  const child = await reachedRepository(ctx, entry.path);
  await recordWorkTree(child, ctx);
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
