import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { deriveGitlinkContext } from '../../../../src/application/primitives/internal/submodule-context.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../src/application/primitives/read-index.js';
import type {
  AuthorIdentity,
  FileMode,
  FilePath,
  ObjectId,
} from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import { seedIndex } from './add-index-fixtures.js';

export const SUBMODULE_AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

export const workPath = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;

export interface SubmoduleFixture {
  readonly ctx: Context;
  readonly child: Context;
}

const TRACKED_K = [{ path: 'k', text: 'k\n' }];

/** Record `id` as the gitlink at `path` in an index that also tracks `beside` (`k` by default), then commit it; the commit's id. */
export const recordGitlink = async (
  ctx: Context,
  path: string,
  id: ObjectId,
  beside: ReadonlyArray<{ readonly path: string; readonly text: string }> = TRACKED_K,
): Promise<ObjectId> => {
  await seedIndex(ctx, [...beside, { path, text: 'recorded\n', mode: FILE_MODE.GITLINK }]);
  const index = await readIndex(ctx);
  const entries = index.entries.map((e) => (e.path === path ? { ...e, id } : e));
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries, extensions: [] }, ctx),
  );
  invalidateIndexCache(ctx);
  return (await commit(ctx, { message: 'record', author: SUBMODULE_AUTHOR })).id;
};

/**
 * A real, clean submodule checked out at `path` holding `u`, its repository under
 * `<gitDir>/modules/<name>` behind a gitfile; the superproject index does not record it.
 */
export const populateSubmodule = async (
  ctx: Context,
  path: string,
  name: string,
): Promise<{ readonly child: Context; readonly id: ObjectId }> => {
  const child = deriveGitlinkContext(ctx, `${ctx.layout.gitDir}/modules/${name}`, path as FilePath);
  await init(child);
  const climb = '../'.repeat(path.split('/').length);
  await ctx.fs.writeUtf8(workPath(ctx, `${path}/.git`), `gitdir: ${climb}.git/modules/${name}\n`);
  await ctx.fs.writeUtf8(workPath(ctx, `${path}/u`), 'u\n');
  await seedIndex(child, [{ path: 'u', text: 'u\n' }]);
  const { id } = await commit(child, { message: 'child', author: SUBMODULE_AUTHOR });
  return { child, id };
};

/**
 * A committed superproject tracking `k` whose gitlink at `path` records the HEAD of the
 * submodule `populateSubmodule` checks out there.
 */
export const withSubmodule = async (
  path = 'sub',
  name = 'sub',
  ctx: Context = createMemoryContext(),
): Promise<SubmoduleFixture> => {
  await init(ctx);
  await ctx.fs.writeUtf8(workPath(ctx, 'k'), 'k\n');
  const { child, id } = await populateSubmodule(ctx, path, name);
  await recordGitlink(ctx, path, id);
  return { ctx, child };
};

/** Turn the gitfile submodule at `path` into one carrying its repository in `<path>/.git`. */
export const embedRepository = async (
  ctx: Context,
  path: string,
  moduleDir: string,
): Promise<void> => {
  await ctx.fs.rm(workPath(ctx, `${path}/.git`));
  await ctx.fs.rename(moduleDir, workPath(ctx, `${path}/.git`));
};

const gitmodulesRowFor = (path: string): string =>
  `[submodule "${path}"]\n\tpath = ${path}\n\turl = ../up\n`;

export const GITMODULES_IN = gitmodulesRowFor('in');

/**
 * A nested submodule at `path` (`in` by default) inside `sub`, its repository under `sub`'s own
 * `modules/<path>` behind a gitfile, recorded in `sub`'s index beside `u` and, unless told
 * otherwise, named in a tracked `sub/.gitmodules`; the checkout stays clean.
 */
export const withNestedSubmodule = async (
  { ctx, child }: SubmoduleFixture,
  {
    named = true,
    path = 'in',
    gitmodules = gitmodulesRowFor(path),
  }: { readonly named?: boolean; readonly path?: string; readonly gitmodules?: string } = {},
): Promise<Context> => {
  const nested = deriveGitlinkContext(
    child,
    `${child.layout.gitDir}/modules/${path}`,
    path as FilePath,
  );
  await init(nested);
  const climb = '../'.repeat(path.split('/').length + 1);
  await ctx.fs.writeUtf8(
    workPath(ctx, `sub/${path}/.git`),
    `gitdir: ${climb}.git/modules/sub/modules/${path}\n`,
  );
  await ctx.fs.writeUtf8(workPath(ctx, `sub/${path}/w`), 'w\n');
  await seedIndex(nested, [{ path: 'w', text: 'w\n' }]);
  const { id } = await commit(nested, { message: 'nested', author: SUBMODULE_AUTHOR });
  const tracked = [{ path: 'u', text: 'u\n' }];
  if (named) {
    await ctx.fs.writeUtf8(workPath(ctx, 'sub/.gitmodules'), gitmodules);
    tracked.push({ path: '.gitmodules', text: gitmodules });
  }
  const childHead = await recordGitlink(child, path, id, tracked);
  await recordGitlink(ctx, 'sub', childHead);
  return nested;
};

/** Turn the stage-0 entry at `path` into stages 1, 2 and 3 of the same blob, as a conflicted merge leaves it. */
export const unmergeEntry = async (
  ctx: Context,
  path: string,
  modeOfStage: Partial<Record<1 | 2 | 3, FileMode>> = {},
): Promise<void> => {
  const index = await readIndex(ctx);
  const staged = index.entries.find((entry) => entry.path === path);
  if (staged === undefined) throw new Error(`no stage-0 entry at ${path}`);
  const stages = ([1, 2, 3] as const).map((stage) => ({
    ...staged,
    mode: modeOfStage[stage] ?? staged.mode,
    flags: { ...staged.flags, stage },
  }));
  const entries = [...index.entries.filter((entry) => entry.path !== path), ...stages];
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries, extensions: [] }, ctx),
  );
  invalidateIndexCache(ctx);
};

/** Advance the submodule's HEAD by one commit adding `v`, leaving its index and files clean. */
export const advanceSubmodule = async (
  ctx: Context,
  child: Context,
  path = 'sub',
): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(workPath(ctx, `${path}/v`), 'v\n');
  await seedIndex(child, [
    { path: 'u', text: 'u\n' },
    { path: 'v', text: 'v\n' },
  ]);
  return (await commit(child, { message: 'advance', author: SUBMODULE_AUTHOR })).id;
};
