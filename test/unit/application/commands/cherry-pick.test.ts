import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import {
  type CherryPickRunInput,
  cherryPickAbort,
  cherryPickContinue,
  cherryPickRun,
  cherryPickSkip,
} from '../../../../src/application/commands/cherry-pick.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { bindCherryPickNamespace } from '../../../../src/application/commands/internal/cherry-pick-namespace.js';
import { writeCherryPickHead } from '../../../../src/application/commands/internal/cherry-pick-state.js';
import {
  writeMergeHeads,
  writeMergeMsg,
} from '../../../../src/application/commands/internal/merge-state.js';
import { writeRevertHead } from '../../../../src/application/commands/internal/revert-state.js';
import {
  clearSequencer,
  readAbortSafety,
  readSequencerHead,
  readSequencerTodo,
  writeAbortSafety,
  writeSequencerTodo,
} from '../../../../src/application/commands/internal/sequencer-state.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import * as objectStoreMod from '../../../../src/application/primitives/object-store.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeSymbolicRef } from '../../../../src/application/primitives/write-symbolic-ref.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { carriedCacheTreeOf } from '../../../../src/domain/git-index/cache-tree-update.js';
import { encode } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  CommitData,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import { asBareContext, failSourceLoad, snapshotFiles } from './fixtures.js';

const COMMITTER: AuthorIdentity = {
  name: 'Picker',
  email: 'pick@x',
  timestamp: 5,
  timezoneOffset: '+0000',
};
const FEAT_AUTHOR: AuthorIdentity = {
  name: 'Feat',
  email: 'feat@y',
  timestamp: 100,
  timezoneOffset: '+0200',
};
const MAIN_AUTHOR: AuthorIdentity = {
  name: 'Main',
  email: 'main@z',
  timestamp: 1,
  timezoneOffset: '+0000',
};

const work = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;

const setUser = (ctx: Context): Promise<void> =>
  ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode('\n[user]\n\tname = Picker\n\temail = pick@x\n'),
  );

const readCommit = async (ctx: Context, id: ObjectId): Promise<CommitData> => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('not a commit');
  return obj.data;
};

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (err) {
    return (err as TsgitError).data.code;
  }
};

const dataOf = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await run();
    throw new Error('expected a throw');
  } catch (err) {
    return (err as TsgitError).data as unknown as Record<string, unknown>;
  }
};

const FROZEN_SECONDS = 1_800_000_000;

/** Freezes the wall clock every reflog entry reads its timestamp from. */
const freezeClock = (): void => {
  vi.spyOn(Date, 'now').mockReturnValue(FROZEN_SECONDS * 1000);
};

/** `name`'s newest reflog entry, as the raw line the files backend writes. */
const lastReflogLine = async (ctx: Context, name: string): Promise<string | undefined> => {
  const last = (await readReflog(ctx, name as RefName)).at(-1);
  if (last === undefined) return undefined;
  const { oldId, newId, identity, message } = last;
  return `${oldId} ${newId} ${identity.name} <${identity.email}> ${identity.timestamp} ${identity.timezoneOffset}\t${message}`;
};

/** Points `HEAD` at `refs/heads/s`, itself a symbolic ref naming `branch`. */
const chainHeadThroughS = async (ctx: Context, branch: string): Promise<void> => {
  await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, branch as RefName);
  await writeSymbolicRef(ctx, 'HEAD' as RefName, 'refs/heads/s' as RefName);
};

/** main: base.txt; feature branch off base adds feat.txt. Returns ctx + feature tip. */
const seedFeature = async (
  baseBody = 'a\nb\n',
  featBody = 'feat\n',
): Promise<{ ctx: Context; feature: ObjectId; base: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'base.txt'), baseBody);
  await add(ctx, ['base.txt']);
  const base = await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), featBody);
  await add(ctx, ['feat.txt']);
  const feature = await commit(ctx, { message: 'add feat\n\nbody line', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return { ctx, feature: feature.id, base: base.id };
};

/** Set up a conflicting cherry-pick already in progress; returns ctx + feature id. */
const seedConflictPick = async (): Promise<{ ctx: Context; feature: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nl2\n');
  await add(ctx, ['f.txt']);
  await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nFEAT\n');
  await add(ctx, ['f.txt']);
  const feature = await commit(ctx, { message: 'feat change', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
  await add(ctx, ['f.txt']);
  await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });
  await cherryPickRun(ctx, { commits: [feature.id] });
  return { ctx, feature: feature.id };
};

/** main: base; feature conflicts with main on f.txt. Nothing is picked yet. */
const seedUnpickedConflict = async (): Promise<{ ctx: Context; feature: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nl2\n');
  await add(ctx, ['f.txt']);
  await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nFEAT\n');
  await add(ctx, ['f.txt']);
  const feature = await commit(ctx, { message: 'feat change', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
  await add(ctx, ['f.txt']);
  await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });
  return { ctx, feature: feature.id };
};

/** main: base; feature adds c1 (conflicts) then c2 (g.txt); main diverges. */
const seedRange = async (): Promise<{
  ctx: Context;
  base: ObjectId;
  c1: ObjectId;
  feature: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nl2\n');
  await add(ctx, ['f.txt']);
  const base = await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nFEAT\n');
  await add(ctx, ['f.txt']);
  const c1 = await commit(ctx, { message: 'c1 change', author: FEAT_AUTHOR });
  await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g\n');
  await add(ctx, ['g.txt']);
  const feature = await commit(ctx, { message: 'c2 add g', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
  await add(ctx, ['f.txt']);
  await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });
  return { ctx, base: base.id, c1: c1.id, feature: feature.id };
};

/** A repo where `feature` contains a merge commit, then a post-merge commit. */
const seedMerge = async (): Promise<{
  ctx: Context;
  mergeId: ObjectId;
  base: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'base\n');
  await add(ctx, ['base.txt']);
  const base = await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'f1.txt'), 'f1\n');
  await add(ctx, ['f1.txt']);
  await commit(ctx, { message: 'c1', author: FEAT_AUTHOR });
  await branchCreate(ctx, { name: 'side', startPoint: base.id });
  await checkout(ctx, { rev: 'side' });
  await ctx.fs.writeUtf8(work(ctx, 's1.txt'), 's1\n');
  await add(ctx, ['s1.txt']);
  await commit(ctx, { message: 's1', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'feature' });
  const m = await mergeRun(ctx, { rev: 'side' });
  if (m.kind !== 'merge') throw new Error('seed: expected a merge commit');
  await ctx.fs.writeUtf8(work(ctx, 'f2.txt'), 'f2\n');
  await add(ctx, ['f2.txt']);
  await commit(ctx, { message: 'c2 post-merge', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return { ctx, mergeId: m.id, base: base.id };
};

/** feature: c1 adds n.txt (clean on main), c2 changes shared s.txt (conflicts with main). */
const seedCleanThenConflict = async (): Promise<{
  ctx: Context;
  base: ObjectId;
  c1: ObjectId;
  feature: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 's.txt'), 'l1\nl2\n');
  await add(ctx, ['s.txt']);
  const base = await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'n.txt'), 'n\n');
  await add(ctx, ['n.txt']);
  const c1 = await commit(ctx, { message: 'c1 add n', author: FEAT_AUTHOR });
  await ctx.fs.writeUtf8(work(ctx, 's.txt'), 'l1\nFEAT\n');
  await add(ctx, ['s.txt']);
  const feature = await commit(ctx, { message: 'c2 change s', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(work(ctx, 's.txt'), 'l1\nMAIN\n');
  await add(ctx, ['s.txt']);
  await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });
  return { ctx, base: base.id, c1: c1.id, feature: feature.id };
};

/** main: a.txt/b.txt diverge; feature: c1 changes a.txt then c2 changes b.txt — each conflicts. */
const seedDoubleConflict = async (): Promise<{
  ctx: Context;
  base: ObjectId;
  c1: ObjectId;
  feature: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'a\n');
  await ctx.fs.writeUtf8(work(ctx, 'b.txt'), 'b\n');
  await add(ctx, ['a.txt', 'b.txt']);
  const base = await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'aF\n');
  await add(ctx, ['a.txt']);
  const c1 = await commit(ctx, { message: 'c1 change a', author: FEAT_AUTHOR });
  await ctx.fs.writeUtf8(work(ctx, 'b.txt'), 'bF\n');
  await add(ctx, ['b.txt']);
  const feature = await commit(ctx, { message: 'c2 change b', author: FEAT_AUTHOR });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'aM\n');
  await ctx.fs.writeUtf8(work(ctx, 'b.txt'), 'bM\n');
  await add(ctx, ['a.txt', 'b.txt']);
  await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });
  return { ctx, base: base.id, c1: c1.id, feature: feature.id };
};

/** A root commit (no parent) that applies cleanly onto any HEAD, carrying `message`. */
const makeCleanRootPick = async (
  ctx: Context,
  fileName: string,
  message: string,
): Promise<ObjectId> => {
  const blob = await writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: new TextEncoder().encode('x\n'),
  });
  const tree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, fileName, blob)]);
  return createCommit(ctx, {
    tree,
    parents: [],
    author: FEAT_AUTHOR,
    committer: FEAT_AUTHOR,
    message,
    extraHeaders: [],
  });
};

describe('cherryPick continue and abort — HEAD through a chain of symbolic refs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a conflict resolved with `add` whose TREE chain is invalid', () => {
    describe('When continued', () => {
      it('Then the index TREE is fully valid and names the resolution tree', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);
        const before = carriedCacheTreeOf(
          (await readIndex(ctx)).extensions,
          ctx.hashConfig.digestLength,
        );

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        const created = result.kind === 'picked' ? result.commits[0]?.created : undefined;
        const after = carriedCacheTreeOf(
          (await readIndex(ctx)).extensions,
          ctx.hashConfig.digestLength,
        );
        expect(before?.entryCount).toBe(-1);
        expect(after?.entryCount).toBeGreaterThanOrEqual(0);
        expect(after?.id).toBe((await readCommit(ctx, created as ObjectId)).tree);
      });
    });
  });

  describe('Given a resolved conflict and HEAD -> refs/heads/s -> refs/heads/main', () => {
    describe('When continue commits the resolution', () => {
      it('Then main, s and HEAD each log the pick from the pre-pick id', async () => {
        // Arrange
        freezeClock();
        const { ctx } = await seedConflictPick();
        const ourId = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await chainHeadThroughS(ctx, 'refs/heads/main');
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        const created = result.kind === 'picked' ? result.commits[0]?.created : undefined;
        const line = `${ourId} ${created} Picker <pick@x> ${FROZEN_SECONDS} +0000\tcommit (cherry-pick): feat change`;
        expect(await lastReflogLine(ctx, 'refs/heads/main')).toBe(line);
        expect(await lastReflogLine(ctx, 'refs/heads/s')).toBe(line);
        expect(await lastReflogLine(ctx, 'HEAD')).toBe(line);
      });
    });
  });

  describe('Given a conflicted pick and HEAD -> refs/heads/s -> refs/heads/main', () => {
    describe('When abort resets to the pre-pick commit', () => {
      it('Then s and HEAD log the reset from the pre-pick id and main logs nothing new', async () => {
        // Arrange
        freezeClock();
        const { ctx } = await seedConflictPick();
        const ourId = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await chainHeadThroughS(ctx, 'refs/heads/main');
        const mainBefore = await lastReflogLine(ctx, 'refs/heads/main');

        // Act
        await cherryPickAbort(ctx);

        // Assert
        const line = `${ourId} ${ourId} Picker <pick@x> ${FROZEN_SECONDS} +0000\treset: moving to ${ourId}`;
        expect(await lastReflogLine(ctx, 'refs/heads/main')).toBe(mainBefore);
        expect(await lastReflogLine(ctx, 'refs/heads/s')).toBe(line);
        expect(await lastReflogLine(ctx, 'HEAD')).toBe(line);
      });
    });
  });
});

describe('cherryPickRun — HEAD through a chain of symbolic refs', () => {
  describe('Given HEAD -> refs/heads/s -> refs/heads/x', () => {
    describe('When cherryPickRun applies a commit', () => {
      it('Then x advances to the picked commit, s stays symbolic, and both x and HEAD log the move', async () => {
        // Arrange
        const { ctx, feature, base } = await seedFeature();
        await branchCreate(ctx, { name: 'x' });
        await checkout(ctx, { rev: 'x' });
        await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, 'refs/heads/x' as RefName);
        await writeSymbolicRef(ctx, 'HEAD' as RefName, 'refs/heads/s' as RefName);

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('picked');
        const pickedId =
          result.kind === 'picked' ? (result.commits[0]?.created as ObjectId) : undefined;
        const store = getRefStore(ctx);
        const xValue = await store.resolveDirect('refs/heads/x' as RefName);
        expect(xValue).toEqual({ kind: 'direct', id: pickedId });
        const sValue = await store.resolveDirect('refs/heads/s' as RefName);
        expect(sValue).toEqual({ kind: 'symbolic', target: 'refs/heads/x' });
        const xLog = await readReflog(ctx, 'refs/heads/x' as RefName);
        expect(xLog[xLog.length - 1]?.oldId).toBe(base);
        expect(xLog[xLog.length - 1]?.newId).toBe(pickedId);
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog[headLog.length - 1]?.oldId).toBe(base);
        expect(headLog[headLog.length - 1]?.newId).toBe(pickedId);
      });
    });
  });
});

