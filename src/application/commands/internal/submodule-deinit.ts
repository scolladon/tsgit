import { invalidOption } from '../../../domain/commands/error.js';
import { dirname } from '../../../domain/error.js';
import type { FilePath } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { warnPastConfigFault } from '../../primitives/internal/config-fault.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { statOrUnreachable } from '../../primitives/internal/gitlink-head.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import {
  deriveSubmoduleContext,
  reachesModule,
} from '../../primitives/internal/submodule-context.js';
import { createLeadingPathScanner } from '../../primitives/internal/symlinked-leading-path.js';
import type { GitmodulesRow } from '../../primitives/parse-gitmodules.js';
import { readIndex } from '../../primitives/read-index.js';
import { removeConfigValues, updateConfigOperations } from '../../primitives/update-config.js';
import { assertOperationalRepository, requireWorkTree } from './repo-state.js';
import { absorbGitDirs, validateSubmodulePath } from './submodule-absorb.js';
import { createRemovalCheck, type RemovalCheck } from './submodule-removal.js';
import { readSettledRows } from './submodule-rows.js';
import { type PathedRow, rowAt, selectGitlinks } from './submodule-selection.js';
import { SUBMODULE_SECTION } from './submodule-setting.js';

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
 * a git directory whose `core.worktree` is gone. A key held twice, or a config git cannot read or
 * lock, is a warning there and stays as it is, for the submodule is already cleared.
 */
const forgetWorkTree = async (ctx: Context, child: Context): Promise<void> => {
  await warnPastConfigFault(ctx, 'submodule config still names a working tree', () =>
    removeConfigValues({
      ctx: child,
      key: 'core.worktree',
      scope: 'local',
      several: 'refuse',
      settings: ctx,
    }),
  );
};

/** git's `rm -rf`, an empty directory too; true when something was checked out there. */
const removeDirectory = async (ctx: Context, dir: string): Promise<boolean> => {
  const populated = (await ctx.fs.readdir(dir)).length > 0;
  await ctx.fs.rmRecursive(dir);
  return populated;
};

/** Remove what is checked out in `dir`, which stands. The caller makes it again, so a refusal leaves none. */
const clearWorktree = async (
  ctx: Context,
  dir: string,
  child: Context | undefined,
): Promise<boolean> => {
  const cleared = await removeDirectory(ctx, dir);
  if (child !== undefined) await forgetWorkTree(ctx, child);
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
const keepRepository = async (
  { ctx, workDir }: DeinitRun,
  path: FilePath,
  row: PathedRow,
): Promise<void> => {
  const dotGit = `${joinPath(workDir, path)}/.git`;
  if ((await statOrUnreachable(ctx, dotGit))?.isDirectory !== true) return;
  await absorbGitDirs(ctx, createLeadingPathScanner(ctx), [path], [row], 'write-through');
};

/** Remove the directory at `path`, unless git's removal check refuses it. */
const clearCheckout = async (run: DeinitRun, path: FilePath, row: PathedRow): Promise<boolean> => {
  await keepRepository(run, path, row);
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
  await warnPastConfigFault(ctx, 'submodule left registered in the config', () =>
    updateConfigOperations(ctx, [
      { kind: 'removeSection', section: SUBMODULE_SECTION, subsection: name },
    ]),
  );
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
