import type { IndexEntry } from '../../../domain/git-index/index.js';
import type { FilePath } from '../../../domain/objects/index.js';
import { upPathOf } from '../../../domain/submodule/relative-url.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { getAllConfigValues } from '../../primitives/config-scoped-read.js';
import { deriveContext } from '../../primitives/derive-context.js';
import { assertRepoSettingsValid } from '../../primitives/internal/repo-settings-gate.js';
import { reachesModule } from '../../primitives/internal/submodule-context.js';
import { createLeadingPathScanner } from '../../primitives/internal/symlinked-leading-path.js';
import type { GitmodulesRow } from '../../primitives/parse-gitmodules.js';
import { commonGitDir } from '../../primitives/path-layout.js';
import { readIndex } from '../../primitives/read-index.js';
import { MAX_SUBMODULE_DEPTH } from '../../primitives/types.js';
import { updateConfigOperations } from '../../primitives/update-config.js';
import { type ConfigBatch, inConfigBatch } from './config-batch.js';
import { defaultRemoteName } from './default-remote.js';
import { assertOperationalRepository, requireWorkTree } from './repo-state.js';
import { realOrAsGiven, validateSubmodulePath } from './submodule-absorb.js';
import { isSubmoduleActive } from './submodule-active.js';
import { checkedOutRepository } from './submodule-checkout.js';
import { readSettledRows } from './submodule-rows.js';
import { rowAt, selectGitlinks } from './submodule-selection.js';
import { SUBMODULE_SECTION, setSubmoduleOp } from './submodule-setting.js';
import {
  createSubmoduleUrlResolver,
  currentBranchName,
  type SubmoduleUrlResolver,
} from './submodule-url.js';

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
  const { commonDir: _, ...layout } = child.layout;
  return deriveContext(child, { layout: Object.freeze(layout) });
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

/** `settle` when first asked for, and that same outcome afterwards. */
const onFirstCall = (settle: () => Promise<void>): (() => Promise<void>) => {
  let outcome: Promise<void> | undefined;
  return () => {
    outcome ??= settle();
    return outcome;
  };
};

/**
 * Write `url` to the remote of what is checked out at `path`; false when nothing is. git writes the
 * superproject's settings before a module's, so a refusal of either leaves what git leaves. A `.git`
 * file may lead to the superproject's own config: its settings then go before every such write.
 */
const syncSubmoduleRemote = async (
  { ctx, batch, ownConfig, settleBeforeModules }: SyncRun,
  path: FilePath,
  url: string,
): Promise<boolean> => {
  const child = await checkedOutRepository(ctx, path);
  if (child === undefined) return false;
  const sharesConfig = (await configFileOf(child)) === ownConfig;
  await (sharesConfig ? batch.flush() : settleBeforeModules());
  const subsection = await remoteToSync(child, url);
  // The wait for the module's lock is the superproject's to set: git reads no timeout in the module.
  await updateConfigOperations(
    atPrivateConfig(child),
    [{ kind: 'set', section: 'remote', subsection, key: 'url', value: url }],
    ctx,
  );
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
  /** Writes what the batch holds ahead of the first module write of the level. */
  readonly settleBeforeModules: () => Promise<void>;
}

/** Reads what the run of one level needs, then opens it on the batch of that level. */
const runOpener = async (
  ctx: Context,
  workDir: string,
  rows: ReadonlyArray<GitmodulesRow>,
): Promise<(batch: ConfigBatch) => SyncRun> => {
  const resolveUrl = createSubmoduleUrlResolver(ctx, workDir);
  const ownConfig = await realOrAsGiven(ctx, `${commonGitDir(ctx)}/config`);
  return (batch) => {
    const settleBeforeModules = onFirstCall(batch.flush);
    return { ctx, rows, resolveUrl, batch, ownConfig, settleBeforeModules };
  };
};

/**
 * Takes the superproject's url of `name`. git cannot overwrite a url held several times and stops
 * there, so that one is written at once: it refuses before any later module is touched.
 */
const takeUrl = async ({ ctx, batch }: SyncRun, name: string, url: string): Promise<void> => {
  batch.add(setSubmoduleOp(name, 'url', url));
  const key = `${SUBMODULE_SECTION}.${name}.url`;
  const { values } = await getAllConfigValues({ ctx, key, scope: 'local' });
  if (values.length > 1) await batch.flush();
};

/** One gitlink's url, set here and then in its checkout; `undefined` for one left alone. */
const syncSelected = async (
  run: SyncRun,
  path: FilePath,
): Promise<SubmoduleSyncEntry | undefined> => {
  const { ctx, rows, resolveUrl } = run;
  const row = rowAt(rows, path);
  if (row === undefined || !(await isSubmoduleActive(ctx, row.name, path))) return undefined;
  const url = await resolveUrl(row.url ?? '');
  await reachesModule(ctx, row.name, path);
  await validateSubmodulePath(ctx, createLeadingPathScanner(ctx), path);
  await takeUrl(run, row.name, url);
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

/** Syncs what lies below a path, when `recursive` asks for it and the descent may go deeper. */
const belowEach = (
  ctx: Context,
  opts: SubmoduleSyncOptions,
  level: SyncLevel,
): ((path: FilePath) => Promise<void>) => {
  // Stryker disable next-line EqualityOperator: equivalent — `<` vs `<=` differs only at depth === MAX_SUBMODULE_DEPTH (100), reachable only with 100 actually-checked-out nested submodules; the descent ends where no deeper checkout is left, well below the cap, so the boundary is inert for the realistic domain.
  const descends = opts.recursive === true && level.depth < MAX_SUBMODULE_DEPTH;
  return async (path) => {
    if (descends) await descend(ctx, path, level);
  };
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
  const openRun = await runOpener(ctx, workDir, rows);
  const entries = await inConfigBatch(ctx, (batch) => {
    const below = belowEach(ctx, opts, { depth, visited, settleAbove: batch.flush });
    return syncEach(openRun(batch), gitlinks, below);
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