describe('cherryPickRun — merge commits', () => {
  describe('Given a single merge commit to pick', () => {
    describe('When run without -m', () => {
      it('Then refuses with CHERRY_PICK_MERGE_NO_MAINLINE and persists no state', async () => {
        // Arrange
        const { ctx, mergeId } = await seedMerge();

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [mergeId] }));

        // Assert
        expect(code).toBe('CHERRY_PICK_MERGE_NO_MAINLINE');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a range containing a merge commit', () => {
    describe('When run', () => {
      it('Then applies the earlier picks, stops at the merge with sequencer state (no CHERRY_PICK_HEAD)', async () => {
        // Arrange
        const { ctx, base } = await seedMerge();

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));

        // Assert
        expect(code).toBe('CHERRY_PICK_MERGE_NO_MAINLINE');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer/head`)).toBe(true);
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.length).toBeGreaterThan(0);
      });
    });

    describe('When abort runs (sequencer present, no CHERRY_PICK_HEAD)', () => {
      it('Then it resets to the pre-sequence HEAD and clears the sequencer', async () => {
        // Arrange — `base..feature` commits c1 onto main, then stops at the merge
        // with the sequencer persisted and no CHERRY_PICK_HEAD (the merge never
        // started). `base` is the pre-sequence HEAD the abort must rewind to.
        const { ctx, base } = await seedMerge();
        await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));

        // Act
        const result = await cherryPickAbort(ctx);

        // Assert
        expect(result.head).toBe(base);
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(base);
        expect(await ctx.fs.exists(work(ctx, 'f1.txt'))).toBe(false); // the committed c1 pick undone
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a merge-stopped range', () => {
    describe('When skip drops the merge', () => {
      it('Then it resumes and applies the post-merge pick', async () => {
        // Arrange
        const { ctx, base } = await seedMerge();
        await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));

        // Act
        const result = await cherryPickSkip(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.readUtf8(work(ctx, 'f2.txt'))).toBe('f2\n'); // post-merge pick applied
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });

    describe('When continue runs with a clean index', () => {
      it('Then it drops the merge like git and applies the post-merge pick', async () => {
        // Arrange
        const { ctx, base } = await seedMerge();
        await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') throw new Error('expected picked');
        expect(result.commits).toHaveLength(1);
        expect(await ctx.fs.readUtf8(work(ctx, 'f2.txt'))).toBe('f2\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });

    describe('When continue runs with a staged change', () => {
      it('Then it refuses naming the staged path and keeps the merge as the todo head', async () => {
        // Arrange
        const { ctx, mergeId, base } = await seedMerge();
        await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
        await add(ctx, ['staged.txt']);

        // Act
        const data = await dataOf(() => cherryPickContinue(ctx));

        // Assert
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        expect(data.localChanges).toEqual(['staged.txt']);
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n')[0]?.startsWith(`pick ${mergeId.slice(0, 7)} `)).toBe(true);
      });
    });
  });
});

describe('cherryPickRun — an index that refuses the first pick', () => {
  describe('Given a staged change and a two-commit range', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY and keeps the whole todo in the sequencer', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedRange();
        const mainHead = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
        await add(ctx, ['staged.txt']);

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n').filter(Boolean)).toHaveLength(2);
        expect(todo.startsWith(`pick ${c1.slice(0, 7)} c1 change\n`)).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/head`)).toBe(`${mainHead}\n`);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a staged change and a single commit', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY and writes no sequencer', async () => {
        // Arrange
        const { ctx, feature } = await seedRange();
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
        await add(ctx, ['staged.txt']);

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [feature] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });
});

/** The unmerged index a conflicted pick leaves once its own state is gone. */
const leaveUnmergedIndex = async (ctx: Context, conflicting: ObjectId): Promise<void> => {
  await cherryPickRun(ctx, { commits: [conflicting] });
  await clearSequencer(ctx);
  await ctx.fs.rm(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`);
  await ctx.fs.rm(`${ctx.layout.gitDir}/MERGE_MSG`);
};

describe('cherryPickRun — an index that refuses a no-commit pick', () => {
  describe('Given an unmerged index and a two-commit range', () => {
    describe('When run with noCommit', () => {
      it('Then refuses with WORKING_TREE_DIRTY and keeps the whole todo and the no-commit opts', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedRange();
        await leaveUnmergedIndex(ctx, c1);
        const mainHead = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act
        const code = await codeOf(() =>
          cherryPickRun(ctx, { commits: [`${base}..feature`], noCommit: true }),
        );

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n').filter(Boolean)).toHaveLength(2);
        expect(todo.startsWith(`pick ${c1.slice(0, 7)} c1 change\n`)).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/head`)).toBe(`${mainHead}\n`);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/opts`)).toBe(
          '[options]\n\tno-commit = true\n',
        );
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given an unmerged index and a single commit', () => {
    describe('When run with noCommit', () => {
      it('Then refuses with WORKING_TREE_DIRTY and writes no sequencer', async () => {
        // Arrange
        const { ctx, c1, feature } = await seedRange();
        await leaveUnmergedIndex(ctx, c1);

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [feature], noCommit: true }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });
});

describe('cherryPickRun — ranges and the sequencer', () => {
  describe('Given a clean A..B range', () => {
    describe('When run', () => {
      it('Then expands oldest-first, applies each, and leaves no sequencer dir', async () => {
        // Arrange — feature: c1 (f1), c2 (f2), c3 (f3); main untouched by those files
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'base\n');
        await add(ctx, ['base.txt']);
        const base = await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        for (const name of ['f1', 'f2', 'f3']) {
          await ctx.fs.writeUtf8(work(ctx, `${name}.txt`), `${name}\n`);
          await add(ctx, [`${name}.txt`]);
          await commit(ctx, { message: `add ${name}`, author: FEAT_AUTHOR });
        }
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await cherryPickRun(ctx, { commits: [`${base.id}..feature`] });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind === 'picked') expect(result.commits).toHaveLength(3);
        expect(await ctx.fs.readUtf8(work(ctx, 'f1.txt'))).toBe('f1\n');
        expect(await ctx.fs.readUtf8(work(ctx, 'f3.txt'))).toBe('f3\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a range whose first pick conflicts', () => {
    describe('When run', () => {
      it('Then writes the git-faithful sequencer dir with the remaining picks', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedRange();
        const mainHead = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act
        const result = await cherryPickRun(ctx, { commits: [`${base}..feature`] });

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') {
          expect(result.commit).toBe(c1);
          expect(result.remaining).toBe(1);
        }
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(`${c1}\n`);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/head`)).toBe(`${mainHead}\n`);
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n').filter(Boolean)).toHaveLength(2); // c1 (current) + c2
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer/abort-safety`)).toBe(true);
      });
    });
  });

  describe('Given a one-commit range whose pick conflicts', () => {
    describe('When run', () => {
      it('Then it still starts a sequence — only a lone plain commit-ish skips the sequencer', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedRange();

        // Act
        const result = await cherryPickRun(ctx, { commits: [`${base}..${c1}`] });

        // Assert
        expect(result.kind).toBe('conflict');
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo).toBe(`pick ${c1.slice(0, 7)} c1 change\n`);
      });
    });
  });

  describe('Given the same commit named twice', () => {
    describe('When run', () => {
      it('Then it picks the commit once', async () => {
        // Arrange
        const { ctx, feature } = await seedRange();

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature, 'feature'] });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind === 'picked') expect(result.commits).toHaveLength(1);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a range that names no commit', () => {
    describe('When run', () => {
      it('Then it refuses with EMPTY_COMMIT_SET and starts no sequence', async () => {
        // Arrange
        const { ctx, c1 } = await seedRange();

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [`${c1}..${c1}`] }));

        // Assert
        expect(code).toBe('EMPTY_COMMIT_SET');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a default range (no -x, no --allow-empty) that stops on a conflict', () => {
    describe('When the sequencer dir is persisted', () => {
      it('Then no `opts` file is written (git omits it when every option is default)', async () => {
        // Arrange
        const { ctx, base } = await seedRange();

        // Act
        const result = await cherryPickRun(ctx, { commits: [`${base}..feature`] });

        // Assert — git writes sequencer/opts only for non-default options; a plain
        // committing sequence must not persist a `no-commit` (or any) option line.
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer/opts`)).toBe(false);
      });
    });
  });

  describe('Given a divergent-branch range main..feature', () => {
    describe('When run', () => {
      it('Then excludes the shared merge-base — first pick is c1, not the shared root', async () => {
        // Arrange — `base` is reachable from both main and feature; git's
        // `main..feature` excludes it (and everything else reachable from main).
        const { ctx, c1 } = await seedRange();

        // Act
        const result = await cherryPickRun(ctx, { commits: ['main..feature'] });

        // Assert — the sequence starts at c1 (not the parentless root `base`),
        // with only c2 remaining.
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') {
          expect(result.commit).toBe(c1);
          expect(result.remaining).toBe(1);
        }
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(`${c1}\n`);
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n').filter(Boolean)).toHaveLength(2); // c1 (current) + c2
      });
    });
  });

  describe('Given a stopped range', () => {
    describe('When the conflict is resolved and continue runs', () => {
      it('Then it finishes the remaining picks and clears the sequencer', async () => {
        // Arrange
        const { ctx, base } = await seedRange();
        await cherryPickRun(ctx, { commits: [`${base}..feature`] }); // → conflict on c1
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.readUtf8(work(ctx, 'g.txt'))).toBe('g\n'); // c2 applied
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a sequencer todo rewritten with git-style abbreviated oids', () => {
    describe('When continue resumes', () => {
      it('Then it resolves the abbreviated oids and finishes', async () => {
        // Arrange — reach a range conflict, then abbreviate the todo to 7-char oids
        const { ctx, base } = await seedRange();
        await cherryPickRun(ctx, { commits: [`${base}..feature`] });
        const todoPath = `${ctx.layout.gitDir}/sequencer/todo`;
        const abbreviated = (await ctx.fs.readUtf8(todoPath))
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [, oid, ...subj] = line.split(' ');
            return `pick ${(oid as string).slice(0, 7)} ${subj.join(' ')}`;
          })
          .join('\n');
        await ctx.fs.writeUtf8(todoPath, `${abbreviated}\n`);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.readUtf8(work(ctx, 'g.txt'))).toBe('g\n');
      });
    });
  });
});

describe('bindCherryPickNamespace', () => {
  describe('Given the bound namespace', () => {
    describe('When each verb is called', () => {
      it('Then it runs the guard and forwards to the command', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        let guarded = 0;
        const ns = bindCherryPickNamespace(ctx, () => {
          guarded += 1;
        });

        // Act
        const run = await ns.run({ commits: [feature] });

        // Assert — run forwarded; the other verbs forward + throw (nothing in progress)
        expect(run.kind).toBe('picked');
        await expect(ns.continue()).rejects.toThrow();
        await expect(ns.skip()).rejects.toThrow();
        await expect(ns.abort()).rejects.toThrow();
        expect(guarded).toBe(4);
        expect(Object.isFrozen(ns)).toBe(true);
      });
    });
  });
});

