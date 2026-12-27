/** Repositories where a command is about to remove a directory, unforced, that holds names which are not UTF-8. */
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import { submoduleDeinit } from '../../../../src/application/commands/submodule.js';
import { worktreeAdd, worktreeRemove } from '../../../../src/application/commands/worktree.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  SUBMODULE_AUTHOR as AUTHOR,
  recordGitlink,
  withSubmodule,
  workPath,
} from './submodule-fixtures.js';

export interface Site {
  readonly ctx: Context;
  /** The directory the command is about to remove. */
  readonly directory: string;
}

export interface Removal {
  readonly command: string;
  /** Tracks `files` and `.gitignore`, clean, in the directory. */
  readonly seed: (files: ReadonlyArray<string>, ignore: string) => Promise<Site>;
  readonly run: (ctx: Context) => Promise<unknown>;
  /** The code it refuses untracked content with; one that keeps the directory refuses nothing. */
  readonly refusal: string | undefined;
}

const writeAll = async (
  ctx: Context,
  directory: string,
  files: ReadonlyArray<string>,
): Promise<void> => {
  for (const file of files) await ctx.fs.writeUtf8(`${directory}/${file}`, 'tracked');
};

const commitTracked = async (files: ReadonlyArray<string>, ignore: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, ignore);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/keep/a`, 'a');
  await writeAll(ctx, `${ctx.layout.workDir}/d`, files);
  await add(ctx, ['.'], { force: true });
  await commit(ctx, { message: 'base', author: AUTHOR });
  return ctx;
};

const withTrackingSubmodule = async (
  files: ReadonlyArray<string>,
  ignore: string,
): Promise<Site> => {
  const { ctx, child } = await withSubmodule();
  await ctx.fs.writeUtf8(workPath(ctx, 'sub/.gitignore'), ignore);
  await writeAll(ctx, workPath(ctx, 'sub/d'), files);
  await add(child, ['.'], { force: true });
  const { id } = await commit(child, { message: 'more', author: AUTHOR });
  await recordGitlink(ctx, 'sub', id);
  await ctx.fs.writeUtf8(
    workPath(ctx, '.gitmodules'),
    '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n',
  );
  return { ctx, directory: workPath(ctx, 'sub/d') };
};

/** Tracks `files` in `d` on `main`, and a file at `d` on `other`. */
const withDirectoryAsFileOnOther = async (
  files: ReadonlyArray<string>,
  ignore: string,
): Promise<Site> => {
  const ctx = await commitTracked(files, ignore);
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  await rm(ctx, ['d'], { recursive: true });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, 'file');
  await add(ctx, ['d'], { force: true });
  await commit(ctx, { message: 'd is a file', author: AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return { ctx, directory: `${ctx.layout.workDir}/d` };
};

/** Merges `other` with a commit of `main` it does not hold. */
export const MERGE: Removal = {
  command: 'merge',
  seed: async (files, ignore) => {
    const site = await withDirectoryAsFileOnOther(files, ignore);
    await site.ctx.fs.writeUtf8(`${site.ctx.layout.workDir}/z`, 'z');
    await add(site.ctx, ['z']);
    await commit(site.ctx, { message: 'ahead', author: AUTHOR });
    return site;
  },
  run: (ctx) => mergeRun(ctx, { rev: 'other', message: 'm', author: AUTHOR }),
  refusal: 'WORKING_TREE_DIRTY',
};

export const REMOVALS: ReadonlyArray<Removal> = [
  {
    command: 'sparseCheckout.set',
    seed: async (files, ignore) => {
      const ctx = await commitTracked(files, ignore);
      return { ctx, directory: `${ctx.layout.workDir}/d` };
    },
    run: (ctx) => sparseCheckoutSet(ctx, { patterns: ['keep'], cone: true }),
    refusal: undefined,
  },
  {
    command: 'checkout',
    seed: withDirectoryAsFileOnOther,
    run: (ctx) => checkout(ctx, { rev: 'other' }),
    refusal: 'CHECKOUT_OVERWRITE_DIRTY',
  },
  {
    command: 'worktree.remove',
    seed: async (files, ignore) => {
      const ctx = await commitTracked(files, ignore);
      const { path } = await worktreeAdd(ctx, { path: 'w', detach: true });
      return { ctx, directory: `${path}/d` };
    },
    run: (ctx) => worktreeRemove(ctx, 'w'),
    refusal: 'WORKTREE_DIRTY',
  },
  {
    command: 'submodule.deinit',
    seed: withTrackingSubmodule,
    run: (ctx) => submoduleDeinit(ctx, { paths: ['sub'] }),
    refusal: 'SUBMODULE_HAS_MODIFICATIONS',
  },
  {
    command: 'rm of a submodule',
    seed: withTrackingSubmodule,
    run: (ctx) => rm(ctx, ['sub']),
    refusal: 'RM_LOCAL_MODIFICATIONS',
  },
];