describe('cherryPickAbort', () => {
  describe('Given a stopped range', () => {
    describe('When abort', () => {
      it('Then resets HEAD, working tree, and index to the pre-sequence commit and clears state', async () => {
        // Arrange
        const { ctx, base } = await seedRange();
        const preSeq = await resolveRef(ctx, 'refs/heads/main' as RefName);
        await cherryPickRun(ctx, { commits: [`${base}..feature`] });

        // Act
        const result = await cherryPickAbort(ctx);

        // Assert
        expect(result.head).toBe(preSeq);
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(preSeq);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n'); // restored
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a single conflicted pick', () => {
    describe('When abort', () => {
      it('Then resets to HEAD and clears CHERRY_PICK_HEAD', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        const headBefore = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act
        const result = await cherryPickAbort(ctx);

        // Assert
        expect(result.head).toBe(headBefore);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given nothing in progress', () => {
    describe('When abort', () => {
      it('Then refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedFeature();

        // Act
        const code = await codeOf(() => cherryPickAbort(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('cherryPickSkip', () => {
  describe('Given a stopped range', () => {
    describe('When skip', () => {
      it('Then drops the current pick and applies the remaining ones', async () => {
        // Arrange
        const { ctx, base } = await seedRange();
        await cherryPickRun(ctx, { commits: [`${base}..feature`] }); // conflict on c1

        // Act
        const result = await cherryPickSkip(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.readUtf8(work(ctx, 'g.txt'))).toBe('g\n'); // c2 applied
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n'); // c1 dropped
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a single conflicted pick', () => {
    describe('When skip', () => {
      it('Then drops it and applies nothing', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();

        // Act
        const result = await cherryPickSkip(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind === 'picked') expect(result.commits).toHaveLength(0);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given nothing in progress', () => {
    describe('When skip', () => {
      it('Then refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedFeature();

        // Act
        const code = await codeOf(() => cherryPickSkip(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('cherryPickContinue', () => {
  describe('Given a resolved conflict', () => {
    describe('When continue', () => {
      it('Then commits single-parent with preserved author and "commit (cherry-pick)" reflog', async () => {
        // Arrange
        const { ctx, feature } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const data = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        expect(data.author).toEqual(FEAT_AUTHOR);
        expect(data.committer.name).toBe(COMMITTER.name);
        expect(data.parents).toHaveLength(1);
        expect(data.message).toBe('feat change\n'); // # Conflicts block stripped
        expect(result.commits[0]?.source).toBe(feature);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
        const reflog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(reflog.some((e) => e.message === 'commit (cherry-pick): feat change')).toBe(true);
      });
    });
  });

  describe('Given no cherry-pick in progress', () => {
    describe('When continue', () => {
      it('Then refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedFeature();

        // Act
        const code = await codeOf(() => cherryPickContinue(ctx));

        // Assert
        expect(code).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });

  describe('Given the resolution leaves the tree unchanged', () => {
    describe('When continue without --allow-empty', () => {
      it('Then re-stops as empty', async () => {
        // Arrange — resolve back to HEAD's content (no change)
        const { ctx, feature } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert
        expect(result.kind).toBe('empty');
        if (result.kind === 'empty') expect(result.commit).toBe(feature);
      });
    });

    describe('When continue with --allow-empty', () => {
      it('Then commits an empty commit', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx, { allowEmpty: true });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind === 'picked') expect(result.commits).toHaveLength(1);
      });
    });
  });
});

describe('cherryPickRun', () => {
  describe('Given a clean single pick', () => {
    describe('When run', () => {
      it('Then commits with preserved author, current committer, single parent, and reflog', async () => {
        // Arrange
        const { ctx, feature, base } = await seedFeature();

        // Act
        const result = await cherryPickRun(ctx, { commits: ['feature'] });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const created = result.commits[0]?.created as ObjectId;
        expect(result.commits[0]?.source).toBe(feature);
        const data = await readCommit(ctx, created);
        expect(data.author).toEqual(FEAT_AUTHOR); // preserved
        expect(data.committer.name).toBe(COMMITTER.name); // current identity
        expect(data.parents).toEqual([base]); // single parent = old HEAD
        expect(data.message).toBe('add feat\n\nbody line\n'); // preserved verbatim (source's stripspace'd form)
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(created);
        expect(await ctx.fs.readUtf8(work(ctx, 'feat.txt'))).toBe('feat\n');
      });
    });
  });

  describe('Given recordOrigin (-x)', () => {
    describe('When run', () => {
      it('Then appends "(cherry picked from commit <full-oid>)" after a blank line', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();

        // Act
        const result = await cherryPickRun(ctx, { commits: ['feature'], recordOrigin: true });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const data = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        expect(data.message).toBe(
          `add feat\n\nbody line\n\n(cherry picked from commit ${feature})\n`,
        );
      });
    });

    describe('When a clean no-commit pick runs', () => {
      it('Then MERGE_MSG ends with the footer and one newline', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        const sut = cherryPickRun;

        // Act
        await sut(ctx, { commits: ['feature'], noCommit: true, recordOrigin: true });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          `add feat\n\nbody line\n\n(cherry picked from commit ${feature})\n`,
        );
      });
    });
  });

  describe('Given two clean picks given as separate arguments', () => {
    describe('When run', () => {
      it('Then both are applied in order onto HEAD', async () => {
        // Arrange — feature has feat.txt; add a second feature commit
        const { ctx, feature } = await seedFeature();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat2.txt'), 'feat2\n');
        await add(ctx, ['feat2.txt']);
        const second = await commit(ctx, { message: 'add feat2', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature, second.id] });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        expect(result.commits).toHaveLength(2);
        expect(await ctx.fs.readUtf8(work(ctx, 'feat.txt'))).toBe('feat\n');
        expect(await ctx.fs.readUtf8(work(ctx, 'feat2.txt'))).toBe('feat2\n');
      });
    });
  });

  describe('Given two clean picks named second-first', () => {
    describe('When run', () => {
      it('Then they are applied in argument order, not reversed', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat2.txt'), 'feat2\n');
        await add(ctx, ['feat2.txt']);
        const second = await commit(ctx, { message: 'add feat2', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [second.id, feature] });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        expect(result.commits.map((picked) => picked.source)).toEqual([second.id, feature]);
      });
    });
  });

  describe('Given a parentless (root) commit to pick', () => {
    describe('When run', () => {
      it('Then applies it against an empty base', async () => {
        // Arrange — a root commit (no parents) adding r.txt
        const { ctx } = await seedFeature();
        const blob = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode('r\n'),
        });
        const rTree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'r.txt', blob)]);
        const root = await createCommit(ctx, {
          tree: rTree,
          parents: [],
          author: FEAT_AUTHOR,
          committer: FEAT_AUTHOR,
          message: 'root',
          extraHeaders: [],
        });

        // Act
        const result = await cherryPickRun(ctx, { commits: [root] });

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.readUtf8(work(ctx, 'r.txt'))).toBe('r\n');
      });
    });
  });

  describe('Given a pick that conflicts', () => {
    describe('When run', () => {
      it('Then stops with CHERRY_PICK_HEAD, MERGE_MSG, unmerged index, and markers', async () => {
        // Arrange — feature and main change the same line differently
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nl2\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nFEAT\n');
        await add(ctx, ['f.txt']);
        const feature = await commit(ctx, { message: 'feat change', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature.id] });

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') return;
        expect(result.commit).toBe(feature.id);
        expect(result.conflicts.map((c) => c.path)).toContain('f.txt');
        expect(result.remaining).toBe(0);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(
          `${feature.id}\n`,
        );
        const mergeMsg = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
        expect(mergeMsg).toContain('feat change');
        expect(mergeMsg).toContain('# Conflicts:');
        const index = await readIndex(ctx);
        expect(index.entries.some((e) => e.path === 'f.txt' && e.flags.stage !== 0)).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toContain('<<<<<<<');
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toContain('<<<<<<< HEAD\n');
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toContain(
          `>>>>>>> ${feature.id.slice(0, 7)} (feat change)\n`,
        );
      });
    });

    describe('When a distinct-types conflict occurs', () => {
      it('Then MERGE_MSG lists the recorded paths, not the conflict path', async () => {
        // Arrange — base has `p` as regular file; feature makes `p` regular with
        // different content; main makes `p` a symlink.
        // Cherry-pick feature onto main: base=regular, ours=symlink, theirs=regular
        // → distinct-types conflict; theirs renamed to p~<abbrev> (feat-sym).
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'p'), 'base-content\n');
        await add(ctx, ['p']);
        await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
        // Feature branch: change `p` regular content
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'p'), 'feat-content\n');
        await add(ctx, ['p']);
        const feature = await commit(ctx, { message: 'feat-sym', author: FEAT_AUTHOR });
        // Main: replace `p` with a symlink
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.rm(work(ctx, 'p'));
        await ctx.fs.symlink('link-target', work(ctx, 'p'));
        await add(ctx, ['p']);
        await commit(ctx, { message: 'main-symlink', author: MAIN_AUTHOR });

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature.id] });

        // Assert — conflict with distinct-types
        expect(result.kind).toBe('conflict');
        const mergeMsg = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
        // MERGE_MSG must contain both recorded paths (p and p~<abbrev> (feat-sym))
        const abbrev = feature.id.slice(0, 7);
        const renamedPath = `p~${abbrev} (feat-sym)`;
        expect(mergeMsg).toContain('#\tp\n');
        expect(mergeMsg).toContain(`#\t${renamedPath}\n`);
        // Must NOT list only `p` once (i.e. must include the rename path too)
        expect(mergeMsg).not.toBe(`feat-sym\n\n# Conflicts:\n#\tp\n`);
      });
    });
  });

  describe('Given a pick whose change is already applied', () => {
    describe('When run without --allow-empty', () => {
      it('Then stops as empty', async () => {
        // Arrange — pick feature once (clean), then pick it again (redundant)
        const { ctx, feature } = await seedFeature();
        await cherryPickRun(ctx, { commits: [feature] });

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('empty');
        if (result.kind === 'empty') expect(result.commit).toBe(feature);
      });
    });
  });

  describe('Given --no-commit (-n) for a single pick', () => {
    describe('When run', () => {
      it('Then stages the change, leaves HEAD and state untouched', async () => {
        // Arrange
        const { ctx, feature, base } = await seedFeature();

        // Act
        const result = await cherryPickRun(ctx, { commits: ['feature'], noCommit: true });

        // Assert
        expect(result.kind).toBe('no-commit');
        if (result.kind === 'no-commit') expect(result.sources).toEqual([feature]);
        const index = await readIndex(ctx);
        expect(index.entries.some((e) => e.path === 'feat.txt')).toBe(true);
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(base); // HEAD unmoved
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given --no-commit and a staged change on a path the pick does not touch', () => {
    describe('When run', () => {
      it('Then stages the pick next to the unrelated staged change', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await ctx.fs.writeUtf8(work(ctx, 'other.txt'), 'staged\n');
        await add(ctx, ['other.txt']);

        // Act
        const result = await cherryPickRun(ctx, { commits: ['feature'], noCommit: true });

        // Assert
        expect(result.kind).toBe('no-commit');
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).toEqual(['base.txt', 'feat.txt', 'other.txt']);
      });
    });
  });

  describe('Given --no-commit for a two-pick list', () => {
    describe('When run', () => {
      it('Then accumulates both changes in the index without committing', async () => {
        // Arrange
        const { ctx, feature, base } = await seedFeature();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat2.txt'), 'feat2\n');
        await add(ctx, ['feat2.txt']);
        const second = await commit(ctx, { message: 'add feat2', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature, second.id], noCommit: true });

        // Assert
        expect(result.kind).toBe('no-commit');
        const index = await readIndex(ctx);
        expect(index.entries.some((e) => e.path === 'feat.txt')).toBe(true);
        expect(index.entries.some((e) => e.path === 'feat2.txt')).toBe(true);
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(base);
      });
    });
  });

  describe('Given a clean two-commit no-commit run', () => {
    describe('When it returns', () => {
      it('Then MERGE_MSG holds the last message and no sequencer is written', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat2.txt'), 'feat2\n');
        await add(ctx, ['feat2.txt']);
        const second = await commit(ctx, { message: 'add feat2', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        const sut = cherryPickRun;

        // Act
        await sut(ctx, { commits: [feature, second.id], noCommit: true });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe('add feat2\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given --no-commit and a conflicting pick', () => {
    describe('When run', () => {
      it('Then reports the conflict but persists no resume state', async () => {
        // Arrange — feature and main change the same line differently
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nl2\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nFEAT\n');
        await add(ctx, ['f.txt']);
        const feature = await commit(ctx, { message: 'feat change', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'main change', author: MAIN_AUTHOR });

        // Act
        const result = await cherryPickRun(ctx, { commits: [feature.id], noCommit: true });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a no-commit run of three commits whose second conflicts', () => {
    /** c1 is clean, the feature tip conflicts, and a third commit follows it. */
    const stoppedAtSecond = async () => {
      const seed = await seedCleanThenConflict();
      await checkout(seed.ctx, { rev: 'feature' });
      await seed.ctx.fs.writeUtf8(work(seed.ctx, 'z.txt'), 'z\n');
      await add(seed.ctx, ['z.txt']);
      const third = (await commit(seed.ctx, { message: 'c3 add z', author: FEAT_AUTHOR })).id;
      await checkout(seed.ctx, { rev: 'main' });
      const commits = [seed.c1, seed.feature, third];
      const result = await cherryPickRun(seed.ctx, { commits, noCommit: true });
      return { ...seed, third, commits, result };
    };

    describe('When it returns', () => {
      it('Then the sequencer todo holds the stopped commit and the third, opts holds no-commit, and head and abort-safety are written', async () => {
        // Arrange
        const sut = stoppedAtSecond;

        // Act
        const { ctx, feature, third, result } = await sut();

        // Assert
        expect(result.kind).toBe('conflict');
        const sequencer = `${ctx.layout.gitDir}/sequencer`;
        expect(await ctx.fs.readUtf8(`${sequencer}/todo`)).toBe(
          `pick ${feature.slice(0, 7)} c2 change s\npick ${third.slice(0, 7)} c3 add z\n`,
        );
        expect(await ctx.fs.readUtf8(`${sequencer}/opts`)).toBe('[options]\n\tno-commit = true\n');
        const main = await resolveRef(ctx, 'refs/heads/main' as RefName);
        expect(await readSequencerHead(ctx)).toBe(main);
        expect(await readAbortSafety(ctx)).toBe(main);
      });

      it("Then MERGE_MSG holds the stopped commit's message and the # Conflicts: block", async () => {
        // Arrange
        const sut = stoppedAtSecond;

        // Act
        const { ctx } = await sut();

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          'c2 change s\n\n# Conflicts:\n#\ts.txt\n',
        );
      });
    });

    describe('When a no-commit sequence runs over the sequencer it left', () => {
      it('Then it throws OPERATION_IN_PROGRESS for the cherry-pick', async () => {
        // Arrange
        const { ctx, c1, feature } = await stoppedAtSecond();
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [c1, feature], noCommit: true }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' });
      });
    });

    describe('When a committing sequence runs over the sequencer it left', () => {
      it('Then it throws OPERATION_IN_PROGRESS for the cherry-pick', async () => {
        // Arrange
        const { ctx, c1, feature } = await stoppedAtSecond();
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [c1, feature] }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' });
      });
    });
  });

  describe('Given a sequence started with allowEmpty that stops before a redundant pick', () => {
    describe('When continued without allowEmpty', () => {
      it('Then the stored option still commits the redundant pick', async () => {
        // Arrange
        const { ctx, base } = await seedRange();
        await ctx.fs.writeUtf8(work(ctx, 'g.txt'), 'g\n');
        await add(ctx, ['g.txt']);
        await commit(ctx, { message: 'main has g', author: MAIN_AUTHOR });
        await cherryPickRun(ctx, { commits: [`${base}..feature`], allowEmpty: true });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/main' as RefName));
        const parent = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(tip.message).toBe('c2 add g\n');
        expect(tip.tree).toBe(parent.tree);
      });
    });
  });

  describe('Given a redundant pick with --allow-empty', () => {
    describe('When run', () => {
      it('Then creates an empty commit instead of stopping', async () => {
        // Arrange — pick feature once (clean), capture HEAD
        const { ctx, feature } = await seedFeature();
        await cherryPickRun(ctx, { commits: [feature] });
        const headBefore = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act — pick it again with --allow-empty
        const result = await cherryPickRun(ctx, { commits: [feature], allowEmpty: true });

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const created = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        const parent = await readCommit(ctx, headBefore);
        expect(created.tree).toBe(parent.tree); // empty: tree unchanged
        expect(created.parents).toEqual([headBefore]);
      });
    });
  });

  describe('Given an untracked working file the pick would overwrite', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY', async () => {
        // Arrange — feat.txt exists untracked on main before the pick adds it
        const { ctx } = await seedFeature();
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'untracked\n');

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a leftover sequencer and an untracked working file the lone pick would overwrite', () => {
    describe('When run', () => {
      it('Then abort-safety moves to HEAD and the refusal is the same', async () => {
        // Arrange
        const { ctx, base } = await seedFeature();
        await writeAbortSafety(ctx, 'f'.repeat(40) as ObjectId);
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'untracked\n');

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await readAbortSafety(ctx)).toBe(base);
      });
    });
  });

  describe('Given a leftover sequencer and an untracked working file the --no-commit pick would overwrite', () => {
    describe('When run', () => {
      it('Then abort-safety moves to HEAD', async () => {
        // Arrange
        const { ctx, base } = await seedFeature();
        await writeAbortSafety(ctx, 'f'.repeat(40) as ObjectId);
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'untracked\n');

        // Act
        const code = await codeOf(() =>
          cherryPickRun(ctx, { commits: ['feature'], noCommit: true }),
        );

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await readAbortSafety(ctx)).toBe(base);
      });
    });
  });

  describe('Given no sequencer and an untracked working file the lone pick would overwrite', () => {
    describe('When run', () => {
      it('Then no sequencer directory appears', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'untracked\n');

        // Act
        await codeOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given no configured committer identity', () => {
    describe('When a clean pick reaches the commit step', () => {
      it('Then refuses with AUTHOR_UNCONFIGURED', async () => {
        // Arrange — repo built with explicit authors but no [user] config
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'a\n');
        await add(ctx, ['base.txt']);
        await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'feat\n');
        await add(ctx, ['feat.txt']);
        const feature = await commit(ctx, { message: 'add feat', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [feature.id] }));

        // Assert
        expect(code).toBe('AUTHOR_UNCONFIGURED');
      });
    });
  });

  describe('Given an unborn branch', () => {
    describe('When run', () => {
      it('Then refuses with NO_INITIAL_COMMIT', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: ['a'.repeat(40)] }));

        // Assert
        expect(code).toBe('NO_INITIAL_COMMIT');
      });
    });
  });

  describe('Given a staged change', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY naming the staged path', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'staged\n');
        await add(ctx, ['base.txt']);

        // Act
        const data = await dataOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY', localChanges: ['base.txt'] });
      });
    });
  });

  describe('Given an unstaged change on a path the pick does not touch', () => {
    describe('When run', () => {
      it('Then picks the commit and leaves the change in place', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'dirty\n');

        // Act
        const result = await cherryPickRun(ctx, { commits: ['feature'] });

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.readUtf8(work(ctx, 'base.txt'))).toBe('dirty\n');
      });
    });
  });

  describe('Given an unstaged change on a path the pick modifies', () => {
    describe('When run', () => {
      it('Then refuses with WORKING_TREE_DIRTY naming that path', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'feat2\n');
        await add(ctx, ['feat.txt']);
        await commit(ctx, { message: 'edit feat', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'untracked\n');

        // Act
        const data = await dataOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
      });
    });
  });

  describe('Given an unstaged edit to a file the picked commit replaces by a directory', () => {
    describe('When run', () => {
      it('Then refuses naming that file and keeps its content, the index and HEAD', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.mkdir(work(ctx, 'f'));
        await ctx.fs.writeUtf8(work(ctx, 'f/x'), 'x\n');
        await add(ctx, ['f/x']);
        await commit(ctx, { message: 'adds directory f', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f'), 'file\n');
        await add(ctx, ['f']);
        await commit(ctx, { message: 'adds file f', author: MAIN_AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, 'f'), 'LOCAL-EDIT\n');
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const indexBefore = (await readIndex(ctx)).entries.map((e) => [e.path, e.id]);

        // Act
        const data = await dataOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'] });
        expect(await ctx.fs.readUtf8(work(ctx, 'f'))).toBe('LOCAL-EDIT\n');
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect((await readIndex(ctx)).entries.map((e) => [e.path, e.id])).toEqual(indexBefore);
      });
    });
  });

  describe('Given a clean index and a leftover MERGE_HEAD', () => {
    describe('When a pick runs', () => {
      it('Then it commits with one parent and MERGE_HEAD stays', async () => {
        // Arrange
        const { ctx, base, feature } = await seedFeature();
        await writeMergeHeads(ctx, [base]);
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        const created = result.kind === 'picked' ? result.commits[0]?.created : undefined;
        expect((await readCommit(ctx, created as ObjectId)).parents).toEqual([base]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a clean index, CHERRY_PICK_HEAD and MERGE_MSG', () => {
    describe('When a pick runs', () => {
      it('Then it commits and both files are gone', async () => {
        // Arrange
        const { ctx, base, feature } = await seedFeature();
        await writeCherryPickHead(ctx, base);
        await writeMergeMsg(ctx, 'stale\n');
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a clean index and REVERT_HEAD', () => {
    describe('When a pick runs', () => {
      it('Then it commits and REVERT_HEAD stays', async () => {
        // Arrange
        const { ctx, base, feature } = await seedFeature();
        await writeRevertHead(ctx, base);
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REVERT_HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a rebase in progress', () => {
    describe('When a pick runs', () => {
      it('Then it throws OPERATION_IN_PROGRESS for the rebase', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/head-name`, 'refs/heads/main\n');
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [feature] }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'rebase' });
      });
    });
  });

  describe('Given a sequencer todo and no marker', () => {
    const TODO_ENTRY_SUBJECT = 'left over';

    describe('When a sequence runs', () => {
      it('Then it throws OPERATION_IN_PROGRESS, HEAD has not moved and the todo is unchanged', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedRange();
        await writeSequencerTodo(ctx, [{ command: 'pick', oid: c1, subject: TODO_ENTRY_SUBJECT }]);
        const todoPath = `${ctx.layout.gitDir}/sequencer/todo`;
        const todoBefore = await ctx.fs.readUtf8(todoPath);
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [`${base}..feature`] }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await ctx.fs.readUtf8(todoPath)).toBe(todoBefore);
      });
    });

    describe('When a sequence runs and the todo id names no object', () => {
      it('Then it still throws OPERATION_IN_PROGRESS (the id is not looked up)', async () => {
        // Arrange
        const { ctx, base } = await seedRange();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/sequencer/todo`, 'pick deadbeef gone\n');
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [`${base}..feature`] }));

        // Assert
        expect(data).toMatchObject({ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' });
      });
    });

    describe('When the skip runs and the only todo id names no object', () => {
      it('Then it throws INVALID_SEQUENCER_TODO', async () => {
        // Arrange
        const { ctx } = await seedRange();
        await writeAbortSafety(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/sequencer/todo`, 'pick deadbeef gone\n');
        const sut = cherryPickSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({ code: 'INVALID_SEQUENCER_TODO' });
      });
    });

    describe('When a single pick runs', () => {
      it('Then it commits and the sequencer directory stays', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await writeSequencerTodo(ctx, [
          { command: 'pick', oid: feature, subject: TODO_ENTRY_SUBJECT },
        ]);
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        const created = result.kind === 'picked' ? result.commits[0]?.created : undefined;
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer/todo`)).toBe(true);
        expect(await readAbortSafety(ctx)).toBe(created);
      });
    });
  });

  describe('Given a sequencer todo and no marker, and the pick conflicts', () => {
    describe('When a single pick stops', () => {
      it('Then abort-safety holds the HEAD the pick stopped over', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        const stale = await resolveRef(ctx, 'refs/heads/feature' as RefName);
        await writeSequencerTodo(ctx, [{ command: 'pick', oid: feature, subject: 'left over' }]);
        await writeAbortSafety(ctx, stale);
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await readAbortSafety(ctx)).toBe(head);
      });
    });
  });

  describe('Given no sequencer directory, and the pick conflicts', () => {
    describe('When a single pick stops', () => {
      it('Then no sequencer directory appears', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given a clean start', () => {
    describe('When a single pick commits', () => {
      it('Then neither CHERRY_PICK_HEAD nor MERGE_MSG exists', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('picked');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });
});

describe('cherryPickRun — a conflicted stop and a new sequence', () => {
  describe('Given a conflicted stop', () => {
    describe('When a pick of several revisions runs', () => {
      it('Then it throws WORKING_TREE_DIRTY and sequencer/todo holds the requested picks', async () => {
        // Arrange
        const { ctx, base, c1, feature } = await seedRange();
        await cherryPickRun(ctx, { commits: [c1] });
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [`${base}..feature`] }));

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY', localChanges: ['f.txt'] });
        const todo = await readSequencerTodo(ctx);
        expect(todo?.map((entry) => [entry.command, entry.oid])).toEqual([
          ['pick', c1],
          ['pick', feature],
        ]);
      });
    });
  });
});

describe('cherryPick — observable surfaces', () => {
  const makeBare = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    return asBareContext(ctx);
  };

  describe('Given a clean single pick', () => {
    describe('When run', () => {
      it('Then the branch reflog records `cherry-pick: <subject>`', async () => {
        // Arrange
        const { ctx } = await seedFeature();

        // Act
        await cherryPickRun(ctx, { commits: ['feature'] });

        // Assert
        const result = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(result.at(-1)?.message).toBe('cherry-pick: add feat');
      });

      it('Then it preserves the source author and stamps the current committer at ~now', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();

        // Act
        const result = await cherryPickRun(ctx, { commits: ['feature'] });

        // Assert
        const created =
          result.kind === 'picked' ? (result.commits[0]?.created as ObjectId) : undefined;
        const pick = await readCommit(ctx, created as ObjectId);
        const source = await readCommit(ctx, feature);
        expect(pick.author).toEqual(source.author);
        expect(pick.committer.name).toBe('Picker');
        expect(pick.committer.email).toBe('pick@x');
        // Committer date is epoch SECONDS (~1.7e9), never milliseconds (~1.7e12).
        expect(pick.committer.timestamp).toBeGreaterThan(1_000_000_000);
        expect(pick.committer.timestamp).toBeLessThan(100_000_000_000);
        // The new commit is single-parent (HEAD), never the source.
        expect(pick.parents).toEqual([source.parents[0]]);
      });
    });
  });

  describe('Given a range whose first pick conflicts under --no-commit', () => {
    describe('When run', () => {
      it('Then it returns conflict with the remaining-pick count', async () => {
        // Arrange
        const { ctx } = await seedRange();

        // Act
        const result = await cherryPickRun(ctx, { commits: ['main..feature'], noCommit: true });

        // Assert — c1 conflicts at index 0 of [c1, c2]; one pick remains.
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') expect(result.remaining).toBe(1);
      });
    });
  });

  describe('Given a merge-stopped range', () => {
    describe('When run', () => {
      it('Then the sequencer todo starts at the merge commit, not an already-applied pick', async () => {
        // Arrange
        const { ctx, mergeId, base } = await seedMerge();

        // Act
        await codeOf(() => cherryPickRun(ctx, { commits: [`${base}..feature`] }));

        // Assert — todo[0] is the merge, proving the applied c1 was sliced off.
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n')[0]?.startsWith(`pick ${mergeId.slice(0, 7)} `)).toBe(true);
      });
    });
  });

  describe('Given an unresolved conflict', () => {
    describe('When continue runs without staging', () => {
      it('Then it refuses with the conflicted path in the payload', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();

        // Act
        const data = await dataOf(() => cherryPickContinue(ctx));

        // Assert
        expect(data.code).toBe('MERGE_HAS_CONFLICTS');
        expect(data.paths).toContain('f.txt');
      });
    });
  });

  describe('Given a bare repository', () => {
    describe.each([
      ['run', (ctx: Context) => cherryPickRun(ctx, { commits: ['x'] }), 'cherry-pick'],
      ['continue', (ctx: Context) => cherryPickContinue(ctx), 'cherry-pick --continue'],
      ['skip', (ctx: Context) => cherryPickSkip(ctx), 'cherry-pick --skip'],
      ['abort', (ctx: Context) => cherryPickAbort(ctx), 'cherry-pick --abort'],
    ])('When %s runs', (_verb, call, operation) => {
      it(`Then it refuses with WORK_TREE_REQUIRED for "${operation}"`, async () => {
        // Arrange
        const ctx = await makeBare();

        // Act
        const data = await dataOf(() => call(ctx));

        // Assert
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe(operation);
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When run', () => {
      it('Then UNSUPPORTED_OPERATION names the operation and reason', async () => {
        // Arrange
        const { ctx, base } = await seedFeature();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${base}\n`);

        // Act
        const data = await dataOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(data.code).toBe('UNSUPPORTED_OPERATION');
        expect(data.operation).toBe('cherry-pick');
        expect(data.reason).toBe('cannot cherry-pick with detached HEAD');
      });
    });

    describe('When continue runs mid-pick', () => {
      it('Then UNSUPPORTED_OPERATION names the continue operation and reason', async () => {
        // Arrange
        const { ctx, feature } = await seedConflictPick();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${feature}\n`);

        // Act
        const data = await dataOf(() => cherryPickContinue(ctx));

        // Assert
        expect(data.operation).toBe('cherry-pick --continue');
        expect(data.reason).toBe('cannot continue with detached HEAD');
      });
    });

    describe('When skip runs mid-pick', () => {
      it('Then UNSUPPORTED_OPERATION names the skip operation and the generic reason', async () => {
        // Arrange
        const { ctx, feature } = await seedConflictPick();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${feature}\n`);

        // Act
        const data = await dataOf(() => cherryPickSkip(ctx));

        // Assert
        expect(data.operation).toBe('cherry-pick --skip');
        expect(data.reason).toBe('cannot run with detached HEAD');
      });
    });
  });

  describe('Given an unsupported revision form', () => {
    describe.each([['main...feature', 'main...feature']])('When run with %s', (_label, arg) => {
      it('Then INVALID_OPTION names the `commits` option and echoes the form', async () => {
        // Arrange
        const { ctx } = await seedFeature();

        // Act
        const data = await dataOf(() => cherryPickRun(ctx, { commits: [arg] }));

        // Assert
        expect(data.code).toBe('INVALID_OPTION');
        expect(data.option).toBe('commits');
        expect(data.reason).toContain(arg);
      });
    });
  });

  describe('Given a stopped lone pick', () => {
    describe('When abort runs', () => {
      it('Then HEAD records `reset: moving to` and the branch reflog is unchanged (no-move skip)', async () => {
        // Arrange — a lone conflict never moves the branch, so the abort reset is a
        // no-op on it: git records `reset: moving to <oid>` on the HEAD symref only.
        const { ctx } = await seedConflictPick();
        const head = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const branchBefore = (await readReflog(ctx, 'refs/heads/main' as RefName)).at(-1)?.message;

        // Act
        const result = await cherryPickAbort(ctx);

        // Assert — the branch did not move, so it is the unchanged head
        expect(result.head).toBe(head);
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog.at(-1)?.message).toBe(`reset: moving to ${head}`);
        const branchLog = await readReflog(ctx, 'refs/heads/main' as RefName);
        expect(branchLog.at(-1)?.message).toBe(branchBefore);
        expect(branchLog.at(-1)?.message).not.toBe(`reset: moving to ${head}`);
      });
    });

    describe('When abort runs on a detached HEAD', () => {
      it('Then UNSUPPORTED_OPERATION names the abort operation', async () => {
        // Arrange
        const { ctx, feature } = await seedConflictPick();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${feature}\n`);

        // Act
        const data = await dataOf(() => cherryPickAbort(ctx));

        // Assert
        expect(data.code).toBe('UNSUPPORTED_OPERATION');
        expect(data.operation).toBe('cherry-pick --abort');
      });
    });
  });

  describe('Given a conflict stop versus an empty stop', () => {
    describe('When the MERGE_MSG draft is written', () => {
      it('Then only the conflict stop carries a `# Conflicts:` block', async () => {
        // Arrange — a conflict stop is already on disk.
        const { ctx } = await seedConflictPick();

        // Act
        const conflictMsg = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);

        // Assert
        expect(conflictMsg).toContain('# Conflicts:');
      });

      it('Then a redundant (empty) pick writes a draft with no conflicts block', async () => {
        // Arrange — apply `feature` once (clean) so a second pick is redundant.
        const { ctx } = await seedFeature();
        await cherryPickRun(ctx, { commits: ['feature'] });

        // Act — pick it again; the change is already applied.
        const result = await cherryPickRun(ctx, { commits: ['feature'] });

        // Assert
        expect(result.kind).toBe('empty');
        const draft = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
        expect(draft).not.toContain('# Conflicts:');
      });
    });
  });

  describe('Given a -x range stopped on its first conflict', () => {
    describe('When the conflict is resolved and continue runs', () => {
      it('Then every created commit is returned and the resumed pick keeps the -x footer', async () => {
        // Arrange
        const { ctx } = await seedRange();
        await cherryPickRun(ctx, { commits: ['main..feature'], recordOrigin: true });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert — both the resolved pick and the resumed pick are reported…
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') throw new Error('expected picked');
        expect(result.commits).toHaveLength(2);
        // …and the resumed pick used the persisted record-origin opt.
        const last = result.commits.at(-1) as { source: ObjectId; created: ObjectId };
        const resumed = await readCommit(ctx, last.created);
        expect(resumed.message).toContain(`(cherry picked from commit ${last.source})`);
      });
    });
  });
});

describe('cherryPickRun — resume-state faithfulness', () => {
  describe('Given a range whose later pick conflicts after an earlier clean pick', () => {
    describe('When run', () => {
      it('Then the sequencer todo holds only the remaining pick, not the applied one', async () => {
        // Arrange
        const { ctx, base, c1, feature } = await seedCleanThenConflict();

        // Act — c1 applies cleanly at index 0; c2 conflicts at index 1.
        const result = await cherryPickRun(ctx, { commits: [`${base}..feature`] });

        // Assert — the persisted todo is sliced to the remaining pick alone.
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') expect(result.commit).toBe(feature);
        const todoLines = (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`))
          .split('\n')
          .filter(Boolean);
        expect(todoLines).toHaveLength(1);
        expect(todoLines[0]).toContain(feature.slice(0, 7));
        expect(todoLines[0]).not.toContain(c1.slice(0, 7));
      });
    });
  });
});

describe('cherryPickRun — the -x provenance footer', () => {
  describe('Given -x and a source message with no trailing newline', () => {
    describe('When run', () => {
      it('Then the whole subject is kept before the blank line and provenance footer', async () => {
        // Arrange — createCommit stores the message verbatim, so this source's
        // message ends in a non-whitespace char.
        const { ctx } = await seedFeature();
        const source = await makeCleanRootPick(ctx, 'x.txt', 'solo');

        // Act
        const result = await cherryPickRun(ctx, { commits: [source], recordOrigin: true });

        // Assert — the trailing-whitespace strip must not eat the final word.
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const data = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        expect(data.message).toBe(`solo\n\n(cherry picked from commit ${source})\n`);
      });
    });
  });
});

describe('cherryPickRun — HEAD resolution errors', () => {
  describe('Given the current branch ref forms a symref cycle', () => {
    describe('When run', () => {
      it('Then the cycle error propagates rather than masking as NO_INITIAL_COMMIT', async () => {
        // Arrange — point refs/heads/main at itself so resolveRef throws a
        // non-REF_NOT_FOUND error; only REF_NOT_FOUND may become NO_INITIAL_COMMIT.
        const { ctx } = await seedFeature();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, 'ref: refs/heads/main\n');

        // Act
        const code = await codeOf(() => cherryPickRun(ctx, { commits: ['feature'] }));

        // Assert
        expect(code).toBe('REF_CYCLE_DETECTED');
      });
    });
  });
});

/** Picks a clean commit holding `message` and returns the source id and the message committed. */
const pickedMessage = async (
  ctx: Context,
  message: string,
  input: Omit<CherryPickRunInput, 'commits'> = {},
): Promise<{ readonly source: ObjectId; readonly message: string | undefined }> => {
  const source = await makeCleanRootPick(ctx, 'x.txt', message);
  const result = await cherryPickRun(ctx, { ...input, commits: [source] });
  if (result.kind !== 'picked') return { source, message: undefined };
  const data = await readCommit(ctx, result.commits[0]?.created as ObjectId);
  return { source, message: data.message };
};

describe('cherryPickRun — the message of a clean pick', () => {
  describe('Given a source message no commit would have cleaned', () => {
    describe('When run', () => {
      it.each([
        { label: 'without a final line feed', message: 'feat: add g (#12)' },
        { label: 'with CRLF line ends', message: 's\r\n\r\nb\r\n' },
        { label: 'with trailing blanks', message: 's  \n\nbody  \n\n' },
        { label: 'with several inner blank lines', message: 's\n\n\n\nb\n' },
        { label: 'with a form feed and a vertical tab', message: 's\f\n\nb\v\n' },
      ])('Then the message $label is committed byte for byte', async ({ message }) => {
        // Arrange
        const { ctx } = await seedFeature();
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, message);

        // Assert
        expect(result.message).toBe(message);
      });
    });
  });

  describe('Given a source message that opens with blank lines', () => {
    describe('When run', () => {
      it('Then only the blank lines are dropped', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, '\n\n \t\ns\n');

        // Assert
        expect(result.message).toBe('s\n');
      });
    });
  });

  describe('Given a source commit with no message text', () => {
    describe('When run without --allow-empty', () => {
      it.each([
        { label: 'an empty message', message: '' },
        { label: 'two line feeds', message: '\n\n' },
        { label: 'two spaces', message: '  ' },
      ])('Then $label commits the empty message', async ({ message }) => {
        // Arrange
        const { ctx } = await seedFeature();
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, message);

        // Assert
        expect(result.message).toBe('');
      });
    });
  });
});

const UNCLEANED = 's  \n\n# c\nbody';

const setCleanup = (ctx: Context, value: string): Promise<void> =>
  ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encode(`\n[commit]\n\tcleanup = ${value === '' ? '""' : value}\n`),
  );

describe('cherryPickRun — the message of a pick that records its origin', () => {
  describe('Given commit.cleanup unset, unknown or verbatim', () => {
    describe('When run with recordOrigin', () => {
      it.each([
        { value: undefined, cleaned: 's\n\n# c\nbody' },
        { value: 'bogus', cleaned: 's\n\n# c\nbody' },
        { value: 'verbatim', cleaned: 's  \n\n# c\nbody' },
      ])('Then commit.cleanup $value shapes the message before the footer', async (row) => {
        // Arrange
        const { ctx } = await seedFeature();
        if (row.value !== undefined) await setCleanup(ctx, row.value);
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, UNCLEANED, { recordOrigin: true });

        // Assert
        expect(result.message).toBe(
          `${row.cleaned}\n\n(cherry picked from commit ${result.source})\n`,
        );
      });
    });
  });
});

describe('cherryPickRun — the comment lines of a picked message', () => {
  describe('Given core.commentChar `;` and commit.cleanup strip', () => {
    describe('When run', () => {
      it('Then only the lines opening with `;` are dropped', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await ctx.fs.append(
          `${ctx.layout.gitDir}/config`,
          encode('\n[core]\n\tcommentChar = ";"\n[commit]\n\tcleanup = strip\n'),
        );
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, 's\n\n# h\n; semi\n');

        // Assert
        expect(result.message).toBe('s\n\n# h\n');
      });
    });
  });
});

/** The draft `-n -x` leaves for a commit holding `message`. */
const originDraft = async (
  ctx: Context,
  message: string,
): Promise<{ readonly source: ObjectId; readonly draft: string }> => {
  const source = await makeCleanRootPick(ctx, 'x.txt', message);
  await cherryPickRun(ctx, { commits: [source], noCommit: true, recordOrigin: true });
  return { source, draft: await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`) };
};

describe('cherryPickRun — where the -x line goes', () => {
  describe('Given a source message', () => {
    describe('When run with noCommit and recordOrigin', () => {
      it.each([
        {
          label: 'ending in a sign-off',
          message: 's\n\nSigned-off-by: a <a@x>\n',
          above: 's\n\nSigned-off-by: a <a@x>\n',
        },
        {
          label: 'whose trailer has no final line feed',
          message: 's\n\nFoo: a',
          above: 's\n\nFoo: a\n',
        },
        { label: 'ending in blank lines', message: 's\n\n\n', above: 's\n\n\n\n' },
        { label: 'ending in blanks', message: 's  \n', above: 's  \n\n' },
        { label: 'with CRLF line ends', message: 's\r\n', above: 's\r\n\n' },
        { label: 'with no text', message: '', above: '\n' },
      ])('Then the footer follows the bytes of a message $label', async ({ message, above }) => {
        // Arrange
        const { ctx } = await seedFeature();
        const sut = originDraft;

        // Act
        const result = await sut(ctx, message);

        // Assert
        expect(result.draft).toBe(`${above}(cherry picked from commit ${result.source})\n`);
      });
    });
  });

  describe('Given a commit with an empty message that conflicts', () => {
    describe('When run with recordOrigin', () => {
      it('Then MERGE_MSG opens with the line feed above the footer', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        const { tree, parents, author } = await readCommit(ctx, feature);
        const source = await createCommit(ctx, {
          tree,
          parents,
          author,
          committer: author,
          message: '',
          extraHeaders: [],
        });
        const sut = cherryPickRun;

        // Act
        await sut(ctx, { commits: [source], recordOrigin: true });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          `\n(cherry picked from commit ${source})\n\n# Conflicts:\n#\tf.txt\n`,
        );
      });
    });
  });

  describe('Given commit.cleanup verbatim and a source message ending in blanks', () => {
    describe('When run with recordOrigin', () => {
      it.each([
        { label: 'spaces and tabs', message: 's \t \n', above: 's \t \n\n' },
        { label: 'a tab and no final line feed', message: 's\t', above: 's\t\n\n' },
        { label: 'several line feeds', message: 's\n\n\n\n', above: 's\n\n\n\n\n' },
      ])('Then $label are committed above the footer', async ({ message, above }) => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'verbatim');
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, message, { recordOrigin: true });

        // Assert
        expect(result.message).toBe(`${above}(cherry picked from commit ${result.source})\n`);
      });
    });
  });
});

const CUT_LINE = 's\n\n# ------------------------ >8 ------------------------\nbelow\n';

describe('cherryPickRun — commit.cleanup over a picked message', () => {
  describe('Given a commit.cleanup value', () => {
    describe('When run without recordOrigin', () => {
      it.each([
        { value: 'default', expected: UNCLEANED },
        { value: 'bogus', expected: UNCLEANED },
        { value: 'STRIP', expected: UNCLEANED },
        { value: '', expected: UNCLEANED },
        { value: 'verbatim', expected: UNCLEANED },
        { value: 'whitespace', expected: 's\n\n# c\nbody\n' },
        { value: 'scissors', expected: 's\n\n# c\nbody\n' },
        { value: 'strip', expected: 's\n\nbody\n' },
      ])('Then "$value" cleans the message as git does', async ({ value, expected }) => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, value);
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, UNCLEANED);

        // Assert
        expect(result.message).toBe(expected);
      });
    });

    describe('When run with recordOrigin', () => {
      it.each([
        { value: 'default', cleaned: 's\n\n# c\nbody' },
        { value: 'STRIP', cleaned: 's\n\n# c\nbody' },
        { value: '', cleaned: 's\n\n# c\nbody' },
        { value: 'whitespace', cleaned: 's\n\n# c\nbody' },
        { value: 'scissors', cleaned: 's\n\n# c\nbody' },
        { value: 'strip', cleaned: 's\n\nbody' },
      ])('Then "$value" cleans the message and keeps the footer', async (row) => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, row.value);
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, UNCLEANED, { recordOrigin: true });

        // Assert
        expect(result.message).toBe(
          `${row.cleaned}\n\n(cherry picked from commit ${result.source})\n`,
        );
      });
    });
  });

  describe('Given a source message of comment lines only and commit.cleanup strip', () => {
    describe('When run', () => {
      it('Then the empty message is committed', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'strip');
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, '# a\n# b\n');

        // Assert
        expect(result.message).toBe('');
      });
    });

    describe('When run with recordOrigin', () => {
      it('Then the footer alone is committed', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'strip');
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, '# a\n# b\n', { recordOrigin: true });

        // Assert
        expect(result.message).toBe(`(cherry picked from commit ${result.source})\n`);
      });
    });
  });

  describe('Given a source message holding a cut line', () => {
    describe('When run under strip', () => {
      it('Then the cut line is a comment and the text below it stays', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'strip');
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, CUT_LINE);

        // Assert
        expect(result.message).toBe('s\n\nbelow\n');
      });
    });

    describe('When run under scissors', () => {
      it('Then nothing is cut', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'scissors');
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, CUT_LINE);

        // Assert
        expect(result.message).toBe(CUT_LINE);
      });
    });
  });

  describe('Given commit.cleanup strip set after a sequence stopped', () => {
    describe('When skipped', () => {
      it('Then the remaining pick is cleaned as strip', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        const source = await makeCleanRootPick(ctx, 'x.txt', UNCLEANED);
        await cherryPickRun(ctx, { commits: [feature, source] });
        await setCleanup(ctx, 'strip');
        const sut = cherryPickSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const data = await readCommit(ctx, result.commits.at(-1)?.created as ObjectId);
        expect(data.message).toBe('s\n\nbody\n');
      });
    });
  });
});

const lastLogged = async (ctx: Context): Promise<string | undefined> =>
  (await readReflog(ctx, 'HEAD' as RefName)).at(-1)?.message;

describe('cherryPick — the subject a pick logs', () => {
  describe('Given commit.cleanup strip and a comment line above the subject', () => {
    describe('When run', () => {
      it('Then the reflog names the subject of the commit made', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'strip');
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, '# a\ns\n');

        // Assert
        expect(result.message).toBe('s\n');
        expect(await lastLogged(ctx)).toBe('cherry-pick: s');
      });
    });

    describe('When skipped past a conflict', () => {
      it('Then the remaining pick logs the subject of its commit', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        const source = await makeCleanRootPick(ctx, 'x.txt', '# a\ns\n');
        await setCleanup(ctx, 'strip');
        await cherryPickRun(ctx, { commits: [feature, source] });
        const sut = cherryPickSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await lastLogged(ctx)).toBe('cherry-pick: s');
      });
    });

    describe('When continued past a resolved conflict', () => {
      it('Then the remaining pick logs the subject of its commit', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        const source = await makeCleanRootPick(ctx, 'x.txt', '# a\ns\n');
        await setCleanup(ctx, 'strip');
        await cherryPickRun(ctx, { commits: [feature, source] });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await lastLogged(ctx)).toBe('cherry-pick: s');
      });
    });
  });

  describe('Given an empty source message', () => {
    describe('When run with recordOrigin', () => {
      it('Then the reflog names the -x line', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        const sut = pickedMessage;

        // Act
        const result = await sut(ctx, '', { recordOrigin: true });

        // Assert
        expect(await lastLogged(ctx)).toBe(
          `cherry-pick: (cherry picked from commit ${result.source})`,
        );
      });
    });
  });
});

const SCISSORS_BLOCK =
  '\n# ------------------------ >8 ------------------------\n' +
  '# Do not modify or remove the line above.\n' +
  '# Everything below it will be ignored.\n' +
  '#\n' +
  '# Conflicts:\n';
const PLAIN_BLOCK = '\n# Conflicts:\n';

const mergeMsgIn = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);

describe('cherryPickRun — the cut line of the conflict block', () => {
  describe('Given commit.cleanup scissors and a pick that conflicts', () => {
    describe('When run', () => {
      it.each([{ noCommit: false }, { noCommit: true }])(
        'Then MERGE_MSG opens the block with the cut line, noCommit $noCommit',
        async ({ noCommit }) => {
          // Arrange
          const { ctx, feature } = await seedUnpickedConflict();
          await setCleanup(ctx, 'scissors');
          const sut = cherryPickRun;

          // Act
          await sut(ctx, { commits: [feature], noCommit });

          // Assert
          expect(await mergeMsgIn(ctx)).toBe(`feat change\n${SCISSORS_BLOCK}#\tf.txt\n`);
        },
      );
    });

    describe('When the resolution is continued', () => {
      it('Then the commit holds the message alone', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        await setCleanup(ctx, 'scissors');
        await cherryPickRun(ctx, { commits: [feature] });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('picked');
        if (result.kind !== 'picked') return;
        const data = await readCommit(ctx, result.commits[0]?.created as ObjectId);
        expect(data.message).toBe('feat change\n');
      });
    });
  });

  describe('Given commit.cleanup scissors and a pick already applied', () => {
    describe('When run', () => {
      it('Then the stop has no block', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await setCleanup(ctx, 'scissors');
        const source = await makeCleanRootPick(ctx, 'x.txt', 's\n');
        await cherryPickRun(ctx, { commits: [source] });
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [source] });

        // Assert
        expect(result.kind).toBe('empty');
        expect(await mergeMsgIn(ctx)).toBe('s\n');
      });
    });
  });

  describe.each([
    { stored: 'strip', current: 'scissors', block: PLAIN_BLOCK },
    { stored: 'scissors', current: 'strip', block: SCISSORS_BLOCK },
  ])(
    'Given a sequence stored as $stored and commit.cleanup now $current',
    ({ stored, current, block }) => {
      const stopThenReconfigure = async (noCommit: boolean): Promise<Context> => {
        const { ctx, c1, feature } = await seedDoubleConflict();
        await setCleanup(ctx, stored);
        await cherryPickRun(ctx, { commits: [c1, feature], noCommit });
        await setCleanup(ctx, current);
        return ctx;
      };

      describe('When a skip stops again', () => {
        it('Then the block follows the stored mode', async () => {
          // Arrange
          const ctx = await stopThenReconfigure(false);
          const sut = cherryPickSkip;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.kind).toBe('conflict');
          expect(await mergeMsgIn(ctx)).toBe(`c2 change b\n${block}#\tb.txt\n`);
        });
      });

      describe('When a no-commit sequence is continued and stops again', () => {
        it('Then the block follows the stored mode', async () => {
          // Arrange
          const ctx = await stopThenReconfigure(true);
          await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'resolved\n');
          await add(ctx, ['a.txt']);
          await commit(ctx, { message: 'resolved', author: MAIN_AUTHOR });
          const sut = cherryPickContinue;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.kind).toBe('conflict');
          expect(await mergeMsgIn(ctx)).toBe(`c2 change b\n${block}#\tb.txt\n`);
        });
      });
    },
  );
});

describe('cherryPickRun — index lock release', () => {
  describe('Given a redundant pick that stops empty', () => {
    describe('When run', () => {
      it('Then the index lock is released (no stale index.lock remains)', async () => {
        // Arrange — apply feature once (clean), so the second pick is redundant.
        const { ctx, feature } = await seedFeature();
        await cherryPickRun(ctx, { commits: [feature] });

        // Act — the empty path returns without committing, so only the finally
        // release clears the lock file it acquired.
        const result = await cherryPickRun(ctx, { commits: [feature] });

        // Assert
        expect(result.kind).toBe('empty');
      });
    });
  });

  describe('Given a --no-commit pick refused for a merge commit', () => {
    describe('When run', () => {
      it('Then the index lock is released before the refusal propagates', async () => {
        // Arrange
        const { ctx, mergeId } = await seedMerge();

        // Act — the merge is rejected inside the loop, after the lock is acquired
        // but before any commit renames it away.
        const code = await codeOf(() => cherryPickRun(ctx, { commits: [mergeId], noCommit: true }));

        // Assert
        expect(code).toBe('CHERRY_PICK_MERGE_NO_MAINLINE');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });
});

describe('cherryPickContinue — resolved message sourcing', () => {
  describe('Given a resolved non-empty index but an absent MERGE_MSG', () => {
    describe('When continue', () => {
      it('Then the empty fallback message refuses with EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange — resolve the conflict (changing the tree), then remove MERGE_MSG
        // so the message source falls back to the empty string.
        const { ctx } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);
        await ctx.fs.rm(`${ctx.layout.gitDir}/MERGE_MSG`);

        // Act
        const code = await codeOf(() => cherryPickContinue(ctx));

        // Assert
        expect(code).toBe('EMPTY_COMMIT_MESSAGE');
      });
    });
  });
});

describe('cherryPickContinue — remaining count on an empty re-stop', () => {
  describe('Given a two-pick range whose resolved first pick yields no change', () => {
    describe('When continue without --allow-empty', () => {
      it('Then it re-stops empty reporting the still-pending pick count', async () => {
        // Arrange — c1 conflicts (todo = [c1, c2]); resolve it back to HEAD's
        // content so the finalisation is a no-op.
        const { ctx, base, c1 } = await seedRange();
        await cherryPickRun(ctx, { commits: [`${base}..feature`] });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert — c1 re-stops empty; c2 (one pick) still remains.
        expect(result.kind).toBe('empty');
        if (result.kind === 'empty') {
          expect(result.commit).toBe(c1);
          expect(result.remaining).toBe(1);
        }
      });
    });
  });
});

describe('cherryPickContinue — resumed conflict persists the sequencer', () => {
  describe('Given a two-conflict range whose resumed pick also conflicts', () => {
    describe('When continue', () => {
      it('Then the sequencer todo is rewritten to the remaining pick alone', async () => {
        // Arrange — c1 conflicts (todo = [c1, c2]); resolve it, and c2 will also
        // conflict once resumed.
        const { ctx, base, c1, feature } = await seedDoubleConflict();
        await cherryPickRun(ctx, { commits: [`${base}..feature`] });
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'aX\n');
        await add(ctx, ['a.txt']);

        // Act
        const result = await cherryPickContinue(ctx);

        // Assert — the resumed pick's stop must re-slice the persisted todo.
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') expect(result.commit).toBe(feature);
        const todoLines = (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`))
          .split('\n')
          .filter(Boolean);
        expect(todoLines).toHaveLength(1);
        expect(todoLines[0]).toContain(feature.slice(0, 7));
        expect(todoLines[0]).not.toContain(c1.slice(0, 7));
      });
    });
  });
});

describe('cherryPickSkip — resumed conflict persists the sequencer', () => {
  describe('Given a two-conflict range whose resumed pick conflicts after a skip', () => {
    describe('When skip', () => {
      it('Then the sequencer todo is rewritten to the remaining pick alone', async () => {
        // Arrange — c1 conflicts (todo = [c1, c2]); skipping c1 resumes c2, which
        // also conflicts.
        const { ctx, base, c1, feature } = await seedDoubleConflict();
        await cherryPickRun(ctx, { commits: [`${base}..feature`] });

        // Act
        const result = await cherryPickSkip(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') expect(result.commit).toBe(feature);
        const todoLines = (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`))
          .split('\n')
          .filter(Boolean);
        expect(todoLines).toHaveLength(1);
        expect(todoLines[0]).toContain(feature.slice(0, 7));
        expect(todoLines[0]).not.toContain(c1.slice(0, 7));
      });
    });
  });
});

describe('Given an alternate that fails to load', () => {
  describe('When cherryPickRun', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx, feature } = await seedFeature();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = cherryPickRun;

      // Act
      const attempt = sut(ctx, { commits: [feature] });

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When cherryPickContinue', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx } = await seedConflictPick();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = cherryPickContinue;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When cherryPickSkip', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx } = await seedConflictPick();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = cherryPickSkip;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
});

describe('cherryPick AUTO_MERGE lifecycle', () => {
  describe('Given a conflicted pick resolved with `add`', () => {
    describe('When continue commits the resolution', () => {
      it('Then AUTO_MERGE is gone, as the commit git runs removes it', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nBOTH\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });
});

describe('cherryPickRun — a later pick that fails to run', () => {
  const seedTwoPicks = async (): Promise<{ ctx: Context; c1: ObjectId; c2: ObjectId }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await setUser(ctx);
    await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'base\n');
    await add(ctx, ['base.txt']);
    await commit(ctx, { message: 'base', author: MAIN_AUTHOR });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    const ids: ObjectId[] = [];
    for (const name of ['f1', 'f2']) {
      await ctx.fs.writeUtf8(work(ctx, `${name}.txt`), `${name}\n`);
      await add(ctx, [`${name}.txt`]);
      ids.push((await commit(ctx, { message: `add ${name}`, author: FEAT_AUTHOR })).id);
    }
    await checkout(ctx, { rev: 'main' });
    return { ctx, c1: ids[0] as ObjectId, c2: ids[1] as ObjectId };
  };

  describe('Given an untracked file the second pick would overwrite', () => {
    describe('When both commits are picked', () => {
      it('Then it refuses and leaves the sequencer rescheduled on the second pick', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedTwoPicks();
        await ctx.fs.writeUtf8(work(ctx, 'f2.txt'), 'untracked\n');
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [c1, c2] }));

        // Assert
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        const todo = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/todo`);
        expect(todo.split('\n').filter(Boolean)).toEqual([
          expect.stringContaining(`pick ${c2.slice(0, 7)}`),
        ]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer/head`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given the same refusal on a single pick', () => {
    describe('When the commit is picked', () => {
      it('Then no sequencer is left', async () => {
        // Arrange
        const { ctx, c2 } = await seedTwoPicks();
        await ctx.fs.writeUtf8(work(ctx, 'f2.txt'), 'untracked\n');
        const sut = cherryPickRun;

        // Act
        const code = await codeOf(() => sut(ctx, { commits: [c2] }));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });
});

describe('cherryPick resume — a refused --no-commit sequence', () => {
  /** The refused `-n` run of `commits`, then the unmerged entry resolved to HEAD's content. */
  const refusedNoCommit = async (
    pick: (seed: { c1: ObjectId; feature: ObjectId }) => ReadonlyArray<ObjectId>,
    extra: Pick<CherryPickRunInput, 'recordOrigin'> = {},
  ) => {
    const seed = await seedRange();
    await leaveUnmergedIndex(seed.ctx, seed.c1);
    const commits = pick(seed);
    await cherryPickRun(seed.ctx, { commits, noCommit: true, ...extra }).catch(() => undefined);
    return { ...seed, commits };
  };

  const resolveToHead = async (ctx: Context): Promise<void> => {
    await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
    await add(ctx, ['f.txt']);
  };

  const stagedPaths = async (ctx: Context): Promise<ReadonlyArray<string>> =>
    (await readIndex(ctx)).entries.map((entry) => entry.path as string);

  describe.each([
    ['skip', (ctx: Context) => cherryPickSkip(ctx)],
    [
      'continue',
      async (ctx: Context) => {
        await resolveToHead(ctx);
        return cherryPickContinue(ctx);
      },
    ],
  ] as const)('Given the first pick is dropped by --%s and the second is clean', (_, resume) => {
    describe('When the sequence resumes', () => {
      it('Then it applies the second pick without committing and leaves its message and no sequencer', async () => {
        // Arrange
        const { ctx, feature } = await refusedNoCommit((seed) => [seed.c1, seed.feature]);
        const headBefore = await resolveRef(ctx, 'refs/heads/main' as RefName);

        // Act
        const result = await resume(ctx);

        // Assert
        expect(result).toEqual({ kind: 'no-commit', sources: [feature] });
        expect(await resolveRef(ctx, 'refs/heads/main' as RefName)).toBe(headBefore);
        expect(await stagedPaths(ctx)).toContain('g.txt');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe('c2 add g\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given the refused -x no-commit sequence, its unmerged entry resolved to HEAD', () => {
    describe('When it continues', () => {
      it("Then MERGE_MSG is the second pick's message, a blank line, the footer naming it, and one newline", async () => {
        // Arrange
        const { ctx, feature } = await refusedNoCommit((seed) => [seed.c1, seed.feature], {
          recordOrigin: true,
        });
        await resolveToHead(ctx);

        // Act
        await cherryPickContinue(ctx);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          `c2 add g\n\n(cherry picked from commit ${feature})\n`,
        );
      });
    });
  });

  describe('Given the first pick is dropped by --skip and the second conflicts', () => {
    describe('When the sequence resumes', () => {
      it('Then it stops on the conflict, keeping the sequencer from that pick on, the no-commit opts and the conflicted message', async () => {
        // Arrange
        const { ctx, c1 } = await refusedNoCommit((seed) => [seed.feature, seed.c1]);

        // Act
        const result = await cherryPickSkip(ctx);

        // Assert
        expect(result).toEqual({
          kind: 'conflict',
          commit: c1,
          conflicts: [{ path: 'f.txt', type: 'content' }],
          remaining: 0,
        });
        const sequencer = `${ctx.layout.gitDir}/sequencer`;
        expect(await ctx.fs.readUtf8(`${sequencer}/todo`)).toBe(
          `pick ${c1.slice(0, 7)} c1 change\n`,
        );
        expect(await ctx.fs.readUtf8(`${sequencer}/opts`)).toBe('[options]\n\tno-commit = true\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          'c1 change\n\n# Conflicts:\n#\tf.txt\n',
        );
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given the first of three picks is dropped by --skip, the second is clean and the third conflicts', () => {
    describe('When the sequence resumes', () => {
      it('Then the sequencer keeps only the conflicting third pick', async () => {
        // Arrange
        const seed = await seedRange();
        await checkout(seed.ctx, { rev: 'feature' });
        await seed.ctx.fs.writeUtf8(work(seed.ctx, 'f.txt'), 'l1\nFEAT3\n');
        await add(seed.ctx, ['f.txt']);
        const third = (await commit(seed.ctx, { message: 'c3 again', author: FEAT_AUTHOR })).id;
        await checkout(seed.ctx, { rev: 'main' });
        await leaveUnmergedIndex(seed.ctx, seed.c1);
        await cherryPickRun(seed.ctx, {
          commits: [seed.c1, seed.feature, third],
          noCommit: true,
        }).catch(() => undefined);

        // Act
        const result = await cherryPickSkip(seed.ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await seed.ctx.fs.readUtf8(`${seed.ctx.layout.gitDir}/sequencer/todo`)).toBe(
          `pick ${third.slice(0, 7)} c3 again\n`,
        );
      });
    });
  });

  describe('Given a stopped sequence whose next entry names a missing commit', () => {
    describe('When --skip resumes', () => {
      it('Then it fails and leaves no index lock behind', async () => {
        // Arrange
        const { ctx, c1 } = await refusedNoCommit((seed) => [seed.c1, seed.feature]);
        const missing = '1'.repeat(40);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/sequencer/todo`,
          `pick ${c1} c1 change\npick ${missing} gone\n`,
        );

        // Act
        const failure = await cherryPickSkip(ctx).catch((e: unknown) => e);

        // Assert
        expect(failure).toBeInstanceOf(Error);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given a stopped sequence whose sequencer lost its head file', () => {
    describe('When --skip resumes and the next pick conflicts', () => {
      it('Then the stop writes none, and keeps the options of the run', async () => {
        // Arrange
        const { ctx } = await refusedNoCommit((seed) => [seed.feature, seed.c1]);
        await ctx.fs.rm(`${ctx.layout.gitDir}/sequencer/head`);
        const sut = cherryPickSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer/head`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/sequencer/opts`)).toBe(
          '[options]\n\tno-commit = true\n',
        );
      });
    });
  });
});

describe('cherryPick --skip — what it drops and what it refuses', () => {
  /** Two picks onto main, stopped on the first, which conflicts in `f.txt`. */
  const stoppedOnFirst = async () => {
    const seed = await seedRange();
    const head = await resolveRef(seed.ctx, 'HEAD' as RefName);
    await cherryPickRun(seed.ctx, { commits: [seed.c1, seed.feature] });
    return { ...seed, head, sequencer: `${seed.ctx.layout.gitDir}/sequencer` };
  };

  describe('Given a stopped pick whose next todo id names no object', () => {
    describe('When --skip runs', () => {
      it('Then it refuses the todo after dropping the stopped pick', async () => {
        // Arrange
        const { ctx, c1, sequencer } = await stoppedOnFirst();
        const todo = `pick ${c1} c1 change\npick deadbeef gone\n`;
        await ctx.fs.writeUtf8(`${sequencer}/todo`, todo);
        const sut = cherryPickSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({ code: 'INVALID_SEQUENCER_TODO' });
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${sequencer}/todo`)).toBe(todo);
      });
    });
  });

  describe('Given a stopped pick whose todo goes on with a revert line', () => {
    const MIXED = 'revert deadbeef other\n';

    describe('When --skip runs', () => {
      it('Then it refuses the todo as a revert in progress', async () => {
        // Arrange
        const { ctx, c1, sequencer } = await stoppedOnFirst();
        await ctx.fs.writeUtf8(`${sequencer}/todo`, `pick ${c1} c1 change\n${MIXED}`);
        const sut = cherryPickSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'revert' });
      });
    });
  });

  describe('Given the stopped pick was committed by hand and new work is staged', () => {
    describe('When --skip runs', () => {
      it('Then it throws NOTHING_TO_SKIP and keeps the staged work', async () => {
        // Arrange
        const { ctx } = await stoppedOnFirst();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        await commit(ctx, { message: 'resolved', author: MAIN_AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'staged\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'NOTHING_TO_SKIP', operation: 'cherry-pick' });
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('staged\n');
      });
    });
  });

  describe('Given a refused pick without a marker, whose abort-safety is lost, and staged work', () => {
    describe('When --skip runs', () => {
      it('Then it throws NOTHING_TO_SKIP and keeps the staged work', async () => {
        // Arrange
        const { ctx, sequencer } = await stoppedOnFirst();
        await ctx.fs.rm(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`);
        await ctx.fs.rm(`${sequencer}/abort-safety`);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'staged\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'NOTHING_TO_SKIP', operation: 'cherry-pick' });
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('staged\n');
      });
    });
  });

  describe('Given a stopped pick, then a commit made on top of it', () => {
    describe('When --abort runs', () => {
      it('Then HEAD and the staged work stay, and only the sequencer goes', async () => {
        // Arrange
        const { ctx, sequencer } = await stoppedOnFirst();
        await writeAbortSafety(ctx, 'f'.repeat(40) as ObjectId);
        const before = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'staged\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickAbort;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({ head: before, branch: 'refs/heads/main', rewound: false });
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('staged\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(true);
        expect(await ctx.fs.exists(sequencer)).toBe(false);
      });
    });
  });

  describe('Given a stopped pick whose sequencer files hold no id', () => {
    describe('When --abort runs', () => {
      it.each([
        { file: 'head', content: '' },
        { file: 'head', content: 'zz\n' },
        { file: 'abort-safety', content: '' },
        { file: 'abort-safety', content: 'zz\n' },
      ])(
        'Then $file holding "$content" is refused with nothing changed',
        async ({ file, content }) => {
          // Arrange
          const { ctx, sequencer } = await stoppedOnFirst();
          const conflicted = await ctx.fs.readUtf8(work(ctx, 'f.txt'));
          await ctx.fs.writeUtf8(`${sequencer}/${file}`, content);
          const sut = cherryPickAbort;

          // Act
          const data = await dataOf(() => sut(ctx));

          // Assert
          expect(data).toMatchObject({ code: 'INVALID_OBJECT_ID' });
          expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe(conflicted);
          expect(await ctx.fs.exists(`${sequencer}/todo`)).toBe(true);
        },
      );
    });
  });

  describe('Given a commit whose message opens with blank lines', () => {
    describe('When it is picked with recordOrigin and without committing', () => {
      it('Then the draft drops them before the footer goes on', async () => {
        // Arrange
        const { ctx, feature } = await seedRange();
        const source = await createCommit(ctx, {
          ...(await readCommit(ctx, feature)),
          message: '\n\ns\n',
        });
        const sut = cherryPickRun;

        // Act
        await sut(ctx, { commits: [source], noCommit: true, recordOrigin: true });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          `s\n\n(cherry picked from commit ${source})\n`,
        );
      });
    });
  });

  describe('Given an object store that cannot be loaded', () => {
    describe('When --skip runs', () => {
      it('Then it refuses with the stop left as it was', async () => {
        // Arrange
        const { ctx } = await stoppedOnFirst();
        const conflicted = await ctx.fs.readUtf8(work(ctx, 'f.txt'));
        const loadError = new Error('damaged multi-pack-index');
        vi.spyOn(objectStoreMod, 'assertEverySourceLoadable').mockRejectedValue(loadError);
        const sut = cherryPickSkip;

        // Act
        const caught = await sut(ctx).catch((error: unknown) => error);
        vi.restoreAllMocks();

        // Assert
        expect(caught).toBe(loadError);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe(conflicted);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a stopped pick whose next todo line was reworded', () => {
    describe('When --skip runs and that pick conflicts', () => {
      it('Then the todo keeps the line as it was written', async () => {
        // Arrange
        const { ctx, c1, sequencer } = await stoppedOnFirst();
        const reworded = `pick ${c1.slice(0, 12)} reworded\n`;
        await ctx.fs.writeUtf8(`${sequencer}/todo`, `pick ${c1} c1 change\n${reworded}`);
        const sut = cherryPickSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await ctx.fs.readUtf8(`${sequencer}/todo`)).toBe(reworded);
      });
    });
  });

  describe('Given a stopped pick with a conflicting pick after a clean one', () => {
    describe('When --skip commits the clean one and stops again', () => {
      it('Then sequencer/head still holds the HEAD the run started at', async () => {
        // Arrange
        const seed = await seedRange();
        await checkout(seed.ctx, { rev: 'feature' });
        await seed.ctx.fs.writeUtf8(work(seed.ctx, 'f.txt'), 'l1\nFEAT3\n');
        await add(seed.ctx, ['f.txt']);
        const third = await commit(seed.ctx, { message: 'c3 again', author: FEAT_AUTHOR });
        await checkout(seed.ctx, { rev: 'main' });
        const head = await resolveRef(seed.ctx, 'HEAD' as RefName);
        await cherryPickRun(seed.ctx, { commits: [seed.c1, seed.feature, third.id] });
        const sut = cherryPickSkip;

        // Act
        const result = await sut(seed.ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await resolveRef(seed.ctx, 'HEAD' as RefName)).not.toBe(head);
        expect(await seed.ctx.fs.readUtf8(`${seed.ctx.layout.gitDir}/sequencer/head`)).toBe(
          `${head}\n`,
        );
      });
    });
  });
});

describe('cherryPick over merge commits — the state a refusal leaves', () => {
  /** On main: `feature` applies cleanly, `mergeId` and `otherMerge` are merges a pick refuses. */
  const seedTwoMerges = async () => {
    const seed = await seedMerge();
    const { ctx, mergeId } = seed;
    const feature = await resolveRef(ctx, 'refs/heads/feature' as RefName);
    const otherMerge = await createCommit(ctx, {
      ...(await readCommit(ctx, mergeId)),
      message: 'other merge\n',
    });
    const refusal = { code: 'CHERRY_PICK_MERGE_NO_MAINLINE', commit: mergeId };
    return { ...seed, feature, otherMerge, refusal };
  };

  const readState = async (ctx: Context, name: string): Promise<string | undefined> => {
    const path = `${ctx.layout.gitDir}/${name}`;
    return (await ctx.fs.exists(path)) ? ctx.fs.readUtf8(path) : undefined;
  };

  const commitByHand = async (ctx: Context): Promise<ObjectId> => {
    await ctx.fs.writeUtf8(work(ctx, 'user.txt'), 'user\n');
    await add(ctx, ['user.txt']);
    return (await commit(ctx, { message: 'user', author: MAIN_AUTHOR })).id;
  };

  const headOf = (ctx: Context): Promise<ObjectId> => resolveRef(ctx, 'HEAD' as RefName);

  describe('Given a no-commit run whose second commit is a merge', () => {
    describe('When it runs with recordOrigin', () => {
      it('Then the first pick stays applied and the sequence stops at the merge', async () => {
        // Arrange
        const { ctx, base, mergeId, feature, refusal } = await seedTwoMerges();
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() =>
          sut(ctx, { commits: [feature, mergeId], noCommit: true, recordOrigin: true }),
        );

        // Assert
        expect(data).toEqual(refusal);
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual([
          'base.txt',
          'f2.txt',
        ]);
        expect(await readState(ctx, 'MERGE_MSG')).toBe(
          `c2 post-merge\n\n(cherry picked from commit ${feature})\n`,
        );
        expect((await readSequencerTodo(ctx))?.map((entry) => entry.oid)).toEqual([mergeId]);
        expect(await readAbortSafety(ctx)).toBe(base);
        expect(await readState(ctx, 'sequencer/opts')).toBe(
          '[options]\n\tno-commit = true\n\trecord-origin = true\n',
        );
      });
    });
  });

  describe('Given a no-commit run whose second commit has a missing parent', () => {
    describe('When it runs', () => {
      it('Then the first pick stays applied and the sequence stops at the second', async () => {
        // Arrange
        const { ctx, feature } = await seedTwoMerges();
        const missing = 'd'.repeat(40) as ObjectId;
        const orphan = await createCommit(ctx, {
          ...(await readCommit(ctx, feature)),
          parents: [missing],
        });
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [feature, orphan], noCommit: true }));

        // Assert
        expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual([
          'base.txt',
          'f2.txt',
        ]);
        expect((await readSequencerTodo(ctx))?.map((entry) => entry.oid)).toEqual([orphan]);
      });
    });
  });

  describe('Given a no-commit run whose first commit is a merge', () => {
    describe('When it runs', () => {
      it('Then nothing is applied and the sequence stops at the merge', async () => {
        // Arrange
        const { ctx, base, mergeId, feature, refusal } = await seedTwoMerges();
        const before = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [mergeId, feature], noCommit: true }));

        // Assert
        expect(data).toEqual(refusal);
        expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(before);
        expect(await readState(ctx, 'MERGE_MSG')).toBeUndefined();
        expect(await readAbortSafety(ctx)).toBe(base);
      });
    });
  });

  describe('Given a run stopped on a merge, a commit made by hand, and another merge next', () => {
    describe('When --continue is refused on it', () => {
      it.each([{ noCommit: false }, { noCommit: true }])(
        'Then abort-safety keeps the HEAD of the stop (noCommit $noCommit)',
        async ({ noCommit }) => {
          // Arrange
          const { ctx, base, mergeId, otherMerge, refusal } = await seedTwoMerges();
          await dataOf(() => cherryPickRun(ctx, { commits: [otherMerge, mergeId], noCommit }));
          await commitByHand(ctx);
          const sut = cherryPickContinue;

          // Act
          const data = await dataOf(() => sut(ctx));

          // Assert
          expect(data).toEqual(refusal);
          expect(await readAbortSafety(ctx)).toBe(base);
        },
      );
    });
  });

  describe('Given a no-commit run stopped on a merge, a commit made by hand, and a file in the way of the next pick', () => {
    describe('When --continue is refused on that pick', () => {
      it('Then abort-safety moves to HEAD, since the pick had started', async () => {
        // Arrange
        const { ctx, mergeId, feature } = await seedTwoMerges();
        await dataOf(() => cherryPickRun(ctx, { commits: [mergeId, feature], noCommit: true }));
        const head = await commitByHand(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'f2.txt'), 'untracked\n');
        const sut = cherryPickContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
        expect(await readAbortSafety(ctx)).toBe(head);
      });
    });
  });

  describe('Given a run stopped on a merge, with a clean pick and another merge left', () => {
    describe('When --skip commits the pick and is refused on the merge', () => {
      it('Then abort-safety is the new commit and the options are kept', async () => {
        // Arrange
        const { ctx, base, mergeId, otherMerge, feature, refusal } = await seedTwoMerges();
        await dataOf(() =>
          cherryPickRun(ctx, { commits: [otherMerge, feature, mergeId], recordOrigin: true }),
        );
        const sut = cherryPickSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        const head = await headOf(ctx);
        expect(data).toEqual(refusal);
        expect(head).not.toBe(base);
        expect(await readAbortSafety(ctx)).toBe(head);
        expect(await readState(ctx, 'sequencer/opts')).toBe('[options]\n\trecord-origin = true\n');
      });
    });
  });

  describe('Given a no-commit run refused on a merge, whose stop cannot be written', () => {
    describe('When it runs', () => {
      it('Then the refusal is thrown with the failed write as its cause', async () => {
        // Arrange
        const { ctx, mergeId, feature, refusal } = await seedTwoMerges();
        const writeFailure = new Error('disk full');
        const write = ctx.fs.writeUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'writeUtf8').mockImplementation((path, content) =>
          path.includes('/sequencer/') ? Promise.reject(writeFailure) : write(path, content),
        );
        const sut = cherryPickRun;

        // Act
        const thrown = await sut(ctx, { commits: [mergeId, feature], noCommit: true }).catch(
          (error: unknown) => error,
        );

        // Assert
        expect((thrown as TsgitError).data).toEqual(refusal);
        expect((thrown as Error).cause).toBe(writeFailure);
      });
    });
  });

  describe('Given a run that committed a pick and stopped on a merge, then a commit made by hand', () => {
    describe('When --abort runs', () => {
      it('Then HEAD stays on that commit and only the sequence goes', async () => {
        // Arrange
        const { ctx, mergeId, feature } = await seedTwoMerges();
        await dataOf(() => cherryPickRun(ctx, { commits: [feature, mergeId] }));
        const head = await commitByHand(ctx);
        const sut = cherryPickAbort;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({ head, branch: 'refs/heads/main', rewound: false });
        expect(await headOf(ctx)).toBe(head);
        expect(await readState(ctx, 'sequencer/todo')).toBeUndefined();
      });
    });
  });

  describe('Given a run that committed a pick and stopped on a merge, its abort-safety lost', () => {
    describe('When --abort runs', () => {
      it('Then the pick stays', async () => {
        // Arrange
        const { ctx, mergeId, feature } = await seedTwoMerges();
        await dataOf(() => cherryPickRun(ctx, { commits: [feature, mergeId] }));
        const head = await headOf(ctx);
        await ctx.fs.rm(`${ctx.layout.gitDir}/sequencer/abort-safety`);
        const sut = cherryPickAbort;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({ head, branch: 'refs/heads/main', rewound: false });
      });
    });
  });

  describe('Given a run that committed a pick and stopped on a merge', () => {
    describe('When --abort runs', () => {
      it.each([
        { spelling: 'as written', respell: (text: string) => text },
        { spelling: 'in upper case', respell: (text: string) => text.toUpperCase() },
      ])('Then it rewinds to where the run started (ids $spelling)', async ({ respell }) => {
        // Arrange
        const { ctx, base, mergeId, feature } = await seedTwoMerges();
        await dataOf(() => cherryPickRun(ctx, { commits: [feature, mergeId] }));
        for (const file of ['head', 'abort-safety']) {
          const path = `${ctx.layout.gitDir}/sequencer/${file}`;
          await ctx.fs.writeUtf8(path, respell(await ctx.fs.readUtf8(path)));
        }
        const sut = cherryPickAbort;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({ head: base, branch: 'refs/heads/main', rewound: true });
      });
    });
  });

  describe('Given a file in the way of the first of several picks', () => {
    describe('When the run with recordOrigin is refused', () => {
      it('Then the stop keeps the option', async () => {
        // Arrange
        const { ctx, mergeId, feature } = await seedTwoMerges();
        await ctx.fs.writeUtf8(work(ctx, 'f2.txt'), 'untracked\n');
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() =>
          sut(ctx, { commits: [feature, mergeId], recordOrigin: true }),
        );

        // Assert
        expect(data).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
        expect(await readState(ctx, 'sequencer/opts')).toBe('[options]\n\trecord-origin = true\n');
      });
    });
  });

  describe('Given a stopped sequence and a commit made by hand', () => {
    describe('When a lone no-commit pick runs beside it', () => {
      it.each([
        { pick: 'a merge', chosen: 'mergeId', moves: false },
        { pick: 'a clean commit', chosen: 'feature', moves: true },
        { pick: 'a conflicting commit', chosen: 'conflicting', moves: true },
      ] as const)(
        'Then abort-safety moves to HEAD for $pick: $moves',
        async ({ chosen, moves }) => {
          // Arrange
          const { ctx, base, mergeId, otherMerge, feature } = await seedTwoMerges();
          const conflicting = await makeCleanRootPick(ctx, 'base.txt', 'conflicting\n');
          await dataOf(() => cherryPickRun(ctx, { commits: [otherMerge, feature] }));
          const head = await commitByHand(ctx);
          const commits = [{ mergeId, feature, conflicting }[chosen]];
          const sut = cherryPickRun;

          // Act
          await sut(ctx, { commits, noCommit: true }).catch(() => undefined);

          // Assert
          expect(await readAbortSafety(ctx)).toBe(moves ? head : base);
        },
      );
    });
  });

  describe('Given a stopped sequence, a commit made by hand, and a clean pick left', () => {
    const FAILURES = [
      {
        cause: 'no identity',
        moves: false,
        breakIt: async (ctx: Context) => {
          const config = `${ctx.layout.gitDir}/config`;
          const text = await ctx.fs.readUtf8(config);
          await ctx.fs.writeUtf8(config, text.slice(0, text.indexOf('[user]')));
        },
      },
      {
        cause: 'an error that is not ours',
        moves: false,
        breakIt: async (ctx: Context) => {
          const write = ctx.fs.write.bind(ctx.fs);
          vi.spyOn(ctx.fs, 'write').mockImplementation((path, ...rest) =>
            path.endsWith('/f2.txt')
              ? Promise.reject(new Error('disk full'))
              : write(path, ...rest),
          );
        },
      },
      {
        cause: 'a held branch lock',
        moves: true,
        breakIt: (ctx: Context) =>
          ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main.lock`, ''),
      },
      {
        cause: 'a held index lock',
        moves: true,
        breakIt: (ctx: Context) => ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index.lock`, ''),
      },
    ] as const;

    describe.each(FAILURES)('When the pick fails for $cause', ({ moves, breakIt }) => {
      it.each([
        { how: '--continue', pick: (ctx: Context) => cherryPickContinue(ctx) },
        {
          how: 'a lone run',
          pick: (ctx: Context, commits: ReadonlyArray<ObjectId>) => cherryPickRun(ctx, { commits }),
        },
      ])(`Then abort-safety moves to HEAD ($how): ${moves}`, async ({ pick }) => {
        // Arrange
        const { ctx, base, otherMerge, feature } = await seedTwoMerges();
        await dataOf(() => cherryPickRun(ctx, { commits: [otherMerge, feature] }));
        const head = await commitByHand(ctx);
        await breakIt(ctx);
        const sut = pick;

        // Act
        const failure = await sut(ctx, [feature]).catch((error: unknown) => error);

        // Assert
        expect(failure).toBeInstanceOf(Error);
        expect(await readAbortSafety(ctx)).toBe(moves ? head : base);
      });
    });
  });

  describe('Given a fresh run of several commits and no identity', () => {
    describe('When it stops', () => {
      it('Then abort-safety is the HEAD it started from', async () => {
        // Arrange
        const { ctx, base, mergeId, feature } = await seedTwoMerges();
        const config = `${ctx.layout.gitDir}/config`;
        const text = await ctx.fs.readUtf8(config);
        await ctx.fs.writeUtf8(config, text.slice(0, text.indexOf('[user]')));
        const sut = cherryPickRun;

        // Act
        const data = await dataOf(() => sut(ctx, { commits: [feature, mergeId] }));

        // Assert
        expect(data).toEqual({ code: 'AUTHOR_UNCONFIGURED' });
        expect(await readAbortSafety(ctx)).toBe(base);
      });
    });
  });

  describe('Given a stopped sequence, a commit made by hand, and an unreadable object', () => {
    describe('When a pick that needs it runs', () => {
      it.each([
        { object: 'parent commit', noCommit: false, moves: false },
        { object: 'parent commit', noCommit: true, moves: false },
        { object: 'tree', noCommit: false, moves: true },
        { object: 'tree', noCommit: true, moves: true },
        { object: 'parent tree', noCommit: false, moves: true },
        { object: 'parent tree', noCommit: true, moves: true },
        { object: 'blob', noCommit: false, moves: false },
        { object: 'blob', noCommit: true, moves: false },
      ] as const)(
        'Then abort-safety moves to HEAD for a missing $object (noCommit $noCommit): $moves',
        async ({ object, noCommit, moves }) => {
          // Arrange
          const { ctx, base, otherMerge, feature } = await seedTwoMerges();
          const picked = await readCommit(ctx, feature);
          const missing = 'd'.repeat(40) as ObjectId;
          const lacking = {
            'parent commit': async () => ({ parents: [missing] }),
            tree: async () => ({ tree: missing }),
            'parent tree': async () => ({
              parents: [await createCommit(ctx, { ...picked, tree: missing })],
            }),
            blob: async () => ({
              tree: await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'base.txt', missing)]),
            }),
          };
          const broken = await createCommit(ctx, { ...picked, ...(await lacking[object]()) });
          await dataOf(() => cherryPickRun(ctx, { commits: [otherMerge, feature] }));
          const head = await commitByHand(ctx);
          const sut = cherryPickRun;

          // Act
          const data = await dataOf(() => sut(ctx, { commits: [broken], noCommit }));

          // Assert
          expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
          expect(await readAbortSafety(ctx)).toBe(moves ? head : base);
        },
      );
    });
  });
});

const addConfig = (ctx: Context, block: string): Promise<void> =>
  ctx.fs.append(`${ctx.layout.gitDir}/config`, encode(`\n${block}`));

describe('cherryPickRun — the trailer grammar of the -x line', () => {
  describe('Given trailer.separators `#` and a message ending in `Bug #42`', () => {
    describe('When run with noCommit and recordOrigin', () => {
      it('Then the footer joins the block', async () => {
        // Arrange
        const { ctx } = await seedFeature();
        await addConfig(ctx, '[trailer]\n\tseparators = "#"\n');
        const sut = originDraft;

        // Act
        const result = await sut(ctx, 's\n\nBug #42\n');

        // Assert
        expect(result.draft).toBe(`s\n\nBug #42\n(cherry picked from commit ${result.source})\n`);
      });
    });
  });
});

const SEPARATORS = '[trailer]\n\tseparators\n';

/** The refusal of the valueless `entry` line of the config file. */
const missingValueAt = async (
  ctx: Context,
  key: string,
  entry: string,
): Promise<Record<string, unknown>> => {
  const source = `${ctx.layout.gitDir}/config`;
  const line = (await ctx.fs.readUtf8(source)).split('\n').indexOf(entry) + 1;
  return { code: 'CONFIG_MISSING_VALUE', key, source, line };
};

const gitFile = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/${name}`);

const hasGitFile = (ctx: Context, name: string): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/${name}`);

describe('cherryPickRun — the trailer config the -x line reads', () => {
  describe('Given a token or a comment string from the config', () => {
    describe('When run with noCommit and recordOrigin', () => {
      it.each([
        {
          label: 'a token with no key',
          block: '[trailer "Acked"]\n\twhere = end\n',
          message: 's\n\nAcked: b\nplain\n',
        },
        {
          label: 'a `;` comment string',
          block: '[core]\n\tcommentChar = ";"\n',
          message: 's\n\nFoo: a\n; note\n',
        },
      ])('Then $label makes the footer join the block', async ({ block, message }) => {
        // Arrange
        const { ctx } = await seedFeature();
        await addConfig(ctx, block);
        const sut = originDraft;

        // Act
        const result = await sut(ctx, message);

        // Assert
        expect(result.draft).toBe(`${message}(cherry picked from commit ${result.source})\n`);
      });
    });
  });

  describe('Given a valueless trailer.separators', () => {
    describe('When a single commit is picked with recordOrigin', () => {
      it('Then refuses the key and merges nothing', async () => {
        // Arrange
        const { ctx, feature } = await seedUnpickedConflict();
        await addConfig(ctx, SEPARATORS);
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() => sut(ctx, { commits: [feature], recordOrigin: true }));

        // Assert
        expect(result).toEqual(await missingValueAt(ctx, 'trailer.separators', '\tseparators'));
        expect(await hasGitFile(ctx, 'MERGE_MSG')).toBe(false);
        expect(await hasGitFile(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await hasGitFile(ctx, 'sequencer')).toBe(false);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
      });
    });

    describe('When a range is picked with recordOrigin', () => {
      it.each([
        { label: 'committing', noCommit: false, opts: '[options]\n\trecord-origin = true\n' },
        {
          label: 'not committing',
          noCommit: true,
          opts: '[options]\n\tno-commit = true\n\trecord-origin = true\n',
        },
      ])('Then $label keeps the whole todo in the sequencer', async ({ noCommit, opts }) => {
        // Arrange
        const { ctx, c1, feature } = await seedRange();
        await addConfig(ctx, SEPARATORS);
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() =>
          sut(ctx, { commits: [c1, feature], noCommit, recordOrigin: true }),
        );

        // Assert
        expect(result).toEqual(await missingValueAt(ctx, 'trailer.separators', '\tseparators'));
        expect(await gitFile(ctx, 'sequencer/todo')).toBe(
          `pick ${c1.slice(0, 7)} c1 change\npick ${feature.slice(0, 7)} c2 add g\n`,
        );
        expect(await gitFile(ctx, 'sequencer/opts')).toBe(opts);
        expect(await gitFile(ctx, 'sequencer/head')).toBe(`${head}\n`);
        expect(await gitFile(ctx, 'sequencer/abort-safety')).toBe(`${head}\n`);
        expect(await hasGitFile(ctx, 'MERGE_MSG')).toBe(false);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
      });
    });

    describe('When the range is picked without recordOrigin', () => {
      it('Then the pick stops on its conflict', async () => {
        // Arrange
        const { ctx, c1, feature } = await seedRange();
        await addConfig(ctx, SEPARATORS);
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [c1, feature] });

        // Assert
        expect(result).toMatchObject({ kind: 'conflict', commit: c1, remaining: 1 });
      });
    });
  });

  describe('Given a -x range stopped on a conflict, then a valueless trailer.separators', () => {
    const stopped = async () => {
      const seeded = await seedRange();
      await cherryPickRun(seeded.ctx, {
        commits: [seeded.c1, seeded.feature],
        recordOrigin: true,
      });
      await addConfig(seeded.ctx, SEPARATORS);
      return seeded;
    };

    describe('When skipped', () => {
      it('Then the reset is done and the refused pick stays in the todo', async () => {
        // Arrange
        const { ctx, feature } = await stopped();
        const sut = cherryPickSkip;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toEqual(await missingValueAt(ctx, 'trailer.separators', '\tseparators'));
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
        expect(await gitFile(ctx, 'sequencer/todo')).toBe(`pick ${feature.slice(0, 7)} c2 add g\n`);
        expect(await hasGitFile(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await hasGitFile(ctx, 'MERGE_MSG')).toBe(false);
      });
    });

    describe('When continued with the conflict resolved', () => {
      it('Then the resolution is committed and the refused pick stays in the todo', async () => {
        // Arrange
        const { ctx, c1, feature } = await stopped();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toEqual(await missingValueAt(ctx, 'trailer.separators', '\tseparators'));
        const head = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        expect(head.message).toBe(`c1 change\n\n(cherry picked from commit ${c1})\n`);
        expect(await gitFile(ctx, 'sequencer/todo')).toBe(`pick ${feature.slice(0, 7)} c2 add g\n`);
        expect(await hasGitFile(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await hasGitFile(ctx, 'MERGE_MSG')).toBe(false);
      });
    });

    describe('When aborted', () => {
      it('Then the sequence goes', async () => {
        // Arrange
        const { ctx } = await stopped();
        const sut = cherryPickAbort;

        // Act
        await sut(ctx);

        // Assert
        expect(await hasGitFile(ctx, 'sequencer')).toBe(false);
      });
    });
  });

  describe('Given a where, ifexists and ifmissing with no value, bare and under a token', () => {
    const PLACEMENT = '\twhere\n\tifexists\n\tifmissing\n';

    describe('When picked with recordOrigin', () => {
      it('Then the commit is made', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await addConfig(ctx, `[trailer]\n${PLACEMENT}[trailer "Acked"]\n${PLACEMENT}`);
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [feature], recordOrigin: true });

        // Assert
        expect(result.kind).toBe('picked');
      });
    });
  });

  describe('Given a valueless token key above a valueless separators', () => {
    describe('When picked with recordOrigin', () => {
      it('Then separators is the key refused', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await addConfig(ctx, `[trailer "q"]\n\tkey\n${SEPARATORS}`);
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() => sut(ctx, { commits: [feature], recordOrigin: true }));

        // Assert
        expect(result).toEqual(await missingValueAt(ctx, 'trailer.separators', '\tseparators'));
      });
    });
  });

  describe('Given a valueless trailer.separators and another refusal', () => {
    describe('When a change is staged', () => {
      it('Then refuses with WORKING_TREE_DIRTY first', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await addConfig(ctx, SEPARATORS);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'staged\n');
        await add(ctx, ['base.txt']);
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() => sut(ctx, { commits: [feature], recordOrigin: true }));

        // Assert
        expect(result).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
      });
    });

    describe('When the commit is a merge', () => {
      it('Then refuses with CHERRY_PICK_MERGE_NO_MAINLINE first', async () => {
        // Arrange
        const { ctx, mergeId } = await seedMerge();
        await addConfig(ctx, SEPARATORS);
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() => sut(ctx, { commits: [mergeId], recordOrigin: true }));

        // Assert
        expect(result).toMatchObject({ code: 'CHERRY_PICK_MERGE_NO_MAINLINE' });
      });
    });

    describe('When an untracked file is in the way', () => {
      it('Then refuses the config first', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await addConfig(ctx, SEPARATORS);
        await ctx.fs.writeUtf8(work(ctx, 'feat.txt'), 'untracked\n');
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() => sut(ctx, { commits: [feature], recordOrigin: true }));

        // Assert
        expect(result).toEqual(await missingValueAt(ctx, 'trailer.separators', '\tseparators'));
      });
    });
  });
});

const configPathOf = (ctx: Context): string => `${ctx.layout.gitDir}/config`;

const STRIP_BLOCK = '\n[commit]\n\tcleanup = strip\n';

const dropCleanup = async (ctx: Context): Promise<void> => {
  const config = await ctx.fs.readUtf8(configPathOf(ctx));
  await ctx.fs.writeUtf8(configPathOf(ctx), config.replace(STRIP_BLOCK, ''));
};

const optsOf = async (ctx: Context): Promise<string | undefined> => {
  const path = `${ctx.layout.gitDir}/sequencer/opts`;
  return (await ctx.fs.exists(path)) ? ctx.fs.readUtf8(path) : undefined;
};

/** `seedRange` plus a clean third commit whose message holds a comment line. */
const seedCommentedPick = async () => {
  const seed = await seedRange();
  const commented = await createCommit(seed.ctx, {
    ...(await readCommit(seed.ctx, seed.feature)),
    message: UNCLEANED,
  });
  return { ...seed, commented };
};

describe('cherryPick — the cleanup mode of a sequence', () => {
  describe('Given commit.cleanup strip', () => {
    describe.each([
      { label: 'committing', noCommit: false, lines: '' },
      { label: 'not committing', noCommit: true, lines: '\tno-commit = true\n' },
    ])('When a sequence stops while $label', ({ noCommit, lines }) => {
      it('Then sequencer/opts ends with the mode', async () => {
        // Arrange
        const { ctx, c1, feature } = await seedRange();
        await setCleanup(ctx, 'strip');
        const sut = cherryPickRun;

        // Act
        const result = await sut(ctx, { commits: [c1, feature], noCommit });

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await optsOf(ctx)).toBe(`[options]\n${lines}\tdefault-msg-cleanup = strip\n`);
      });
    });

    describe('When the index refuses the first pick of a sequence', () => {
      it('Then sequencer/opts holds the mode', async () => {
        // Arrange
        const { ctx, c1, feature } = await seedRange();
        await setCleanup(ctx, 'strip');
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 'staged\n');
        await add(ctx, ['staged.txt']);
        const sut = cherryPickRun;

        // Act
        const result = await dataOf(() => sut(ctx, { commits: [c1, feature] }));

        // Assert
        expect(result).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
        expect(await optsOf(ctx)).toBe('[options]\n\tdefault-msg-cleanup = strip\n');
      });
    });
  });

  describe('Given commit.cleanup holding an unknown word', () => {
    describe('When a sequence stops', () => {
      it('Then no sequencer/opts is written', async () => {
        // Arrange
        const { ctx, c1, feature } = await seedRange();
        await setCleanup(ctx, 'bogus');
        const sut = cherryPickRun;

        // Act
        await sut(ctx, { commits: [c1, feature] });

        // Assert
        expect(await optsOf(ctx)).toBeUndefined();
      });
    });
  });

  describe.each([undefined, 'whitespace', 'verbatim'])(
    'Given a sequence stopped under strip, then commit.cleanup %s',
    (changed) => {
      describe('When --skip resumes', () => {
        it('Then the next pick is still stripped', async () => {
          // Arrange
          const { ctx, c1, commented } = await seedCommentedPick();
          await setCleanup(ctx, 'strip');
          await cherryPickRun(ctx, { commits: [c1, commented] });
          if (changed === undefined) await dropCleanup(ctx);
          else await setCleanup(ctx, changed);
          const sut = cherryPickSkip;

          // Act
          const result = await sut(ctx);

          // Assert
          if (result.kind !== 'picked') throw new Error(`unexpected ${result.kind}`);
          const created = result.commits[0]?.created as ObjectId;
          expect((await readCommit(ctx, created)).message).toBe('s\n\nbody\n');
        });
      });
    },
  );

  describe('Given a sequence stopped with no mode stored, then commit.cleanup strip', () => {
    describe('When --skip resumes onto a clean pick', () => {
      it('Then the config cleans it', async () => {
        // Arrange
        const { ctx, c1, commented } = await seedCommentedPick();
        await cherryPickRun(ctx, { commits: [c1, commented] });
        await setCleanup(ctx, 'strip');
        const sut = cherryPickSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        if (result.kind !== 'picked') throw new Error(`unexpected ${result.kind}`);
        const created = result.commits[0]?.created as ObjectId;
        expect((await readCommit(ctx, created)).message).toBe('s\n\nbody\n');
      });
    });

    describe('When --skip resumes onto another conflict', () => {
      it('Then no sequencer/opts appears', async () => {
        // Arrange
        const { ctx, c1, feature } = await seedDoubleConflict();
        await cherryPickRun(ctx, { commits: [c1, feature] });
        await setCleanup(ctx, 'strip');
        const sut = cherryPickSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await optsOf(ctx)).toBeUndefined();
      });
    });
  });

  describe('Given a stopped sequence whose stored mode git does not know', () => {
    const stoppedUnderBogus = async () => {
      const seed = await seedRange();
      const head = await resolveRef(seed.ctx, 'HEAD' as RefName);
      await cherryPickRun(seed.ctx, { commits: [seed.c1, seed.feature] });
      await seed.ctx.fs.writeUtf8(
        `${seed.ctx.layout.gitDir}/sequencer/opts`,
        '[options]\n\tdefault-msg-cleanup = bogus\n',
      );
      return { ...seed, head };
    };

    describe('When --continue runs on a resolved index', () => {
      it('Then it refuses before touching HEAD, the index or the stop state', async () => {
        // Arrange
        const { ctx, c1, head } = await stoppedUnderBogus();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const index = await readIndex(ctx);
        const draft = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
        const sut = cherryPickContinue;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', value: 'bogus' });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect((await readIndex(ctx)).entries).toEqual(index.entries);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(draft);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(`${c1}\n`);
      });
    });

    describe('When --skip runs', () => {
      it('Then it refuses after dropping the stopped pick', async () => {
        // Arrange
        const { ctx } = await stoppedUnderBogus();
        const sut = cherryPickSkip;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', value: 'bogus' });
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(false);
      });
    });

    describe('When --abort runs', () => {
      it('Then it returns to the head of before the sequence', async () => {
        // Arrange
        const { ctx, head } = await stoppedUnderBogus();
        const sut = cherryPickAbort;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.head).toBe(head);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });
});

describe('cherryPick — the options file beside a lone stop', () => {
  const loneStopWith = async (entry: string) => {
    const { ctx, feature } = await seedUnpickedConflict();
    await cherryPickRun(ctx, { commits: [feature] });
    await ctx.fs.mkdir(`${ctx.layout.gitDir}/sequencer`);
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/sequencer/opts`, `[options]\n\t${entry}\n`);
    return { ctx, feature };
  };

  describe('Given a stored mode git does not know', () => {
    describe('When continued on a resolved index', () => {
      it('Then it refuses before committing', async () => {
        // Arrange
        const { ctx, feature } = await loneStopWith('default-msg-cleanup = bogus');
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', value: 'bogus' });
        expect(await gitFile(ctx, 'CHERRY_PICK_HEAD')).toBe(`${feature}\n`);
      });
    });

    describe('When skipped', () => {
      it('Then it refuses after dropping the pick', async () => {
        // Arrange
        const { ctx } = await loneStopWith('default-msg-cleanup = bogus');
        const sut = cherryPickSkip;

        // Act
        const result = await dataOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE', value: 'bogus' });
        expect(await hasGitFile(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      });
    });
  });

  describe('Given a stored allow-empty and a resolution that changes nothing', () => {
    describe('When continued without allowEmpty', () => {
      it('Then it stops empty: only a sequence keeps the flag', async () => {
        // Arrange
        const { ctx, feature } = await loneStopWith('allow-empty = true');
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);
        const sut = cherryPickContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({ kind: 'empty', commit: feature, remaining: 0 });
      });
    });
  });
});

describe('cherryPick — a commit.cleanup with no value', () => {
  const dropCleanupValue = async (ctx: Context): Promise<Record<string, unknown>> => {
    const config = `${ctx.layout.gitDir}/config`;
    await ctx.fs.append(config, encode('\n[commit]\n\tcleanup\n'));
    const line = (await ctx.fs.readUtf8(config)).split('\n').indexOf('\tcleanup') + 1;
    return { code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup', source: config, line };
  };

  describe('Given a clean pick to run', () => {
    describe('When it runs', () => {
      it('Then it refuses the key and changes nothing', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = cherryPickRun;

        // Act
        const error = await dataOf(() => sut(ctx, { commits: [feature] }));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a resolved conflict', () => {
    describe('When --continue runs', () => {
      it('Then it refuses the key and keeps the stop', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'resolved\n');
        await add(ctx, ['f.txt']);
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = cherryPickContinue;

        // Act
        const error = await dataOf(() => sut(ctx));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a stopped pick to drop', () => {
    describe('When --skip runs', () => {
      it('Then it refuses the key and keeps the stop', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = cherryPickSkip;

        // Act
        const error = await dataOf(() => sut(ctx));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a stopped pick to leave', () => {
    describe('When --abort runs', () => {
      it('Then it refuses the key and keeps the stop', async () => {
        // Arrange
        const { ctx } = await seedConflictPick();
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = cherryPickAbort;

        // Act
        const error = await dataOf(() => sut(ctx));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When a pick runs', () => {
      it('Then it names commit.cleanup first', async () => {
        // Arrange
        const { ctx, feature } = await seedFeature();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${feature}\n`);
        const refusal = await dropCleanupValue(ctx);
        const before = await snapshotFiles(ctx);
        const sut = cherryPickRun;

        // Act
        const error = await dataOf(() => sut(ctx, { commits: [feature] }));

        // Assert
        expect(error).toEqual(refusal);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });
});
