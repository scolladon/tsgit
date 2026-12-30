import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { conflictMergeMsg } from '../../../../src/application/commands/internal/cherry-pick-state.js';
import {
  stagedChangePaths,
  unstagedChangePaths,
} from '../../../../src/application/commands/internal/clean-work-tree.js';
import { bindRebaseNamespace } from '../../../../src/application/commands/internal/rebase-namespace.js';
import { clearRebaseState } from '../../../../src/application/commands/internal/rebase-state.js';
import {
  type RebaseRunInput,
  rebaseAbort,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../../../src/application/commands/rebase.js';
import { reset } from '../../../../src/application/commands/reset.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { abbreviateObjectId } from '../../../../src/application/primitives/abbreviate-object-id.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { invalidateShallowSet } from '../../../../src/application/primitives/internal/shallow-set.js';
import * as objectStoreMod from '../../../../src/application/primitives/object-store.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { carriedCacheTreeOf } from '../../../../src/domain/git-index/cache-tree-update.js';
import type { HookName } from '../../../../src/domain/hooks/index.js';
import {
  decodeEscapingInvalid,
  encode,
  hexToBytes,
} from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  CommitData,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { FilePath as FilePathFactory } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import { type Context, createContext } from '../../../../src/ports/context.js';
import type { HookRunner } from '../../../../src/ports/hook-runner.js';
import {
  asBareContext,
  failSourceLoad,
  type HookScript,
  type ScriptedHookCall,
  scriptedHookRunner,
  snapshotFiles,
} from './fixtures.js';

const FEAT_AUTHOR: AuthorIdentity = {
  name: 'Feat',
  email: 'feat@y',
  timestamp: 100,
  timezoneOffset: '+0200',
};

const rebaseRewrites = (runner: MemoryHookRunner) =>
  runner.calls.filter((call) => call.name === 'post-rewrite' && call.args[0] === 'rebase');
const amendRewrites = (runner: MemoryHookRunner) =>
  runner.calls.filter((call) => call.name === 'post-rewrite' && call.args[0] === 'amend');
const work = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;
const setUser = (ctx: Context): Promise<void> =>
  ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('\n[user]\n\tname = Ada\n\temail = rb@x\n'));

const readCommit = async (ctx: Context, id: ObjectId): Promise<CommitData> => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('not a commit');
  return obj.data;
};

const writeAddCommit = async (
  ctx: Context,
  name: string,
  body: string,
  message: string,
  author = FEAT_AUTHOR,
): Promise<ObjectId> => {
  await ctx.fs.writeUtf8(work(ctx, name), body);
  await add(ctx, [name]);
  return (await commit(ctx, { message, author })).id;
};

const reflogMessages = async (ctx: Context, ref: string): Promise<ReadonlyArray<string>> => {
  const entries = await readReflog(ctx, ref as RefName);
  return entries.map((e) => e.message).reverse(); // newest first
};

const readMerge = (ctx: Context, name: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/${name}`);

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (err) {
    return (err as TsgitError).data.code;
  }
};

const dataOf = async (
  run: () => Promise<unknown>,
): Promise<{ code: string; operation?: string; paths?: ReadonlyArray<string> }> => {
  try {
    await run();
    throw new Error('expected an error');
  } catch (err) {
    return (err as TsgitError).data as {
      code: string;
      operation?: string;
      paths?: ReadonlyArray<string>;
    };
  }
};

/** main: base; topic off base adds t1, t2; main advances with m1. HEAD on topic. */
const seedDivergent = async (): Promise<{
  ctx: Context;
  mainTip: ObjectId;
  t1Author: AuthorIdentity;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
  await writeAddCommit(ctx, 't2.txt', 't2\n', 't2');
  await checkout(ctx, { rev: 'main' });
  const mainTip = await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, mainTip, t1Author: FEAT_AUTHOR };
};

/** Base `f.txt`, edited by topic and by main; `diff.default.xfuncname` does not compile. */
const seedInvalidHeading = async (): Promise<{
  ctx: Context;
  base: ObjectId;
  topic: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  const base = await writeAddCommit(ctx, 'f.txt', 'l1\nBASE\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const topic = await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't1');
  await checkout(ctx, { rev: 'main' });
  await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('[diff "default"]\n\txfuncname = (\n'));
  invalidateConfigCache(ctx);
  return { ctx, base, topic };
};

const errorDataOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
    return undefined;
  } catch (err) {
    return (err as TsgitError).data;
  }
};

const stopFiles = (ctx: Context, names: ReadonlyArray<string>): Promise<ReadonlyArray<boolean>> =>
  Promise.all(names.map((name) => ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/${name}`)));

describe('rebaseRun', () => {
  describe('Given a topic branch diverged from an advanced main', () => {
    describe('When rebased onto main', () => {
      it('Then it replays each commit single-parent, preserving authors, atop main', async () => {
        // Arrange
        const { ctx, mainTip } = await seedDivergent();

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const t2 = await readCommit(ctx, tip);
        expect(t2.parents.length).toBe(1);
        const t1 = await readCommit(ctx, t2.parents[0] as ObjectId);
        expect(t1.parents[0]).toBe(mainTip);
        expect(t1.author).toEqual(FEAT_AUTHOR);
        expect(t1.committer.name).toBe('Ada');
      });

      it('Then the branch reflog records a single `rebase (finish): … onto <oid>`', async () => {
        // Arrange
        const { ctx, mainTip } = await seedDivergent();

        // Act
        await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        const branch = await reflogMessages(ctx, 'refs/heads/topic');
        expect(branch[0]).toBe(`rebase (finish): refs/heads/topic onto ${mainTip}`);
      });

      it('Then the HEAD reflog records start, one pick per commit, and finish', async () => {
        // Arrange
        const { ctx } = await seedDivergent();

        // Act
        await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head.slice(0, 4)).toEqual([
          'rebase (finish): returning to refs/heads/topic',
          'rebase (pick): t2',
          'rebase (pick): t1',
          'rebase (start): checkout main',
        ]);
      });
    });
  });

  describe('Given a topic already on top of upstream', () => {
    describe('When rebased', () => {
      it('Then it is a no-op with no rebase reflog entries', async () => {
        // Arrange — main = base; topic = base + t1, so onto === merge-base.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const before = await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('up-to-date');
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(before);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head.some((m) => m.startsWith('rebase'))).toBe(false);
      });
    });
  });

  describe('Given a topic that is an ancestor of upstream', () => {
    describe('When rebased', () => {
      it('Then it fast-forwards to upstream with the rebase reflog dance and no picks', async () => {
        // Arrange — topic = base; main = base + m1 + m2.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
        const mainTip = await writeAddCommit(ctx, 'm2.txt', 'm2\n', 'm2');
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(mainTip);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (finish): returning to refs/heads/topic');
        expect(head.some((m) => m.startsWith('rebase (pick)'))).toBe(false);
      });
    });
  });

  describe('Given --onto a new base', () => {
    describe('When rebased', () => {
      it('Then it replays the upstream..HEAD commits onto the new base', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
        await checkout(ctx, { rev: 'main' });
        await branchCreate(ctx, { name: 'newbase' });
        await checkout(ctx, { rev: 'newbase' });
        const newbaseTip = await writeAddCommit(ctx, 'n1.txt', 'n1\n', 'n1');
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main', onto: 'newbase' });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const t1 = await readCommit(ctx, tip);
        expect(t1.parents[0]).toBe(newbaseTip);
        const branch = await reflogMessages(ctx, 'refs/heads/topic');
        expect(branch[0]).toBe(`rebase (finish): refs/heads/topic onto ${newbaseTip}`);
      });
    });
  });

  describe('Given a 3-commit topic whose middle commit conflicts on replay', () => {
    describe('When rebased', () => {
      it('Then it stops detached with byte-faithful rebase-merge state at the conflict', async () => {
        // Arrange — base f; topic t1 adds a, t2 edits f (conflicts), t3 adds c;
        // main edits f conflictingly. So t1 replays clean, t2 stops, t3 remains.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
        const t2 = await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
        const t3 = await writeAddCommit(ctx, 'c.txt', 'c\n', 't3');
        await checkout(ctx, { rev: 'main' });
        const mainTip = await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        const short = (oid: ObjectId): string => oid.slice(0, 7);

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert — result
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') {
          expect(result.commit).toBe(t2);
          expect(result.remaining).toBe(1);
        }
        // HEAD detached at the last good pick; REBASE_HEAD + stopped-sha = t2
        expect((await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).startsWith('ref:')).toBe(false);
        expect((await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).trim()).toBe(t2);
        expect(await readMerge(ctx, 'stopped-sha')).toBe(`${t2}\n`);
        // Byte-faithful state files
        expect(await readMerge(ctx, 'head-name')).toBe('refs/heads/topic\n');
        expect(await readMerge(ctx, 'onto')).toBe(`${mainTip}\n`);
        expect(await readMerge(ctx, 'orig-head')).toBe(`${t3}\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${t3} # t3\n`);
        expect(await readMerge(ctx, 'done')).toBe(`pick ${t1} # t1\npick ${t2} # t2\n`);
        expect(await readMerge(ctx, 'end')).toBe('3\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
        expect(await readMerge(ctx, 'message')).toBe('t2\n\n# Conflicts:\n#\tf.txt\n');
        expect(await readMerge(ctx, 'author-script')).toContain("GIT_AUTHOR_NAME='Feat'");
        // rewritten-list maps the clean t1 to its replayed oid
        expect(await readMerge(ctx, 'rewritten-list')).toMatch(
          new RegExp(`^${t1} [0-9a-f]{40}\\n$`),
        );
        // patch is the failed pick's `a/`..`b/` unified diff
        const patch = await readMerge(ctx, 'patch');
        expect(patch).toContain('--- a/f.txt');
        expect(patch).toContain('+++ b/f.txt');
        expect(patch).toContain('@@');
        // backup: 7-char abbreviated header + the fixed help block
        const backup = await readMerge(ctx, 'git-rebase-todo.backup');
        expect(backup).toContain(
          `# Rebase ${short(mainTip)}..${short(t3)} onto ${short(mainTip)} (3 commands)\n`,
        );
        expect(backup).toContain('# Commands:\n');
      });
    });
  });

  describe('Given a topic commit that causes a distinct-types conflict on replay', () => {
    describe('When rebased onto an advanced main', () => {
      it('Then MERGE_MSG lists the recorded paths, not just the conflict path', async () => {
        // Arrange — base has `p` regular; topic changes `p` regular differently;
        // main replaces `p` with a symlink.
        // Replaying topic's `p` change onto main's symlink → distinct-types.
        // In rebase, theirs = topic commit → rename suffix is p~<abbrev> (topic-change).
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'p', 'base-p\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const topicCommit = await writeAddCommit(ctx, 'p', 'topic-p\n', 'topic-change');
        await checkout(ctx, { rev: 'main' });
        // Replace p with a symlink on main
        await ctx.fs.rm(work(ctx, 'p'));
        await ctx.fs.symlink('link-tgt', work(ctx, 'p'));
        await add(ctx, ['p']);
        await commit(ctx, { message: 'main-symlink', author: FEAT_AUTHOR });
        // Checkout topic: must remove symlink so checkout can place regular file
        await ctx.fs.rm(work(ctx, 'p'));
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert — distinct-types conflict; message lists both recorded paths
        expect(result.kind).toBe('conflict');
        const msg = await readMerge(ctx, 'message');
        expect(msg).toContain('# Conflicts:\n');
        expect(msg).toContain('#\tp\n');
        // The regular side (theirs = topic commit) is renamed p~<abbrev> (topic-change)
        const abbrev = topicCommit.slice(0, 7);
        expect(msg).toContain(`#\tp~${abbrev} (topic-change)\n`);
        // Must not only list `p` once (old behaviour before fix)
        expect(msg).not.toBe('topic-change\n\n# Conflicts:\n#\tp\n');
      });
    });
  });

  describe('Given a replay conflict', () => {
    describe('When the rebase stops', () => {
      it('Then the working-tree markers are labelled HEAD and the replayed commit', async () => {
        // Arrange — topic's t2 edits f.txt conflictingly with main.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t2 = await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });

        // Act
        await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        const file = await ctx.fs.readUtf8(work(ctx, 'f.txt'));
        expect(file).toContain('<<<<<<< HEAD\n');
        expect(file).toContain(`>>>>>>> ${t2.slice(0, 7)} (t2)\n`);
      });
    });
  });

  describe('Given a conflicting pick whose commit also touches a sub-directory', () => {
    describe('When rebased', () => {
      it('Then the rebase-merge/patch file lists the top-level file only', async () => {
        // Arrange — base has `f.txt`; topic's only commit edits `f.txt`
        // (conflicting with main) AND adds `sub/g.txt`. Rendering the failed
        // pick's patch must skip the sub-tree, not throw on it.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nBASE\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nTOPIC\n');
        await ctx.fs.writeUtf8(work(ctx, 'sub/g.txt'), 'nested\n');
        await add(ctx, ['f.txt', 'sub/g.txt']);
        await commit(ctx, { message: 't1', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert — stops on the f.txt conflict; git lists no nested change.
        expect(result.kind).toBe('conflict');
        const patch = await readMerge(ctx, 'patch');
        expect(patch).toContain('diff --git a/f.txt b/f.txt');
        expect(patch).not.toContain('sub/g.txt');
      });
    });
  });

  describe('Given an invalid heading pattern and a pick that conflicts', () => {
    describe('When rebased', () => {
      it('Then it refuses the pattern after writing the patch', async () => {
        // Arrange
        const { ctx } = await seedInvalidHeading();
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(result).toEqual({
          code: 'INVALID_HUNK_HEADING_PATTERN',
          pattern: '(',
          reason: 'syntax',
        });
        expect(await stopFiles(ctx, ['patch', 'message'])).toEqual([true, true]);
      });
    });
  });

  describe('Given an invalid heading pattern and an edit of a replayed commit', () => {
    describe('When rebased', () => {
      it('Then it leaves the message and no amend', async () => {
        // Arrange
        const { ctx, base, topic } = await seedInvalidHeading();
        await checkout(ctx, { rev: 'main' });
        await branchCreate(ctx, { name: 'beside', startPoint: base });
        await checkout(ctx, { rev: 'beside' });
        await writeAddCommit(ctx, 'beside.txt', 'beside\n', 'beside');
        await checkout(ctx, { rev: 'topic' });
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() =>
          sut(ctx, { upstream: 'beside', interactive: [{ action: 'edit', oid: topic }] }),
        );

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_HUNK_HEADING_PATTERN' });
        expect(await stopFiles(ctx, ['patch', 'message', 'amend'])).toEqual([true, true, false]);
      });
    });
  });

  describe('Given an edit of a fast-forwarded commit whose message opens with blank lines', () => {
    describe('When rebased', () => {
      it('Then the message drops them and ends with a newline of its own', async () => {
        // Arrange
        const { ctx, base, topic } = await seedInvalidHeading();
        await appendConfig(ctx, '[diff "default"]\n\txfuncname = ^x\n');
        invalidateConfigCache(ctx);
        const { tree, author } = await readCommit(ctx, topic);
        const oid = await createCommit(ctx, {
          tree,
          parents: [base],
          author,
          committer: author,
          message: '\n \nsubject\n',
        });
        await pointBranch(ctx, 'topic', oid);
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: [{ action: 'edit', oid }] });

        // Assert
        expect(await readMerge(ctx, 'message')).toBe('subject\n\n');
      });
    });
  });

  describe('Given a commit-msg hook that refuses a replayed reword', () => {
    describe('When rebased', () => {
      it('Then the stop has no amend', async () => {
        // Arrange
        const { ctx, base, topic } = await seedInvalidHeading();
        await appendConfig(ctx, '[diff "default"]\n\txfuncname = ^x\n');
        invalidateConfigCache(ctx);
        await checkout(ctx, { rev: 'main' });
        await branchCreate(ctx, { name: 'beside', startPoint: base });
        await checkout(ctx, { rev: 'beside' });
        await writeAddCommit(ctx, 'beside.txt', 'beside\n', 'beside');
        await checkout(ctx, { rev: 'topic' });
        const refusing = { kind: 'ran', exitCode: 1, stdout: '', stderr: '' } as const;
        const hooks = new MemoryHookRunner({ 'commit-msg': refusing });
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() =>
          sut(createContext({ ...ctx, hooks }), {
            upstream: 'beside',
            interactive: [{ action: 'reword', oid: topic, message: 'new' }],
          }),
        );

        // Assert
        expect(result).toMatchObject({ code: 'HOOK_FAILED' });
        expect(await stopFiles(ctx, ['message', 'amend'])).toEqual([true, false]);
      });
    });
  });

  describe('Given an invalid heading pattern met by a fast-forwarded edit, and mended', () => {
    describe('When continued', () => {
      it('Then the edited commit is told to post-rewrite with the picked one', async () => {
        // Arrange
        const { ctx, base, topic } = await seedInvalidHeading();
        const last = await writeAddCommit(ctx, 'last.txt', 'last\n', 'last');
        await errorDataOf(() =>
          rebaseRun(ctx, {
            upstream: base,
            interactive: [
              { action: 'edit', oid: topic },
              { action: 'pick', oid: last },
            ],
          }),
        );
        await appendConfig(ctx, '[diff "default"]\n\txfuncname = ^x\n');
        invalidateConfigCache(ctx);
        const runner = new MemoryHookRunner();
        const sut = rebaseContinue;

        // Act
        await sut(createContext({ ...ctx, hooks: runner }));

        // Assert
        const told = runner.calls.find((call) => call.name === 'post-rewrite');
        expect(told?.stdin).toBe(`${topic} ${topic}\n${last} ${last}\n`);
      });
    });
  });

  describe('Given an invalid heading pattern and an edit of a fast-forwarded commit', () => {
    describe('When rebased', () => {
      it('Then it leaves neither a message nor an amend', async () => {
        // Arrange
        const { ctx, base, topic } = await seedInvalidHeading();
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() =>
          sut(ctx, { upstream: base, interactive: [{ action: 'edit', oid: topic }] }),
        );

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_HUNK_HEADING_PATTERN' });
        expect(await stopFiles(ctx, ['patch', 'message', 'amend'])).toEqual([true, false, false]);
      });
    });
  });

  describe('Given an invalid heading pattern and a pick that became empty', () => {
    describe('When rebased', () => {
      it('Then CHERRY_PICK_HEAD is already written', async () => {
        // Arrange
        const { ctx, base, topic } = await seedInvalidHeading();
        await checkout(ctx, { rev: 'main' });
        await branchCreate(ctx, { name: 'twin', startPoint: base });
        await checkout(ctx, { rev: 'twin' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 'twin');
        await checkout(ctx, { rev: 'topic' });
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() =>
          sut(ctx, { upstream: 'twin', interactive: [{ action: 'pick', oid: topic }] }),
        );

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_HUNK_HEADING_PATTERN' });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(`${topic}\n`);
      });
    });
  });

  describe('Given an invalid heading pattern and a last squash that conflicts', () => {
    describe('When rebased', () => {
      it('Then SQUASH_MSG is already written', async () => {
        // Arrange
        const { ctx, topic } = await seedInvalidHeading();
        const lead = await writeAddCommit(ctx, 'lead.txt', 'lead\n', 'lead');
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() =>
          sut(ctx, {
            upstream: 'main',
            interactive: [
              { action: 'pick', oid: lead },
              { action: 'squash', oid: topic },
            ],
          }),
        );

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_HUNK_HEADING_PATTERN' });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(true);
      });
    });
  });

  describe('Given a conflicting pick that also moves a gitlink', () => {
    describe.each([
      { mode: 'all', todo: 'generated', listed: false },
      { mode: 'none', todo: 'generated', listed: true },
      { mode: 'all', todo: 'given', listed: false },
      { mode: 'none', todo: 'given', listed: true },
    ])('When rebased with a $todo todo and the ignore value $mode', ({ mode, todo, listed }) => {
      it(`Then the gitlink is in the patch: ${listed}`, async () => {
        // Arrange
        const { ctx, tip } = await seedMovedGitlink(mode);
        const interactive = [{ action: 'pick', oid: tip }] as const;
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'side',
          ...(todo === 'given' ? { interactive } : {}),
        });

        // Assert
        expect(result.kind).toBe('conflict');
        expect((await readMerge(ctx, 'patch')).includes('diff --git a/sub b/sub')).toBe(listed);
      });
    });

    describe.each([{ todo: 'generated' }, { todo: 'given' }])(
      'When the ignore value cannot be read and the todo is $todo',
      ({ todo }) => {
        it('Then it refuses before the rebase starts', async () => {
          // Arrange
          const { ctx, tip } = await seedMovedGitlink('none');
          await appendConfig(ctx, '[submodule "sub"]\n\tignore = bogus\n');
          invalidateConfigCache(ctx);
          const interactive = [{ action: 'pick', oid: tip }] as const;
          const sut = rebaseRun;

          // Act
          const result = await errorDataOf(() =>
            sut(ctx, { upstream: 'side', ...(todo === 'given' ? { interactive } : {}) }),
          );

          // Assert
          expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE' });
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        });
      },
    );
  });

  describe('Given an ignore value that cannot be read, met by an edit onto its own parent', () => {
    describe('When rebased', () => {
      it('Then the stop is written with an empty patch before the refusal', async () => {
        // Arrange
        const { ctx, base, tip } = await seedMovedGitlink('none');
        await appendConfig(ctx, '[submodule "sub"]\n\tignore = bogus\n');
        invalidateConfigCache(ctx);
        const sut = rebaseRun;

        // Act
        const result = await errorDataOf(() =>
          sut(ctx, { upstream: base, interactive: [{ action: 'edit', oid: tip }] }),
        );

        // Assert
        expect(result).toMatchObject({ code: 'CONFIG_INVALID_ENUM_VALUE' });
        expect(await readMerge(ctx, 'patch')).toBe('');
        expect(await readMerge(ctx, 'stopped-sha')).toBe(`${tip}\n`);
      });
    });
  });

  describe('Given a conflicting pick that adds a file beside a blank line', () => {
    const NUL_ID = '0'.repeat(12);

    describe.each([
      { config: '', blank: '\n \n' },
      { config: '[diff]\n\tsuppressBlankEmpty\n', blank: '\n\n' },
      { config: '[diff]\n\tsuppress-blank-empty\n', blank: '\n\n' },
    ])('When rebased with the config $config', ({ config, blank }) => {
      it('Then ids take core.abbrev and the blank line its config', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await appendConfig(ctx, `[core]\n\tabbrev = 12\n${config}`);
        const body = (line: string): string => `${line}\n\nend\n`;
        await writeAddCommit(ctx, 'f.txt', body('BASE'), 'base');
        await branchCreate(ctx, { name: 'topic' });
        await writeAddCommit(ctx, 'f.txt', body('MAIN'), 'm1');
        await checkout(ctx, { rev: 'topic' });
        await ctx.fs.writeUtf8(work(ctx, 'new.txt'), 'new\n');
        await add(ctx, ['new.txt']);
        await writeAddCommit(ctx, 'f.txt', body('TOPIC'), 't1');
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        const patch = await readMerge(ctx, 'patch');
        expect(patch).toMatch(/^index [0-9a-f]{12}\.\.[0-9a-f]{12} 100644$/m);
        expect(patch).toMatch(new RegExp(`^index ${NUL_ID}\\.\\.[0-9a-f]{12}$`, 'm'));
        expect(patch).toContain(`+TOPIC${blank} end\n`);
      });
    });
  });

  describe('Given a conflicting pick that adds a block above its twin', () => {
    describe.each([
      { config: '', shows: '+2 {\n+4\n+}\n+\n 2 {\n' },
      { config: '[diff]\n\tindentHeuristic = true\n', shows: '+2 {\n+4\n+}\n+\n 2 {\n' },
      { config: '[diff]\n\tindentHeuristic = false\n', shows: ' 2 {\n+4\n+}\n+\n+2 {\n' },
    ])('When rebased with the config "$config"', ({ config, shows }) => {
      it('Then the block is slid as the config asks', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await appendConfig(ctx, config);
        await writeAddCommit(ctx, 'f.txt', '1\n\n2 {\n3\n}\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await writeAddCommit(ctx, 'f.txt', 'main\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'f.txt', '1\n\n2 {\n4\n}\n\n2 {\n3\n}\n', 't1');
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await readMerge(ctx, 'patch')).toContain(shows);
      });
    });
  });

  describe('Given a conflicting pick whose commit also removes a whole sub-directory', () => {
    describe('When rebased', () => {
      it('Then the rebase-merge/patch file leaves the removed sub-directory out', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'sub/g.txt'), 'nested\n');
        await add(ctx, ['sub/g.txt']);
        await writeAddCommit(ctx, 'f.txt', 'l1\nBASE\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await rm(ctx, ['sub/g.txt']);
        await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't1');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });

        // Act
        await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        const patch = await readMerge(ctx, 'patch');
        expect(patch).toContain('diff --git a/f.txt b/f.txt');
        expect(patch).not.toContain('sub/g.txt');
      });
    });
  });

  describe('Given a conflicting pick beside a file whose name is not UTF-8', () => {
    describe.each([
      { config: '', header: '+++ "b/\\351"' },
      { config: '[core]\n\tquotePath = false\n', header: '+++ b/\udce9' },
    ])('When rebased with the config $config', ({ config, header }) => {
      it('Then the rebase-merge/patch file keeps the byte of the name', async () => {
        // Arrange — the commit is written by hand: no work tree path can hold the name.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await appendConfig(ctx, config);
        const baseId = await writeAddCommit(ctx, 'f.txt', 'BASE\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm1');
        const picked = await commitLatin1Name(ctx, baseId, 'TOPIC\n');
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'main',
          interactive: [{ action: 'pick', oid: picked }],
        });

        // Assert
        expect(result.kind).toBe('conflict');
        const patch = await ctx.fs.read(`${ctx.layout.gitDir}/rebase-merge/patch`);
        expect(decodeEscapingInvalid(patch)).toContain(`${header}\n`);
      });
    });
  });

  describe('Given a conflicting pick of a file whose name holds a high byte', () => {
    describe.each([
      { config: '', header: '+++ "b/\\303\\251"' },
      { config: '[core]\n\tquotePath = false\n', header: '+++ b/é' },
    ])('When rebased with the config $config', ({ config, header }) => {
      it('Then the rebase-merge/patch file spells it as core.quotePath asks', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await appendConfig(ctx, config);
        await writeAddCommit(ctx, 'é', 'BASE\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await writeAddCommit(ctx, 'é', 'MAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'é', 'TOPIC\n', 't1');
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        const patch = await readMerge(ctx, 'patch');
        expect(patch.split('\n')).toContain(header);
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When rebased onto main cleanly', () => {
      it('Then it replays onto main and leaves HEAD detached at the new tip (no finish reflog)', async () => {
        // Arrange — detach at topic's tip, then rebase onto the advanced main.
        const { ctx, mainTip } = await seedDivergent();
        const topicTip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        await checkout(ctx, { rev: topicTip, detach: true });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await headIsSymbolic(ctx)).toBe(false);
        const tip = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        const parent = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(parent.parents[0]).toBe(mainTip);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head.some((m) => m.startsWith('rebase (finish)'))).toBe(false);
        expect(head).toContain('rebase (start): checkout main');
      });
    });
  });

  describe('Given a detached-HEAD rebase that conflicts', () => {
    describe('When aborted', () => {
      it('Then it returns HEAD to the original detached oid with that reflog', async () => {
        // Arrange — build the conflict scenario but on a detached HEAD.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
        await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        const topicTip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        await checkout(ctx, { rev: topicTip, detach: true });
        const origDetached = await resolveRef(ctx, 'HEAD' as RefName);
        await rebaseRun(ctx, { upstream: 'main' });

        // Act
        const result = await rebaseAbort(ctx);

        // Assert
        expect(result.headName).toBe('detached HEAD');
        expect(result.head).toBe(origDetached);
        expect(await headIsSymbolic(ctx)).toBe(false);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(origDetached);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe(`rebase (abort): returning to ${origDetached}`);
      });
    });
  });

  describe('Given a topic commit already present upstream (cherry-pick equivalent)', () => {
    describe('When rebased', () => {
      it('Then it is pre-dropped before replay, so a would-be conflict never happens', async () => {
        // Arrange — topic's `dup` edits f a->b; main applies the same a->b patch
        // then edits b->c. Replaying `dup` onto main WOULD conflict (a->b vs c),
        // but git drops it by patch-id first, so only the unique `t2` replays.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'a\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'f.txt', 'b\n', 'dup');
        const t2 = await writeAddCommit(ctx, 't2.txt', 't2\n', 't2');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'b\n', 'dup on main');
        await writeAddCommit(ctx, 'f.txt', 'c\n', 'm2 diverges');
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        if (result.kind === 'rebased') {
          expect(result.commits.map((entry) => entry.source)).toEqual([t2]);
        }
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head).toContain('rebase (pick): t2');
        expect(head).not.toContain('rebase (pick): dup');
      });
    });
  });

  describe('Given refusal conditions', () => {
    describe('When rebaseRun hits an early guard', () => {
      it.each([
        {
          code: 'WORKING_TREE_DIRTY',
          arrange: async () => {
            const { ctx } = await seedDivergent();
            await ctx.fs.writeUtf8(work(ctx, 't1.txt'), 'dirty edit\n');
            return ctx;
          },
        },
        {
          code: 'OPERATION_IN_PROGRESS',
          arrange: async () => {
            const { ctx } = await seedDivergent();
            await ctx.fs.writeUtf8(
              `${ctx.layout.gitDir}/rebase-merge/head-name`,
              'refs/heads/topic\n',
            );
            return ctx;
          },
        },
        {
          code: 'NO_INITIAL_COMMIT',
          arrange: async () => {
            const ctx = createMemoryContext();
            await init(ctx);
            await setUser(ctx);
            return ctx;
          },
        },
      ])('Then it refuses with $code', async ({ arrange, code }) => {
        // Arrange
        const ctx = await arrange();

        // Act + Assert
        expect(await codeOf(() => rebaseRun(ctx, { upstream: 'main' }))).toBe(code);
      });
    });

    describe('When rebaseRun starts while an am is in progress', () => {
      it.each([
        { label: 'alone', extra: [] as ReadonlyArray<string> },
        { label: 'beside a rebase-merge directory', extra: ['rebase-merge/head-name'] },
        { label: 'beside a MERGE_HEAD', extra: ['MERGE_HEAD'] },
      ])('Then it refuses naming the am operation, $label', async ({ extra }) => {
        // Arrange
        const { ctx } = await seedDivergent();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-apply/applying`, '');
        for (const name of extra) await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${name}`, 'x\n');
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(data).toEqual({ code: 'OPERATION_IN_PROGRESS', operation: 'am' });
      });
    });

    describe('When a rebase runs over REVERT_HEAD and a clean index', () => {
      it('Then it rebases and REVERT_HEAD stays', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        const marker = `${ctx.layout.gitDir}/REVERT_HEAD`;
        await ctx.fs.writeUtf8(marker, `${'0'.repeat(40)}\n`);
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await ctx.fs.exists(marker)).toBe(true);
      });
    });

    describe('When a rebase runs over an unmerged entry and CHERRY_PICK_HEAD', () => {
      it('Then it throws WORKING_TREE_DIRTY naming the path, not OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const ctx = await seedConflict();
        await clearRebaseState(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`, `${'0'.repeat(40)}\n`);
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['f.txt'],
          untracked: [],
        });
      });
    });

    describe('When a replayed pick would overwrite an untracked working-tree file', () => {
      it('Then it refuses with WORKING_TREE_DIRTY and releases the index lock', async () => {
        // Arrange — topic adds then removes `collide.txt`, so topic HEAD does not
        // track it; an untracked `collide.txt` left in the worktree survives the
        // detach reset, and replaying the add would clobber it (would-overwrite).
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'collide.txt', 'from-topic\n', 't1 adds collide');
        await ctx.fs.rm(work(ctx, 'collide.txt'));
        await add(ctx, [], { all: true });
        await commit(ctx, { message: 't2 removes collide', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await ctx.fs.writeUtf8(work(ctx, 'collide.txt'), 'untracked collide\n');

        // Act
        const data = await dataOf(() => rebaseRun(ctx, { upstream: 'main' }));

        // Assert — the pick refused, and the finally-block released the index lock.
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });

    describe('When the branch ref is corrupt (present but not a valid oid)', () => {
      it('Then the underlying error propagates — it is NOT masked as NO_INITIAL_COMMIT', async () => {
        // Arrange — a real (non-REF_NOT_FOUND) failure resolving HEAD's branch must
        // not be swallowed into the unborn-branch path.
        const { ctx } = await seedDivergent();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/topic`, 'not-a-valid-oid\n');

        // Act
        const code = await codeOf(() => rebaseRun(ctx, { upstream: 'main' }));

        // Assert
        expect(code).toBeDefined();
        expect(code).not.toBe('NO_INITIAL_COMMIT');
      });
    });

    describe.each([
      ['run', (ctx: Context) => rebaseRun(ctx, { upstream: 'main' }), 'rebase'],
      ['continue', (ctx: Context) => rebaseContinue(ctx), 'rebase --continue'],
      ['skip', (ctx: Context) => rebaseSkip(ctx), 'rebase --skip'],
      ['abort', (ctx: Context) => rebaseAbort(ctx), 'rebase --abort'],
    ])('When %s runs in a bare repository', (_verb, call, operation) => {
      it(`Then it refuses with WORK_TREE_REQUIRED for "${operation}"`, async () => {
        // Arrange
        const ctx0 = createMemoryContext();
        await init(ctx0);
        const ctx = asBareContext(ctx0);

        // Act
        const data = await dataOf(() => call(ctx));

        // Assert
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe(operation);
      });
    });
  });

  describe('Given a staged gitlink the pre-flight ignores', () => {
    describe('When onto records a different commit for the gitlink', () => {
      it('Then the checkout refuses before anything is written', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({ ontoSub: GITLINK_B });
        const indexBefore = (await readIndex(ctx)).entries;

        const sut = rebaseRun;
        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        expect((await readIndex(ctx)).entries).toEqual(indexBefore);
      });
    });
    describe('When onto records the same id as HEAD at the path but as a regular file', () => {
      it('Then the checkout refuses: agreeing on the id is not agreeing on the entry', async () => {
        // Arrange — the gitlink's recorded id doubles as a real blob so onto can hold it as a file.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const shared = await blobOf(ctx, 'shared\n');
        const base = await gitlinkCommit(ctx, {
          parents: [],
          sub: shared,
          files: { 'f.txt': 'f\n' },
          message: 'base\n',
        });
        const mainTip = await gitlinkCommit(ctx, {
          parents: [base],
          sub: shared,
          files: { 'f.txt': 'main\n' },
          message: 'm\n',
        });
        const ontoTree = await writeTree(ctx, [
          treeEntry(FILE_MODE.REGULAR, 'f.txt' as never, await blobOf(ctx, 'f\n')),
          treeEntry(FILE_MODE.REGULAR, 'o.txt' as never, await blobOf(ctx, 'o\n')),
          treeEntry(FILE_MODE.REGULAR, 'sub' as never, shared),
        ]);
        const ontoTip = await createCommit(ctx, {
          tree: ontoTree,
          parents: [base],
          author: FEAT_AUTHOR,
          committer: FEAT_AUTHOR,
          message: 'o-as-file\n',
          extraHeaders: [],
        });
        await pointBranch(ctx, 'main', mainTip);
        await pointBranch(ctx, 'side', ontoTip);
        await reset(ctx, { mode: 'hard', rev: 'main' });
        await ctx.fs.rm(`${ctx.layout.gitDir}/ORIG_HEAD`);
        await stageGitlink(ctx, GITLINK_C);

        const sut = rebaseRun;
        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
      });
    });

    describe('When onto agrees with HEAD on the gitlink', () => {
      it('Then the first pick is refused as a dirty index', async () => {
        // Arrange
        const { ctx } = await seedStagedGitlink({ ontoSub: GITLINK_A });

        const sut = rebaseRun;
        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
      });

      it('Then HEAD is detached at onto with ORIG_HEAD on the old tip and the gitlink still staged', async () => {
        // Arrange
        const { ctx, mainTip, ontoTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });

        const sut = rebaseRun;
        // Act
        await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(await headIsSymbolic(ctx)).toBe(false);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(ontoTip);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(`${mainTip}\n`);
        const staged = (await readIndex(ctx)).entries.find((entry) => entry.path === 'sub');
        expect(staged?.id).toBe(GITLINK_C);
        expect(staged?.mode).toBe(FILE_MODE.GITLINK);
      });

      it('Then the rebase state is exactly what git leaves for a rescheduled pick', async () => {
        // Arrange
        const { ctx, mainTip, ontoTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });

        const sut = rebaseRun;
        // Act
        await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        const names = await ctx.fs.readdir(`${ctx.layout.gitDir}/rebase-merge`);
        expect(names.map((entry) => entry.name).sort()).toEqual([
          'done',
          'drop_redundant_commits',
          'end',
          'git-rebase-todo',
          'git-rebase-todo.backup',
          'head-name',
          'interactive',
          'msgnum',
          'no-reschedule-failed-exec',
          'onto',
          'orig-head',
        ]);
        expect(await readMerge(ctx, 'done')).toBe(`pick ${mainTip} # m\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${mainTip} # m\n`);
        expect(await readMerge(ctx, 'onto')).toBe(`${ontoTip}\n`);
        expect(await readMerge(ctx, 'orig-head')).toBe(`${mainTip}\n`);
        expect(await readMerge(ctx, 'head-name')).toBe('refs/heads/main\n');
        expect(await readMerge(ctx, 'end')).toBe('1\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('1\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${mainTip}\n`);
      });
    });
    describe('When the refused rebase is aborted', () => {
      it('Then the branch, HEAD and the index at the old tip are restored and the state is gone', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));

        // Act
        const result = await rebaseAbort(ctx);

        // Assert
        expect(result).toEqual({ head: mainTip, headName: 'refs/heads/main' });
        expect(await headIsSymbolic(ctx)).toBe(true);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
        const sub = (await readIndex(ctx)).entries.find((entry) => entry.path === 'sub');
        expect(sub?.id).toBe(GITLINK_A);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(false);
      });
    });

    describe('When the refused rebase is continued with the gitlink still staged', () => {
      it('Then it refuses again on the staged change and recounts the todo', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));

        // Act
        const data = await dataOf(() => rebaseContinue(ctx));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
        expect(await readMerge(ctx, 'end')).toBe('2\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('1\n');
        expect(await readMerge(ctx, 'done')).toBe(`pick ${mainTip} # m\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${mainTip} # m\n`);
      });
    });

    describe('When the refused rebase is continued after the gitlink was unstaged', () => {
      it('Then the rescheduled pick is replayed and the rebase finishes', async () => {
        // Arrange
        const { ctx, mainTip, ontoTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));
        await stageGitlink(ctx, GITLINK_A);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await headIsSymbolic(ctx)).toBe(true);
        const tip = await resolveRef(ctx, 'refs/heads/main' as RefName);
        expect(tip).not.toBe(mainTip);
        expect((await readCommit(ctx, tip)).parents).toEqual([ontoTip]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When a .gitmodules row ignores the submodule entirely', () => {
      it('Then the first pick is not refused and the replayed commit carries the staged gitlink', async () => {
        // Arrange
        const { ctx, ontoTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await writeGitmodules(ctx, 'all');

        const sut = rebaseRun;
        // Act
        const result = await sut(ctx, { upstream: 'side' });

        // Assert
        expect(result.kind).not.toBe('conflict');
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, tip)).parents).toEqual([ontoTip]);
        expect((await readIndex(ctx)).entries.find((entry) => entry.path === 'sub')?.id).toBe(
          GITLINK_C,
        );
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When submodule.sub.ignore = all in config names the .gitmodules row', () => {
      it('Then the first pick is not refused and the replayed commit carries the staged gitlink', async () => {
        // Arrange
        const { ctx, ontoTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await writeGitmodules(ctx);
        await appendConfig(ctx, '[submodule "sub"]\n\tignore = all\n');

        const sut = rebaseRun;
        // Act
        const result = await sut(ctx, { upstream: 'side' });

        // Assert
        expect(result.kind).not.toBe('conflict');
        expect((await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName))).parents).toEqual([
          ontoTip,
        ]);
        expect((await readIndex(ctx)).entries.find((entry) => entry.path === 'sub')?.id).toBe(
          GITLINK_C,
        );
      });
    });

    describe('When the gitlink was removed from the index under a .gitmodules ignore = none', () => {
      it('Then the pre-flight refuses the staged removal before HEAD moves', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await writeGitmodules(ctx, 'none');
        await unstageGitlinkRemoval(ctx);
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['sub'], untracked: [] });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When HEAD commits a .gitmodules ignoring the submodule and onto commits one that does not', () => {
      it('Then the pick judges the index by the modes the pre-flight read and records the staged gitlink', async () => {
        // Arrange — git keeps the submodule config it read at the pre-flight for the whole run.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const plain = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n';
        const base = await gitlinkCommit(ctx, {
          parents: [],
          sub: GITLINK_A,
          files: { 'f.txt': 'f\n', '.gitmodules': plain },
          message: 'base\n',
        });
        const mainTip = await gitlinkCommit(ctx, {
          parents: [base],
          sub: GITLINK_A,
          files: { 'f.txt': 'f\n', '.gitmodules': `${plain}\tignore = all\n` },
          message: 'main: ignore all\n',
        });
        const ontoTip = await gitlinkCommit(ctx, {
          parents: [base],
          sub: GITLINK_A,
          files: { 'f.txt': 'f\n', 'o.txt': 'o\n', '.gitmodules': plain },
          message: 'o\n',
        });
        await pointBranch(ctx, 'main', mainTip);
        await pointBranch(ctx, 'side', ontoTip);
        await reset(ctx, { mode: 'hard', rev: 'main' });
        await ctx.fs.rm(`${ctx.layout.gitDir}/ORIG_HEAD`);
        await stageGitlink(ctx, GITLINK_C);
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'side' });

        // Assert
        expect(result.kind).not.toBe('conflict');
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, tip)).parents).toEqual([ontoTip]);
        const replayed = (await readObject(ctx, (await readCommit(ctx, tip)).tree)) as {
          readonly entries: ReadonlyArray<{ readonly name: string; readonly id: ObjectId }>;
        };
        expect(replayed.entries.find((entry) => entry.name === 'sub')?.id).toBe(GITLINK_C);
      });
    });

    describe('When a gitlink the pre-flight ignores is staged as an addition and a pick replays', () => {
      it('Then the replayed commit records the added gitlink', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const ignoring = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = all\n';
        const base = await fileCommit(ctx, {
          parents: [],
          files: { 'f.txt': 'f\n', '.gitmodules': ignoring },
          message: 'base\n',
        });
        const mainTip = await fileCommit(ctx, {
          parents: [base],
          files: { 'f.txt': 'main\n', '.gitmodules': ignoring },
          message: 'm\n',
        });
        const ontoTip = await fileCommit(ctx, {
          parents: [base],
          files: { 'f.txt': 'f\n', 'o.txt': 'o\n', '.gitmodules': ignoring },
          message: 'o\n',
        });
        await pointBranch(ctx, 'main', mainTip);
        await pointBranch(ctx, 'side', ontoTip);
        await reset(ctx, { mode: 'hard', rev: 'main' });
        await ctx.fs.rm(`${ctx.layout.gitDir}/ORIG_HEAD`);
        await stageGitlinkAddition(ctx, GITLINK_C);
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'side' });

        // Assert
        expect(result.kind).not.toBe('conflict');
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, tip)).parents).toEqual([ontoTip]);
        const replayed = (await readObject(ctx, (await readCommit(ctx, tip)).tree)) as {
          readonly entries: ReadonlyArray<{ readonly name: string; readonly id: ObjectId }>;
        };
        expect(replayed.entries.find((entry) => entry.name === 'sub')?.id).toBe(GITLINK_C);
        expect((await readIndex(ctx)).entries.find((entry) => entry.path === 'sub')?.id).toBe(
          GITLINK_C,
        );
      });
    });

    describe('When a gitlink the pre-flight ignores is staged as an addition that onto records alike', () => {
      it('Then the checkout keeps it, as git two-way keeps an index entry equal to the target', async () => {
        // Arrange
        const { ctx, ontoTip } = await seedAdditionAgainstOnto();
        await stageGitlinkAddition(ctx, GITLINK_A);
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'side' });

        // Assert
        expect(result.kind).not.toBe('conflict');
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, tip)).parents).toEqual([ontoTip]);
        expect((await readIndex(ctx)).entries.find((entry) => entry.path === 'sub')?.id).toBe(
          GITLINK_A,
        );
      });
    });

    describe('When a gitlink the pre-flight ignores is staged as an addition that onto records differently', () => {
      it('Then the checkout refuses the path before HEAD moves, as git two-way does', async () => {
        // Arrange
        const { ctx, mainTip } = await seedAdditionAgainstOnto();
        await stageGitlinkAddition(ctx, GITLINK_C);
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When a .gitmodules row sets the submodule ignore mode to none', () => {
      it('Then the pre-flight refuses the staged gitlink before HEAD moves', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await writeGitmodules(ctx, 'none');

        const sut = rebaseRun;
        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['sub'], untracked: [] });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When the first pick is refused and a later commit is empty by origin', () => {
      it('Then the rescheduled todo carries the mark on that commit', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({
          ontoSub: GITLINK_A,
          secondCommit: true,
        });
        const empty = await gitlinkCommit(ctx, {
          parents: [mainTip],
          sub: GITLINK_A,
          files: { 'f.txt': 'main\n', 'k2.txt': 'm2\n' },
          message: 'm3\n',
        });
        await pointBranch(ctx, 'main', empty);
        const sut = rebaseRun;

        // Act
        const attempt = sut(ctx, { upstream: 'side' });

        // Assert
        await expect(attempt).rejects.toMatchObject({ data: { code: 'WORKING_TREE_DIRTY' } });
        expect(await readMerge(ctx, 'git-rebase-todo')).toContain(`pick ${empty} # m3 # empty\n`);
      });
    });

    describe('When there is nothing to replay', () => {
      it('Then the rebase succeeds and the staged gitlink stays in the index', async () => {
        // Arrange
        const { ctx } = await seedStagedGitlink({ ontoSub: GITLINK_A, replays: false });

        const sut = rebaseRun;
        // Act
        const result = await sut(ctx, { upstream: 'side' });

        // Assert
        expect(result.kind).not.toBe('conflict');
        const sub = (await readIndex(ctx)).entries.find((entry) => entry.path === 'sub');
        expect(sub?.id).toBe(GITLINK_C);
      });
    });
    describe('When the gitlink was removed from the index', () => {
      it('Then the removal is carried and the first pick is refused', async () => {
        // Arrange
        const { ctx } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await unstageGitlinkRemoval(ctx);

        const sut = rebaseRun;
        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual([
          'f.txt',
          'o.txt',
        ]);
      });
    });

    describe('When HEAD is detached', () => {
      it('Then the refused pick records a detached rebase', async () => {
        // Arrange
        const { ctx, mainTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${mainTip}\n`);

        const sut = rebaseRun;
        // Act
        await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(await readMerge(ctx, 'head-name')).toBe('detached HEAD\n');
      });
    });
    describe('When the refused rebase is skipped', () => {
      it('Then the staged gitlink is reset away and the rescheduled pick is replayed', async () => {
        // Arrange
        const { ctx, mainTip, ontoTip } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));

        // Act
        const result = await rebaseSkip(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await headIsSymbolic(ctx)).toBe(true);
        const tip = await resolveRef(ctx, 'refs/heads/main' as RefName);
        expect(tip).not.toBe(mainTip);
        expect((await readCommit(ctx, tip)).parents).toEqual([ontoTip]);
        const sub = (await readIndex(ctx)).entries.find((entry) => entry.path === 'sub');
        expect(sub?.id).toBe(GITLINK_A);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(false);
      });

      it('Then every remaining pick is replayed after the rescheduled one', async () => {
        // Arrange
        const { ctx, ontoTip } = await seedStagedGitlink({
          ontoSub: GITLINK_A,
          secondCommit: true,
        });
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));

        // Act
        await rebaseSkip(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const second = await readCommit(ctx, tip);
        const first = await readCommit(ctx, second.parents[0] as ObjectId);
        expect(first.parents).toEqual([ontoTip]);
        expect(await ctx.fs.readUtf8(work(ctx, 'k2.txt'))).toBe('m2\n');
      });
    });
  });
});

const GITLINK_A = 'a'.repeat(40) as ObjectId;
const GITLINK_B = 'b'.repeat(40) as ObjectId;
const GITLINK_C = 'c'.repeat(40) as ObjectId;

const blobOf = (ctx: Context, text: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(text),
    id: '' as ObjectId,
  });

const gitlinkCommit = async (
  ctx: Context,
  commitInput: {
    readonly parents: ReadonlyArray<ObjectId>;
    readonly sub: ObjectId;
    readonly files: Readonly<Record<string, string>>;
    readonly message: string;
  },
): Promise<ObjectId> => {
  const entries = [treeEntry(FILE_MODE.GITLINK, 'sub' as never, commitInput.sub)];
  for (const [name, text] of Object.entries(commitInput.files)) {
    entries.push(treeEntry(FILE_MODE.REGULAR, name as never, await blobOf(ctx, text)));
  }
  return createCommit(ctx, {
    tree: await writeTree(ctx, entries),
    parents: commitInput.parents,
    author: FEAT_AUTHOR,
    committer: FEAT_AUTHOR,
    message: commitInput.message,
    extraHeaders: [],
  });
};

/** A commit of regular files only, so a gitlink can be staged as an addition against it. */
const fileCommit = async (
  ctx: Context,
  commitInput: {
    readonly parents: ReadonlyArray<ObjectId>;
    readonly files: Readonly<Record<string, string>>;
    readonly message: string;
  },
): Promise<ObjectId> => {
  const entries = [];
  for (const [name, text] of Object.entries(commitInput.files)) {
    entries.push(treeEntry(FILE_MODE.REGULAR, name as never, await blobOf(ctx, text)));
  }
  return createCommit(ctx, {
    tree: await writeTree(ctx, entries),
    parents: commitInput.parents,
    author: FEAT_AUTHOR,
    committer: FEAT_AUTHOR,
    message: commitInput.message,
    extraHeaders: [],
  });
};

/** Stage `id` as a new gitlink `sub`, as `git update-index --add --cacheinfo 160000,<id>,sub` does. */
const stageGitlinkAddition = async (ctx: Context, id: ObjectId): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const entries = (await readIndex(ctx)).entries;
    const template = entries[0];
    if (template === undefined) throw new Error('an index entry is needed as the template');
    const added = { ...template, path: 'sub' as never, mode: FILE_MODE.GITLINK, id, fileSize: 0 };
    await lock.commit(
      [...entries, added].sort((a, b) => (a.path < b.path ? -1 : 1)),
      'update',
    );
  } finally {
    await lock.release();
  }
};

/** main (base, m) records no gitlink under a `.gitmodules` ignoring `sub`; onto (side) records `sub` at A. */
const seedAdditionAgainstOnto = async (): Promise<{
  ctx: Context;
  mainTip: ObjectId;
  ontoTip: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  const ignoring = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = all\n';
  const base = await fileCommit(ctx, {
    parents: [],
    files: { 'f.txt': 'f\n', '.gitmodules': ignoring },
    message: 'base\n',
  });
  const mainTip = await fileCommit(ctx, {
    parents: [base],
    files: { 'f.txt': 'main\n', '.gitmodules': ignoring },
    message: 'm\n',
  });
  const ontoTip = await gitlinkCommit(ctx, {
    parents: [base],
    sub: GITLINK_A,
    files: { 'f.txt': 'f\n', 'o.txt': 'o\n', '.gitmodules': ignoring },
    message: 'o\n',
  });
  await pointBranch(ctx, 'main', mainTip);
  await pointBranch(ctx, 'side', ontoTip);
  await reset(ctx, { mode: 'hard', rev: 'main' });
  await ctx.fs.rm(`${ctx.layout.gitDir}/ORIG_HEAD`);
  return { ctx, mainTip, ontoTip };
};

/** main moves the gitlink `sub` and edits `f.txt`, which side edits too. */
const seedMovedGitlink = async (ignore: string) => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  const rows = `[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = ${ignore}\n`;
  const commitOf = (parents: ReadonlyArray<ObjectId>, sub: ObjectId, line: string) =>
    gitlinkCommit(ctx, {
      parents,
      sub,
      files: { 'f.txt': `${line}\n`, '.gitmodules': rows },
      message: `${line}\n`,
    });
  const base = await commitOf([], GITLINK_A, 'base');
  const tip = await commitOf([base], GITLINK_B, 'main');
  await pointBranch(ctx, 'main', tip);
  await pointBranch(ctx, 'side', await commitOf([base], GITLINK_A, 'side'));
  await reset(ctx, { mode: 'hard', rev: 'main' });
  return { ctx, base, tip };
};

const pointBranch = (ctx: Context, name: string, id: ObjectId): Promise<void> =>
  updateRef(ctx, `refs/heads/${name}` as RefName, id, { reflogMessage: 'branch: seed' });

/** A commit on `parent` editing `f.txt` and adding a file named by the lone byte e9. */
const commitLatin1Name = async (ctx: Context, parent: ObjectId, body: string): Promise<ObjectId> =>
  createCommit(ctx, {
    tree: await writeTree(ctx, [
      treeEntry(FILE_MODE.REGULAR, 'f.txt', await blobOf(ctx, body)),
      treeEntry(FILE_MODE.REGULAR, new Uint8Array([0xe9]), await blobOf(ctx, 'e9\n')),
    ]),
    parents: [parent],
    author: FEAT_AUTHOR,
    committer: FEAT_AUTHOR,
    message: 't1',
    extraHeaders: [],
  });

/** Stage `id` for the gitlink `sub`, as `git add sub` after the submodule moved. */
const stageGitlink = async (ctx: Context, id: ObjectId): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const entries = (await readIndex(ctx)).entries.map((entry) =>
      entry.path === 'sub' ? { ...entry, id } : entry,
    );
    await lock.commit(entries, 'update');
  } finally {
    await lock.release();
  }
};

const unstageGitlinkRemoval = async (ctx: Context): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const kept = (await readIndex(ctx)).entries.filter((entry) => entry.path !== 'sub');
    await lock.commit(kept, 'update');
  } finally {
    await lock.release();
  }
};

/**
 * main: base (sub = A) then m (edits f.txt); side: base then o (adds o.txt, sub = `ontoSub`).
 * HEAD on main with the gitlink staged at C — a moved submodule after `git add sub`.
 */
/** A working `.gitmodules` naming `sub`, with an `ignore` mode when given. */
const writeGitmodules = (ctx: Context, ignore?: string): Promise<void> =>
  ctx.fs.writeUtf8(
    `${ctx.layout.workDir}/.gitmodules`,
    `[submodule "sub"]\n\tpath = sub\n\turl = ../up\n${ignore === undefined ? '' : `\tignore = ${ignore}\n`}`,
  );

const appendConfig = async (ctx: Context, text: string): Promise<void> => {
  const path = `${ctx.layout.gitDir}/config`;
  await ctx.fs.writeUtf8(path, `${await ctx.fs.readUtf8(path)}${text}`);
};

const seedStagedGitlink = async ({
  ontoSub,
  replays = true,
  secondCommit = false,
}: {
  readonly ontoSub: ObjectId;
  readonly replays?: boolean;
  readonly secondCommit?: boolean;
}): Promise<{ ctx: Context; mainTip: ObjectId; ontoTip: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  const base = await gitlinkCommit(ctx, {
    parents: [],
    sub: GITLINK_A,
    files: { 'f.txt': 'f\n' },
    message: 'base\n',
  });
  const first = replays
    ? await gitlinkCommit(ctx, {
        parents: [base],
        sub: GITLINK_A,
        files: { 'f.txt': 'main\n' },
        message: 'm\n',
      })
    : base;
  const mainTip = secondCommit
    ? await gitlinkCommit(ctx, {
        parents: [first],
        sub: GITLINK_A,
        files: { 'f.txt': 'main\n', 'k2.txt': 'm2\n' },
        message: 'm2\n',
      })
    : first;
  const ontoTip = await gitlinkCommit(ctx, {
    parents: [base],
    sub: ontoSub,
    files: { 'f.txt': 'f\n', 'o.txt': 'o\n' },
    message: 'o\n',
  });
  await pointBranch(ctx, 'main', mainTip);
  await pointBranch(ctx, 'side', ontoTip);
  await reset(ctx, { mode: 'hard', rev: 'main' });
  await ctx.fs.rm(`${ctx.layout.gitDir}/ORIG_HEAD`);
  await stageGitlink(ctx, GITLINK_C);
  return { ctx, mainTip, ontoTip };
};

/** main: base, m1 (HEAD on main); an ORPHAN feature: f0 root (built via the
 *  primitives, no parent), f1 on top — sharing no history with main. HEAD on feature. */
const seedUnrelated = async (): Promise<{ ctx: Context; mainTip: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
  const mainTip = await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
  const blobId = await writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode('f0\n'),
    id: '' as ObjectId,
  });
  const treeId = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'f0.txt' as never, blobId)]);
  const featureRoot = await createCommit(ctx, {
    tree: treeId,
    parents: [],
    author: FEAT_AUTHOR,
    committer: FEAT_AUTHOR,
    message: 'feature root\n',
    extraHeaders: [],
  });
  await updateRef(ctx, 'refs/heads/feature' as RefName, featureRoot, {
    reflogMessage: 'branch: Created from seed',
  });
  await checkout(ctx, { rev: 'feature' });
  await writeAddCommit(ctx, 'f1.txt', 'f1\n', 'feature one');
  return { ctx, mainTip };
};

describe('rebaseRun — unrelated histories', () => {
  describe('Given a feature branch with no common ancestor', () => {
    describe('When rebased onto the unrelated upstream', () => {
      it('Then it replays the whole branch onto upstream, the root gaining a parent', async () => {
        // Arrange
        const { ctx, mainTip } = await seedUnrelated();

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/feature' as RefName));
        expect(tip.message).toBe('feature one\n');
        const replayedRoot = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(replayedRoot.message).toBe('feature root\n');
        // The empty-base replay reparents the orphan root onto the upstream tip.
        expect(replayedRoot.parents).toEqual([mainTip]);
        // The whole branch replayed: the tip tree carries files from both histories.
        expect(await ctx.fs.exists(work(ctx, 'base.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'm1.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'f0.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'f1.txt'))).toBe(true);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (finish): returning to refs/heads/feature');
        expect(head[1]).toBe('rebase (pick): feature one');
        expect(head[2]).toBe('rebase (pick): feature root');
        expect(head[3]).toBe('rebase (start): checkout main');
      });
    });
  });
});

/** base f=l1/l2; topic adds a.txt (t1) then edits f (t2); main edits f conflictingly. */
const seedConflict = async (ctx: Context = createMemoryContext()): Promise<Context> => {
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
  await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
  await checkout(ctx, { rev: 'main' });
  await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  await rebaseRun(ctx, { upstream: 'main' });
  return ctx;
};

const headIsSymbolic = async (ctx: Context): Promise<boolean> =>
  (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).startsWith('ref:');

describe('rebaseContinue', () => {
  describe('Given a conflict resolved with `add`', () => {
    describe('When continued', () => {
      it('Then it commits the resolution and finishes, reattaching HEAD', async () => {
        // Arrange
        const ctx = await seedConflict();
        const stopped = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/stopped-sha`);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        if (result.kind === 'rebased') {
          // the resolution of the stopped commit is the single replayed commit
          expect(result.commits.length).toBe(1);
        }
        expect(await headIsSymbolic(ctx)).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(stopped);
        const tipId = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const tip = await readCommit(ctx, tipId);
        expect(tip.author).toEqual(FEAT_AUTHOR);
        expect(tip.message).toBe('t2\n');
        expect(tip.parents.length).toBe(1); // single-parent on the replayed base
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head).toContain('rebase (continue): t2');
      });
    });
  });

  describe('Given a conflict resolved with `add` whose TREE chain is invalid', () => {
    describe('When continued', () => {
      it('Then the index TREE is fully valid and names the resolution tree', async () => {
        // Arrange
        const ctx = await seedConflict();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const before = carriedCacheTreeOf(
          (await readIndex(ctx)).extensions,
          ctx.hashConfig.digestLength,
        );

        // Act
        await rebaseContinue(ctx);

        // Assert
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const after = carriedCacheTreeOf(
          (await readIndex(ctx)).extensions,
          ctx.hashConfig.digestLength,
        );
        expect(before?.entryCount).toBe(-1);
        expect(after?.entryCount).toBeGreaterThanOrEqual(0);
        expect(after?.id).toBe(tip.tree);
      });
    });
  });

  describe('Given a conflict resolved and committed by the caller', () => {
    describe('When continued', () => {
      it('Then it keeps the caller commit and creates none of its own', async () => {
        // Arrange
        const ctx = await seedConflict();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const manual = (await commit(ctx, { message: 'manual', author: FEAT_AUTHOR })).id;

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result).toEqual({ kind: 'rebased', commits: [] });
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(manual);
        expect(await headIsSymbolic(ctx)).toBe(true);
      });
    });
  });

  describe("Given a conflict resolved back to HEAD's tree", () => {
    describe('When continued', () => {
      it('Then the stopped pick is dropped', async () => {
        // Arrange
        const ctx = await seedConflict();
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nMAIN\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result).toEqual({ kind: 'rebased', commits: [] });
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(head);
      });
    });
  });

  describe('Given an unresolved (still-conflicted) index', () => {
    describe('When continued', () => {
      it('Then it refuses with MERGE_HAS_CONFLICTS naming the conflicted path', async () => {
        // Arrange
        const ctx = await seedConflict();

        // Act
        const data = await dataOf(() => rebaseContinue(ctx));

        // Assert
        expect(data.code).toBe('MERGE_HAS_CONFLICTS');
        expect(data.paths).toContain('f.txt');
      });
    });
  });

  describe('Given an interactive rebase stopped on a modify/delete conflict left unresolved', () => {
    describe('When continued', () => {
      it('Then it refuses with MERGE_HAS_CONFLICTS naming the conflicted path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
        await writeAddCommit(ctx, 'keep.txt', 'k\n', 'keep');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 't1 subject');
        const t2 = await writeAddCommit(ctx, 'g.txt', 'g\n', 't2 subject');
        await checkout(ctx, { rev: 'main' });
        await rm(ctx, ['f.txt']);
        await commit(ctx, { message: 'del', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'topic' });
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'drop', oid: t2 },
          ],
        });

        // Act
        const data = await dataOf(() => rebaseContinue(ctx));

        // Assert
        expect(data).toMatchObject({ code: 'MERGE_HAS_CONFLICTS', paths: ['f.txt'] });
      });
    });
  });

  describe('Given no rebase in progress', () => {
    describe('When continued', () => {
      it('Then it refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedDivergent();

        // Act + Assert
        expect(await codeOf(() => rebaseContinue(ctx))).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('rebaseSkip', () => {
  describe('Given a conflicted commit', () => {
    describe('When skipped', () => {
      it('Then it drops the commit and finishes with only the clean picks', async () => {
        // Arrange
        const ctx = await seedConflict();
        const stopped = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/stopped-sha`);

        // Act
        const result = await rebaseSkip(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        if (result.kind === 'rebased') expect(result.commits.length).toBe(0);
        expect(await headIsSymbolic(ctx)).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(stopped);
        // f.txt holds main's version (t2 dropped); a.txt (t1) survived.
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nMAIN\n');
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(true);
      });
    });
  });

  describe('Given no rebase in progress', () => {
    describe('When skipped', () => {
      it('Then it refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedDivergent();

        // Act + Assert
        expect(await codeOf(() => rebaseSkip(ctx))).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('rebaseAbort', () => {
  describe('Given a conflict stop', () => {
    describe('When aborted', () => {
      it('Then it restores the pre-rebase tip, reattaches HEAD, and leaves the branch reflog untouched', async () => {
        // Arrange
        const ctx = await seedConflict();
        const branchBefore = await reflogMessages(ctx, 'refs/heads/topic');

        // Act
        const result = await rebaseAbort(ctx);

        // Assert
        expect(result.headName).toBe('refs/heads/topic');
        expect(await headIsSymbolic(ctx)).toBe(true);
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(result.head);
        expect(await ctx.fs.readUtf8(work(ctx, 'f.txt'))).toBe('l1\nTOPIC\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (abort): returning to refs/heads/topic');
        // The branch never moved during the replay → no new branch reflog entry.
        expect(await reflogMessages(ctx, 'refs/heads/topic')).toEqual(branchBefore);
      });
    });
  });

  describe('Given no rebase in progress', () => {
    describe('When aborted', () => {
      it('Then it refuses with NO_OPERATION_IN_PROGRESS', async () => {
        // Arrange
        const { ctx } = await seedDivergent();

        // Act + Assert
        expect(await codeOf(() => rebaseAbort(ctx))).toBe('NO_OPERATION_IN_PROGRESS');
      });
    });
  });
});

describe('rebase edge cases', () => {
  describe('Given a commit that becomes empty only after replay (not a patch-id pre-drop)', () => {
    describe('When rebased', () => {
      it('Then it is dropped, not committed empty', async () => {
        // Arrange — topic adds x='v'; main adds x='v' AND y='w' in one commit, so
        // their patch-ids differ (no pre-drop), yet replaying topic's add onto main
        // yields no net change → it must drop as empty.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'x.txt', 'v\n', 'add x');
        // A real follow-up commit: the empty `add x` must release its index lock
        // before this one acquires it, else the replay deadlocks.
        await writeAddCommit(ctx, 'z.txt', 'z\n', 'add z');
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'x.txt'), 'v\n');
        await ctx.fs.writeUtf8(work(ctx, 'y.txt'), 'w\n');
        await add(ctx, ['x.txt', 'y.txt']);
        await commit(ctx, { message: 'add x and y', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert — only `add z` replayed; `add x` dropped as empty
        expect(result.kind).toBe('rebased');
        if (result.kind === 'rebased') expect(result.commits.length).toBe(1);
        expect(await ctx.fs.exists(work(ctx, 'z.txt'))).toBe(true);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head).not.toContain('rebase (pick): add x');
        expect(head).toContain('rebase (pick): add z');
      });
    });
  });

  describe('Given a dropped empty pick followed by a pick refused by an untracked file', () => {
    describe('When rebased', () => {
      it('Then the dropped pick is not recorded as rewritten', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'x.txt', 'v\n', 'add x');
        await writeAddCommit(ctx, 'collide.txt', 'from-topic\n', 'add collide');
        await ctx.fs.rm(work(ctx, 'collide.txt'));
        await add(ctx, [], { all: true });
        await commit(ctx, { message: 'remove collide', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'x.txt'), 'v\n');
        await ctx.fs.writeUtf8(work(ctx, 'y.txt'), 'w\n');
        await add(ctx, ['x.txt', 'y.txt']);
        await commit(ctx, { message: 'add x and y', author: FEAT_AUTHOR });
        await checkout(ctx, { rev: 'topic' });
        await ctx.fs.writeUtf8(work(ctx, 'collide.txt'), 'untracked collide\n');

        // Act
        const data = await dataOf(() => rebaseRun(ctx, { upstream: 'main' }));

        // Assert
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/rewritten-list`)).toBe(false);
      });
    });
  });

  describe('Given --onto a base that does not contain the fork point', () => {
    describe('When rebased', () => {
      it('Then only upstream..HEAD is replayed — the merge-base commit is excluded', async () => {
        // Arrange — main: R -> A -> B; topic forks at A and adds t1; newbase forks
        // at R (before A) and adds n1. `--onto newbase main` must replay only t1,
        // NOT A (the merge-base), so a.txt never appears on the result.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const root = await writeAddCommit(ctx, 'base.txt', 'base\n', 'R');
        await writeAddCommit(ctx, 'a.txt', 'a\n', 'A');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'b.txt', 'b\n', 'B');
        await branchCreate(ctx, { name: 'newbase', startPoint: root });
        await checkout(ctx, { rev: 'newbase' });
        await writeAddCommit(ctx, 'n1.txt', 'n1\n', 'n1');
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main', onto: 'newbase' });

        // Assert — t1 replayed onto newbase; a.txt (from the excluded merge-base) absent
        expect(result.kind).toBe('rebased');
        if (result.kind === 'rebased') expect(result.commits.length).toBe(1);
        expect(await ctx.fs.exists(work(ctx, 't1.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'n1.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(false);
      });
    });
  });

  interface SeededConflicts {
    readonly ctx: Context;
    readonly picks: ReadonlyArray<string>;
  }

  describe('Given the empty-commit policy file', () => {
    const POLICY = 'drop_redundant_commits';
    const policyExists = (ctx: Context): Promise<boolean> =>
      ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/${POLICY}`);
    const seedTwoConflicts = async (): Promise<SeededConflicts> => {
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'f.txt', 'l1\nl2\nl3\n', 'base');
      await branchCreate(ctx, { name: 'topic' });
      await checkout(ctx, { rev: 'topic' });
      const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
      const t2 = await writeAddCommit(ctx, 'f.txt', 'l1\nT2\nl3\n', 't2');
      const t3 = await writeAddCommit(ctx, 'f.txt', 'l1\nT2\nT3\n', 't3');
      await checkout(ctx, { rev: 'main' });
      await writeAddCommit(ctx, 'f.txt', 'l1\nM2\nM3\n', 'm1');
      await checkout(ctx, { rev: 'topic' });
      return { ctx, picks: [t1, t2, t3] };
    };
    const rebaseOptions = (picks: ReadonlyArray<string>, interactive: boolean) => ({
      upstream: 'main',
      ...(interactive
        ? { interactive: picks.map((oid) => ({ action: 'pick', oid }) as const) }
        : {}),
    });
    const stoppedOnFirstConflict = async (interactive: boolean): Promise<Context> => {
      const { ctx, picks } = await seedTwoConflicts();
      await rebaseRun(ctx, rebaseOptions(picks, interactive));
      return ctx;
    };
    const resolveConflict = async (ctx: Context): Promise<void> => {
      await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nR2\nM3\n');
      await add(ctx, ['f.txt']);
    };

    describe('When a flat rebase stops on a conflict', () => {
      it('Then drop_redundant_commits is written', async () => {
        // Arrange
        const { ctx, picks } = await seedTwoConflicts();
        const sut = rebaseRun;

        // Act
        await sut(ctx, rebaseOptions(picks, false));

        // Assert
        expect(await policyExists(ctx)).toBe(true);
      });
    });

    describe('When an interactive rebase stops on a conflict', () => {
      it('Then drop_redundant_commits is not written', async () => {
        // Arrange
        const { ctx, picks } = await seedTwoConflicts();
        const sut = rebaseRun;

        // Act
        await sut(ctx, rebaseOptions(picks, true));

        // Assert
        expect(await policyExists(ctx)).toBe(false);
      });
    });

    describe('When a flat rebase is continued into a second conflict', () => {
      it('Then the re-stop does not rewrite the policy file', async () => {
        // Arrange
        const ctx = await stoppedOnFirstConflict(false);
        await ctx.fs.rm(`${ctx.layout.gitDir}/rebase-merge/${POLICY}`);
        await resolveConflict(ctx);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await policyExists(ctx)).toBe(false);
      });
    });

    describe('When an interactive rebase is continued into a second conflict', () => {
      it('Then the re-stop leaves a seeded policy file in place', async () => {
        // Arrange
        const ctx = await stoppedOnFirstConflict(true);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/${POLICY}`, '');
        await resolveConflict(ctx);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await policyExists(ctx)).toBe(true);
      });
    });
  });

  describe('Given a continue whose next commit also conflicts', () => {
    describe('When it re-stops', () => {
      it('Then the rewritten-list carries every commit replayed so far', async () => {
        // Arrange — base f=l1/l2/l3; topic t1 adds a, t2 edits l2, t3 edits l3; main
        // edits both l2 and l3, so t2 conflicts, then (after continue) t3 conflicts.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const t1 = await (async () => {
          await writeAddCommit(ctx, 'f.txt', 'l1\nl2\nl3\n', 'base');
          await branchCreate(ctx, { name: 'topic' });
          await checkout(ctx, { rev: 'topic' });
          return writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
        })();
        await writeAddCommit(ctx, 'f.txt', 'l1\nT2\nl3\n', 't2');
        await writeAddCommit(ctx, 'f.txt', 'l1\nT2\nT3\n', 't3');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nM2\nM3\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        const firstStop = await rebaseRun(ctx, { upstream: 'main' });
        expect(firstStop.kind).toBe('conflict'); // t2 conflicts on line 2
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nR2\nM3\n');
        await add(ctx, ['f.txt']);

        // Act — continue commits t2's resolution, then t3 conflicts → re-stop
        const reStop = await rebaseContinue(ctx);

        // Assert — re-stopped, rewritten-list maps both t1 and t2 to replayed oids
        expect(reStop.kind).toBe('conflict');
        const rewritten = await readMerge(ctx, 'rewritten-list');
        const lines = rewritten.trimEnd().split('\n');
        expect(lines.length).toBe(2);
        expect(lines[0]?.startsWith(t1)).toBe(true);
      });
    });
  });
});

describe('bindRebaseNamespace', () => {
  describe('Given the bound namespace', () => {
    describe('When each verb is called', () => {
      it('Then it runs the guard and forwards to the command', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        let guarded = 0;
        const sut = bindRebaseNamespace(ctx, () => {
          guarded += 1;
        });

        // Act
        const result = await sut.run({ upstream: 'main' });

        // Assert — run forwarded; the other verbs forward + throw (nothing in progress)
        expect(result.kind).toBe('rebased');
        await expect(sut.continue()).rejects.toThrow();
        await expect(sut.skip()).rejects.toThrow();
        await expect(sut.abort()).rejects.toThrow();
        expect(guarded).toBe(4);
        expect(Object.isFrozen(sut)).toBe(true);
      });
    });
  });
});

const dataReason = async (
  run: () => Promise<unknown>,
): Promise<{ code: string; reason?: string; option?: string }> => {
  try {
    await run();
    throw new Error('expected an error');
  } catch (err) {
    return (err as TsgitError).data as { code: string; reason?: string; option?: string };
  }
};

/** Linear main: base; c1, c2, c3 each adding an independent file. HEAD on main. */
const seedLinear = async (): Promise<{
  ctx: Context;
  base: ObjectId;
  c1: ObjectId;
  c2: ObjectId;
  c3: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
  const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
  const c2 = await writeAddCommit(ctx, '2.txt', '2\n', 'c2 subject');
  const c3 = await writeAddCommit(ctx, '3.txt', '3\n', 'c3 subject');
  return { ctx, base, c1, c2, c3 };
};

/** base f=L; c1 sets f=A; c2 sets f=B — reordering the two conflicts. */
const seedSameFile = async (): Promise<{
  ctx: Context;
  base: ObjectId;
  c1: ObjectId;
  c2: ObjectId;
}> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  const base = await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
  const c1 = await writeAddCommit(ctx, 'f.txt', 'A\n', 'c1 subject');
  const c2 = await writeAddCommit(ctx, 'f.txt', 'B\n', 'c2 subject');
  return { ctx, base, c1, c2 };
};

const mainTipOid = (ctx: Context): Promise<ObjectId> =>
  resolveRef(ctx, 'refs/heads/main' as RefName);

describe('rebaseRun (interactive)', () => {
  describe('Given an all-pick todo onto the fork', () => {
    describe('When run interactively with no edits', () => {
      it('Then it is a complete no-op — history oids unchanged, branch reflog untouched', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        const branchBefore = await reflogMessages(ctx, 'refs/heads/main');

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c3 },
          ],
        });

        // Assert
        expect(result).toEqual({
          kind: 'rebased',
          commits: [
            { source: c1, created: c1 },
            { source: c2, created: c2 },
            { source: c3, created: c3 },
          ],
        });
        expect(await mainTipOid(ctx)).toBe(c3);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (finish): returning to refs/heads/main');
        expect(head[1]).toBe(`rebase (start): checkout ${base}`);
        // The branch never moved, so the no-op ref update writes no reflog entry.
        expect(await reflogMessages(ctx, 'refs/heads/main')).toEqual(branchBefore);
      });
    });
  });

  describe('Given an edit stop followed by a pick whose parent-side blob only a patch would read', () => {
    describe('When the rebase is continued with nothing left to stop on', () => {
      it('Then it finishes without reading that blob', async () => {
        // Arrange — the pick fast-forwards from the edited commit, so only its new side is written.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'f.txt', 'base\n', 'base');
        const edited = await writeAddCommit(ctx, 'f.txt', 'parent side\n', 'c1 subject');
        const picked = await writeAddCommit(ctx, 'f.txt', 'picked\n', 'c2 subject');
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: edited },
            { action: 'pick', oid: picked },
          ],
        });
        const blob = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('parent side\n'),
          id: '' as ObjectId,
        });
        await ctx.fs.rm(`${ctx.layout.gitDir}/objects/${blob.slice(0, 2)}/${blob.slice(2)}`);
        const sut = rebaseContinue;

        // Act — a new context, as a new process: no object cache from the stop.
        const result = await sut(
          createContext({ ...ctx, deltaCache: createMemoryContext().deltaCache }),
        );

        // Assert
        expect(result).toEqual({
          kind: 'rebased',
          commits: [{ source: picked, created: picked }],
        });
      });
    });
  });

  describe('Given a second edit whose parent-side blob cannot be read', () => {
    const PARENT_SIDE = 'parent side\n';

    /** Stopped at the first edit; only the patch of the second one reads its parent's blob. */
    const seedSecondEdit = async () => {
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      const base = await writeAddCommit(ctx, 'f.txt', 'base\n', 'base');
      const first = await writeAddCommit(ctx, 'f.txt', PARENT_SIDE, 'c1 subject');
      const second = await writeAddCommit(ctx, 'f.txt', 'picked\n', 'c2 subject');
      await rebaseRun(ctx, {
        upstream: base,
        interactive: [
          { action: 'edit', oid: first },
          { action: 'edit', oid: second },
        ],
      });
      const blob = await blobOf(ctx, PARENT_SIDE);
      const path = `${ctx.layout.gitDir}/objects/${blob.slice(0, 2)}/${blob.slice(2)}`;
      return { ctx, second, path };
    };

    /** A new process: no object cache from the stop. */
    const restarted = (ctx: Context, fs: Context['fs'] = ctx.fs): Context =>
      createContext({ ...ctx, fs, deltaCache: createMemoryContext().deltaCache });

    describe('When the object is missing', () => {
      it('Then the second stop is written with an empty patch before the refusal', async () => {
        // Arrange
        const { ctx, second, path } = await seedSecondEdit();
        await ctx.fs.rm(path);
        const sut = rebaseContinue;

        // Act
        const result = await errorDataOf(() => sut(restarted(ctx)));

        // Assert
        expect(result).toMatchObject({ code: 'OBJECT_NOT_FOUND' });
        expect(await readMerge(ctx, 'stopped-sha')).toBe(`${second}\n`);
        expect(await readMerge(ctx, 'patch')).toBe('');
      });
    });

    describe('When the read fails for a reason the library does not name', () => {
      it('Then that failure is thrown as it is', async () => {
        // Arrange
        const { ctx, second, path } = await seedSecondEdit();
        const failure = new Error('disk');
        const read = async (asked: string): Promise<Uint8Array> => {
          if (asked === path) throw failure;
          return ctx.fs.read(asked);
        };
        const sut = rebaseContinue;

        // Act
        const result = await sut(restarted(ctx, { ...ctx.fs, read })).catch(
          (error: unknown) => error,
        );

        // Assert
        expect(result).toBe(failure);
        expect(await readMerge(ctx, 'stopped-sha')).not.toBe(`${second}\n`);
      });
    });
  });

  describe('Given a drop instruction', () => {
    describe('When the tip commit is dropped', () => {
      it('Then the branch ends at the folded predecessor with a finish reflog', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'pick', oid: c2 },
            { action: 'drop', oid: c3 },
          ],
        });

        // Assert
        expect(result).toEqual({
          kind: 'rebased',
          commits: [
            { source: c1, created: c1 },
            { source: c2, created: c2 },
          ],
        });
        expect(await mainTipOid(ctx)).toBe(c2);
        const branch = await reflogMessages(ctx, 'refs/heads/main');
        expect(branch[0]).toBe(`rebase (finish): refs/heads/main onto ${base}`);
      });
    });

    describe('When a middle commit is dropped', () => {
      it('Then the survivor after it is cherry-picked onto the kept predecessor', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'drop', oid: c2 },
            { action: 'pick', oid: c3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await mainTipOid(ctx);
        const tipData = await readCommit(ctx, tip);
        expect(tipData.parents).toEqual([c1]); // reparented off c1, skipping c2
        expect(tipData.message).toBe('c3 subject\n');
        expect(tip).not.toBe(c3); // new oid (new committer + parent)
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe('rebase (pick): c3 subject');
      });
    });
  });

  describe('Given a reorder of independent commits', () => {
    describe('When the two picks are swapped', () => {
      it('Then both replay cleanly with the new order on a fresh chain', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c1 },
          ],
        });

        // Assert — tip is c1 replayed atop a replayed c2
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n');
        const parent = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(parent.message).toBe('c2 subject\n');
      });
    });
  });

  describe('Given a reorder that conflicts', () => {
    describe('When the conflicting pick is applied first', () => {
      it('Then it stops with a conflict and persists the rebase-merge state', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedSameFile();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c1 },
          ],
        });

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind === 'conflict') {
          expect(result.commit).toBe(c2);
          expect(result.remaining).toBe(1);
        }
        expect(await readMerge(ctx, 'done')).toBe(`pick ${c2} # c2 subject\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${c1} # c1 subject\n`);
      });
    });
  });

  describe('Given a todo whose instructions all drop', () => {
    describe('When every instruction is a drop', () => {
      it('Then it finishes with main at onto', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'drop', oid: c2 },
            { action: 'drop', oid: c3 },
          ],
        });

        // Assert
        expect(result).toEqual({ kind: 'rebased', commits: [] });
        expect(await mainTipOid(ctx)).toBe(base);
        expect((await reflogMessages(ctx, 'HEAD'))[0]).toBe(
          'rebase (finish): returning to refs/heads/main',
        );
      });
    });
  });

  describe('Given a todo naming a commit outside the replayed range', () => {
    describe('When the only instruction picks the onto commit itself', () => {
      it('Then it stops on the empty pick', async () => {
        // Arrange
        const { ctx, base } = await seedLinear();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: base,
          interactive: [{ action: 'pick', oid: base }],
        });

        // Assert
        expect(result).toEqual({ kind: 'empty', commit: base, remaining: 0 });
      });
    });
  });

  describe('Given an empty todo', () => {
    describe('When the list is empty', () => {
      it('Then it refuses with nothing to do before any write', async () => {
        // Arrange
        const { ctx, base } = await seedLinear();
        const sut = rebaseRun;

        // Act
        const data = await dataReason(() => sut(ctx, { upstream: base, interactive: [] }));

        // Assert
        expect(data).toEqual({
          code: 'INVALID_OPTION',
          option: 'interactive',
          reason: 'nothing to do',
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
      });
    });
  });
});

describe('rebaseRun (interactive reword)', () => {
  describe('Given a reword whose base fast-forwards', () => {
    describe('When the tip is reworded after a folded prefix', () => {
      it('Then it fast-forwards then amends the message (two reflog entries)', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'pick', oid: c2 },
            { action: 'reword', oid: c3, message: 'c3 reworded' },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c3 reworded\n');
        expect(tip.parents).toEqual([c2]); // base preserved by the fast-forward
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (finish): returning to refs/heads/main');
        expect(head[1]).toBe('rebase (reword): c3 reworded');
        expect(head[2]).toBe('rebase: fast-forward');
      });
    });
  });

  describe('Given a reword and a post-rewrite hook', () => {
    describe('When the reword keeps the message', () => {
      it('Then post-rewrite amend maps the picked commit to HEAD', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        const c2 = await writeAddCommit(ctx, '2.txt', '2\n', 'c2 subject');
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'reword', oid: c2, message: 'c2 subject' },
          ],
        });

        // Assert
        const tip = await mainTipOid(ctx);
        expect(amendRewrites(runner).map((call) => call.stdin)).toEqual([`${c2} ${tip}\n`]);
      });
    });

    describe('When the reword changes the message', () => {
      it('Then post-rewrite amend maps the picked commit to the reworded HEAD', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        const c2 = await writeAddCommit(ctx, '2.txt', '2\n', 'c2 subject');
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'reword', oid: c2, message: 'new subject' },
          ],
        });

        // Assert
        const tip = await mainTipOid(ctx);
        expect(amendRewrites(runner).map((call) => call.stdin)).toEqual([`${c2} ${tip}\n`]);
        expect((await readCommit(ctx, tip)).message).toBe('new subject\n');
      });
    });
  });

  describe('Given a reword whose base does not fast-forward', () => {
    describe('When a commit is dropped before the reworded commit', () => {
      it('Then it cherry-picks (reword:orig) then amends (reword:new)', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'pick', oid: c2 },
            { action: 'reword', oid: c3, message: 'c3 reworded' },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c3 reworded\n');
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[1]).toBe('rebase (reword): c3 reworded'); // the amend
        expect(head[2]).toBe('rebase (reword): c3 subject'); // the cherry-pick (original subject)
      });
    });
  });

  describe('Given a reword without a message', () => {
    describe('When the instruction omits the message', () => {
      it('Then it refuses with INVALID_OPTION', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();

        // Act
        const result = await dataReason(() =>
          rebaseRun(ctx, { upstream: base, interactive: [{ action: 'reword', oid: c1 }] }),
        );

        // Assert
        expect(result.code).toBe('INVALID_OPTION');
        expect(result.option).toBe('interactive');
        expect(result.reason).toContain('reword requires a message');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
      });
    });
  });
});

const rebaseRewriteCall = (call: ScriptedHookCall): boolean =>
  call.name === 'post-rewrite' && call.args[0] === 'rebase';

const seedScriptedReword = async (
  script: Partial<Record<HookName, HookScript>>,
): Promise<{
  ctx: Context;
  log: ScriptedHookCall[];
  base: ObjectId;
  c1: ObjectId;
  c2: ObjectId;
}> => {
  let ctx!: Context;
  const { runner, log } = scriptedHookRunner(() => ctx, script);
  ctx = createMemoryContext({ hooks: runner });
  await init(ctx);
  await setUser(ctx);
  const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
  const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
  const c2 = await writeAddCommit(ctx, '2.txt', '2\n', 't2 subject');
  log.length = 0;
  return { ctx, log, base, c1, c2 };
};

describe('rebaseRun (interactive reword commit hooks)', () => {
  describe('Given a reword with every commit hook wired', () => {
    describe('When the reword supplies a new message', () => {
      it('Then the amend fires pre-commit, prepare-commit-msg, commit-msg, post-commit, post-rewrite in order', async () => {
        // Arrange
        const { ctx, log, base, c1, c2 } = await seedScriptedReword({});
        const sut = rebaseRun;
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'reword', oid: c2, message: 'new subject' },
          ],
        });

        // Assert
        const amendHooks = log.filter(
          (call) =>
            call.name !== 'pre-rebase' && call.name !== 'post-checkout' && !rebaseRewriteCall(call),
        );
        expect(amendHooks.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          { name: 'pre-commit', args: [], file: undefined },
          {
            name: 'prepare-commit-msg',
            args: [editMsg, 'commit', 'HEAD'],
            file: 't2 subject\n',
          },
          { name: 'commit-msg', args: [editMsg], file: 'new subject\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['amend'], file: undefined },
        ]);
      });
    });
  });

  describe('Given a pre-commit hook that stages a file', () => {
    describe('When a reword amends', () => {
      it('Then the reworded commit holds the staged file', async () => {
        // Arrange
        const stage: HookScript = {
          effect: async (ctx) => {
            await ctx.fs.writeUtf8(work(ctx, 'z.txt'), 'z\n');
            await add(ctx, ['z.txt']);
          },
        };
        const { ctx, base, c1, c2 } = await seedScriptedReword({ 'pre-commit': stage });
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'reword', oid: c2, message: 'new subject' },
          ],
        });

        // Assert
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        const tree = await readObject(ctx, tip.tree);
        const names = tree.type === 'tree' ? tree.entries.map((entry) => entry.name) : [];
        expect(names).toContain('z.txt');
      });
    });
  });

  describe('Given a reword reached after an edit stop is continued', () => {
    describe('When prepare-commit-msg rewrites the message', () => {
      it('Then the reworded commit carries the rewrite', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedScriptedReword({
          'prepare-commit-msg': { rewrite: 'rewritten by prepare-commit-msg' },
        });
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'reword', oid: c2, message: 'dropped across the stop' },
          ],
        });
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('rewritten by prepare-commit-msg\n');
      });
    });
  });

  describe('Given a commit-msg hook that rewrites the message', () => {
    describe('When a reword amends', () => {
      it('Then the commit and the reflog carry the rewrite', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedScriptedReword({
          'commit-msg': { rewrite: 'rewritten by commit-msg' },
        });
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'reword', oid: c2, message: 'new subject' },
          ],
        });

        // Assert
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('rewritten by commit-msg\n');
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe(
          'rebase (reword): rewritten by commit-msg',
        );
      });
    });
  });

  describe('Given no hook runner is wired', () => {
    describe('When a reword supplies a message', () => {
      it('Then the supplied message lands', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [{ action: 'reword', oid: c1, message: 'new subject' }],
        });

        // Assert
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('new subject\n');
      });
    });
  });

  describe.each(['pre-commit', 'prepare-commit-msg', 'commit-msg'] as const)(
    'Given a %s hook that exits 1',
    (hook) => {
      describe('When a reword amends', () => {
        it('Then it throws HOOK_FAILED after stopping on the picked commit', async () => {
          // Arrange
          const script: Partial<Record<HookName, HookScript>> = {};
          const { ctx, log, base, c1, c2 } = await seedScriptedReword(script);
          script[hook] = { exitCode: 1 };
          const sut = rebaseRun;

          // Act
          const data = await dataOf(() =>
            sut(ctx, {
              upstream: base,
              interactive: [
                { action: 'pick', oid: c1 },
                { action: 'reword', oid: c2, message: 'new subject' },
              ],
            }),
          );

          // Assert
          expect(data).toMatchObject({ code: 'HOOK_FAILED', hook, exitCode: 1 });
          expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c2);
          expect(await readMerge(ctx, 'stopped-sha')).toBe(`${c2}\n`);
          expect(await readMerge(ctx, 'amend')).toBe(`${c2}\n`);
          expect(log.at(-1)?.name).toBe(hook);
        });
      });
    },
  );

  describe('Given a commit-msg hook that empties the message', () => {
    describe('When a reword amends', () => {
      it('Then it stops on the picked commit and throws EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        const { ctx, base, c1, c2 } = await seedScriptedReword(script);
        script['commit-msg'] = { rewrite: '' };
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() =>
          sut(ctx, {
            upstream: base,
            interactive: [
              { action: 'pick', oid: c1 },
              { action: 'reword', oid: c2, message: 'new subject' },
            ],
          }),
        );

        // Assert
        expect(data).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c2);
        expect(await readMerge(ctx, 'stopped-sha')).toBe(`${c2}\n`);
        expect(await readMerge(ctx, 'done')).toBe(
          `pick ${c1} # c1 subject\nreword ${c2} # t2 subject\n`,
        );
      });
    });
  });

  describe('Given a reword stopped by a refusing hook that is healed', () => {
    describe('When the rebase continues', () => {
      it('Then the picked commit stays and no amend rewrite is reported', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        const { ctx, log, base, c1, c2 } = await seedScriptedReword(script);
        script['commit-msg'] = { exitCode: 1 };
        await dataOf(() =>
          rebaseRun(ctx, {
            upstream: base,
            interactive: [
              { action: 'pick', oid: c1 },
              { action: 'reword', oid: c2, message: 'new subject' },
            ],
          }),
        );
        delete script['commit-msg'];
        log.length = 0;
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const rewrites = log.filter((call) => call.name === 'post-rewrite');
        expect(rewrites.map((call) => call.args)).toEqual([['rebase']]);
        expect(rewrites[0]?.stdin.split('\n')).toContain(`${c2} ${c2}`);
        expect(await mainTipOid(ctx)).toBe(c2);
      });
    });
  });

  describe('Given a hook runner that rejects with a plain error', () => {
    describe('When a reword amends', () => {
      it('Then that same error escapes and no stop is written', async () => {
        // Arrange
        const boom = new Error('runner crashed');
        let ctx!: Context;
        const { runner } = scriptedHookRunner(() => ctx);
        const failing: HookRunner = {
          run: async (request) => {
            if (request.name === 'pre-commit' && armed) throw boom;
            return runner.run(request);
          },
        };
        let armed = false;
        ctx = createMemoryContext({ hooks: failing });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        armed = true;
        const sut = rebaseRun;

        // Act
        const outcome = await sut(ctx, {
          upstream: base,
          interactive: [{ action: 'reword', oid: c1, message: 'new subject' }],
        }).catch((err: unknown) => err);

        // Assert
        expect(outcome).toBe(boom);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/stopped-sha`)).toBe(false);
      });
    });
  });
});

describe('rebaseRun (interactive) — empty reword/squash message', () => {
  describe('Given a reword whose message cleans to empty', () => {
    describe('When run', () => {
      it('Then it refuses with INVALID_OPTION before any state change', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        const before = await mainTipOid(ctx);

        // Act
        const result = await dataReason(() =>
          rebaseRun(ctx, {
            upstream: base,
            interactive: [{ action: 'reword', oid: c1, message: '   \n  \n' }],
          }),
        );

        // Assert
        expect(result.code).toBe('INVALID_OPTION');
        expect(result.option).toBe('interactive');
        expect(result.reason).toContain('reword message must not be empty');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await mainTipOid(ctx)).toBe(before); // HEAD never moved
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });
  });

  describe('Given a squash whose inline message cleans to empty', () => {
    describe('When run after a leading pick', () => {
      it('Then it refuses with INVALID_OPTION before any state change', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        const before = await mainTipOid(ctx);

        // Act
        const result = await dataReason(() =>
          rebaseRun(ctx, {
            upstream: base,
            interactive: [
              { action: 'pick', oid: c1 },
              { action: 'squash', oid: c2, message: '\n\n' },
            ],
          }),
        );

        // Assert
        expect(result.code).toBe('INVALID_OPTION');
        expect(result.option).toBe('interactive');
        expect(result.reason).toContain('squash message must not be empty');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await mainTipOid(ctx)).toBe(before);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });
  });

  describe('Given a fixup carrying an empty message', () => {
    describe('When run after a leading pick', () => {
      it('Then the empty message is ignored (fixup discards it) and the rebase succeeds', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act — fixup never consumes its message, so an empty one is not a refusal
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'fixup', oid: c2, message: '\n\n' },
          ],
        });

        // Assert — c2 folds into c1, keeping c1's message; no INVALID_OPTION
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n');
      });
    });
  });
});

describe('rebaseContinue (edit stop amend hooks)', () => {
  const stopAtEdit = async (script: Partial<Record<HookName, HookScript>>) => {
    const seeded = await seedScriptedReword(script);
    await rebaseRun(seeded.ctx, {
      upstream: seeded.base,
      interactive: [
        { action: 'pick', oid: seeded.c1 },
        { action: 'edit', oid: seeded.c2 },
      ],
    });
    await seeded.ctx.fs.writeUtf8(work(seeded.ctx, 'extra.txt'), 'extra\n');
    await add(seeded.ctx, ['extra.txt']);
    seeded.log.length = 0;
    return seeded;
  };

  describe('Given staged changes at an edit stop', () => {
    describe('When the rebase continues', () => {
      it('Then prepare-commit-msg and post-commit fire for the amend, in git order', async () => {
        // Arrange
        const { ctx, log } = await stopAtEdit({});
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const amendHooks = log.filter((call) => !rebaseRewriteCall(call));
        expect(amendHooks.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          { name: 'prepare-commit-msg', args: [editMsg, 'message'], file: 't2 subject\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['amend'], file: undefined },
        ]);
      });
    });
  });

  describe('Given the message of an edit stop rewritten by hand', () => {
    describe('When the rebase continues over staged changes', () => {
      it('Then the amend commits that text without its comments and blank runs', async () => {
        // Arrange
        const { ctx, log } = await stopAtEdit({});
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/rebase-merge/message`,
          '\n\nhand  \n\n\n# note\nbody\n\n',
        );
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const result = await readCommit(ctx, await mainTipOid(ctx));
        expect(result.message).toBe('hand\n\nbody\n');
        expect(log.find(({ name }) => name === 'prepare-commit-msg')?.file).toBe(
          'hand\n\n# note\nbody\n',
        );
      });
    });
  });

  describe('Given a prepare-commit-msg hook that refuses', () => {
    describe('When the rebase continues over staged changes at an edit stop', () => {
      it('Then it throws HOOK_FAILED and the stop is kept at the edited commit', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        const { ctx, c2 } = await stopAtEdit(script);
        script['prepare-commit-msg'] = { exitCode: 1 };
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({ code: 'HOOK_FAILED', hook: 'prepare-commit-msg' });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c2);
        expect(await readMerge(ctx, 'amend')).toBe(`${c2}\n`);
      });
    });
  });
});

describe('rebaseContinue (conflict resolution commit hooks)', () => {
  describe('Given a prepare-commit-msg hook that empties the resolution message', () => {
    describe('When the stopped pick is continued', () => {
      const stopped = async () => {
        const script: Partial<Record<HookName, HookScript>> = {};
        let ctx!: Context;
        const { runner } = scriptedHookRunner(() => ctx, script);
        ctx = createMemoryContext({ hooks: runner });
        const seeded = await seedTopicConflictOn(ctx);
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [{ action: 'pick', oid: seeded.t2 }],
        });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);
        return { ctx, script, t2: seeded.t2 };
      };

      it('Then it throws EMPTY_COMMIT_MESSAGE and keeps the stopped commit', async () => {
        // Arrange
        const { ctx, script, t2 } = await stopped();
        script['prepare-commit-msg'] = { rewrite: '' };
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(await readMerge(ctx, 'stopped-sha')).toBe(`${t2}\n`);
      });

      it('Then the refused stop resumes once the hook stops emptying the message', async () => {
        // Arrange
        const { ctx, script } = await stopped();
        script['prepare-commit-msg'] = { rewrite: '' };
        await dataOf(() => rebaseContinue(ctx));
        delete script['prepare-commit-msg'];
        const sut = rebaseContinue;

        // Act
        const resumed = await sut(ctx);

        // Assert
        expect(resumed.kind).toBe('rebased');
      });
    });
  });
});

/** topic off base: t1 (a.txt clean), t2 (f.txt=TOPIC), t3 (c.txt clean); main
 *  advances with m1 (f.txt=MAIN) — replaying t2 onto main conflicts. */
const seedTopicConflict = (hooks?: MemoryHookRunner): ReturnType<typeof seedTopicConflictOn> =>
  seedTopicConflictOn(createMemoryContext(hooks === undefined ? undefined : { hooks }));

const seedTopicConflictOn = async (
  ctx: Context,
): Promise<{
  ctx: Context;
  t1: ObjectId;
  t2: ObjectId;
  t3: ObjectId;
}> => {
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1 subject');
  const t2 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 't2 subject');
  const t3 = await writeAddCommit(ctx, 'c.txt', 'c\n', 't3 subject');
  await checkout(ctx, { rev: 'main' });
  await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, t1, t2, t3 };
};

/** topic off base: t1 (a.txt), t2 (b.txt), t3 (f.txt=TOPIC), t4 (c.txt + f.txt=T4); main
 *  advances with m1 (f.txt=MAIN) — replaying t3 or t4 onto main conflicts. */
const seedFourConflicting = (hooks?: HookRunner): ReturnType<typeof seedFourConflictingOn> =>
  seedFourConflictingOn(createMemoryContext(hooks === undefined ? undefined : { hooks }));

const seedFourConflictingOn = async (
  ctx: Context,
): Promise<{
  ctx: Context;
  t1: ObjectId;
  t2: ObjectId;
  t3: ObjectId;
  t4: ObjectId;
}> => {
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1 subject');
  const t2 = await writeAddCommit(ctx, 'b.txt', 'b\n', 't2 subject');
  const t3 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 't3 subject');
  await ctx.fs.writeUtf8(work(ctx, 'c.txt'), 'c\n');
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'T4\n');
  await add(ctx, ['c.txt', 'f.txt']);
  const t4 = (await commit(ctx, { message: 't4 subject', author: FEAT_AUTHOR })).id;
  await checkout(ctx, { rev: 'main' });
  await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, t1, t2, t3, t4 };
};

type Oids = { t1: ObjectId; t2: ObjectId; t3: ObjectId; t4: ObjectId };

const planOf = (
  lines: ReadonlyArray<string>,
  oids: Oids,
): ReadonlyArray<{ action: 'pick' | 'squash' | 'fixup'; oid: ObjectId }> =>
  lines.map((line) => {
    const [action, name] = line.split(' ') as ['pick' | 'squash' | 'fixup', keyof Oids];
    return { action, oid: oids[name] };
  });

describe('rebase — an edit stop whose todo lines carry no subject', () => {
  const stopSubjectless = async () => {
    const seeded = await seedLinear();
    const { ctx, base, c1, c2, c3 } = seeded;
    await rebaseRun(ctx, {
      upstream: base,
      interactive: [
        { action: 'pick', oid: c1 },
        { action: 'edit', oid: c2 },
        { action: 'pick', oid: c3 },
      ],
    });
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/done`, `pick ${c1}\nedit ${c2}\n`);
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/rebase-merge/git-rebase-todo`, `pick ${c3}\n`);
    return seeded;
  };

  describe('Given an edit stop whose done and todo lines carry no subject', () => {
    describe('When continue runs', () => {
      it('Then the rebase finishes with main at c3', async () => {
        // Arrange
        const { ctx, c3 } = await stopSubjectless();
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await mainTipOid(ctx)).toBe(c3);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When abort runs', () => {
      it('Then HEAD returns to refs/heads/main at c3', async () => {
        // Arrange
        const { ctx, c3 } = await stopSubjectless();
        const sut = rebaseAbort;

        // Act
        await sut(ctx);

        // Assert
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c3);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe('ref: refs/heads/main\n');
      });
    });
  });
});

describe('rebaseRun (interactive edit / continue / skip)', () => {
  describe('Given an edit instruction that fast-forwards', () => {
    describe('When run interactively', () => {
      it('Then it stops for amending with the amend marker at the edit commit', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'pick', oid: c2 },
          ],
        });

        // Assert
        expect(result).toEqual({ kind: 'stopped', commit: c1, remaining: 1 });
        expect(await readMerge(ctx, 'amend')).toBe(`${c1}\n`);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c1); // HEAD detached at the edit commit
      });
    });
  });

  describe('Given an edit that does not fast-forward', () => {
    describe('When a commit is dropped before it', () => {
      it('Then the produced (cherry-picked) commit is the amend target', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'edit', oid: c2 },
          ],
        });

        // Assert
        expect(result.kind).toBe('stopped');
        const amend = (await readMerge(ctx, 'amend')).trim() as ObjectId;
        expect(amend).not.toBe(c2); // reparented onto base, fresh oid
        expect((await readCommit(ctx, amend)).parents).toEqual([base]);
        // The non-fast-forward edit produces its commit via a labelled cherry-pick.
        expect((await reflogMessages(ctx, 'HEAD'))[0]).toBe('rebase (edit): c2 subject');
      });
    });
  });

  describe('Given an edit stop continued with no tree change', () => {
    describe('When continue is called without staging anything', () => {
      it('Then no new commit is made and the trailing pick fast-forwards', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'pick', oid: c2 },
          ],
        });

        // Act
        const result = await rebaseContinue(ctx);

        // Assert — both commits keep their original oids (a pure no-op edit)
        expect(result.kind).toBe('rebased');
        expect(await mainTipOid(ctx)).toBe(c2);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head).toContain('rebase: fast-forward'); // c2 fast-forwarded after the edit
      });
    });
  });

  describe('Given an edit stop continued after staging a change', () => {
    describe('When the working tree is amended then continued', () => {
      it('Then a new commit replaces the edit commit (rebase (continue) reflog)', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await ctx.fs.writeUtf8(work(ctx, 'extra.txt'), 'extra\n');
        await add(ctx, ['extra.txt']);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await mainTipOid(ctx);
        expect(tip).not.toBe(c1); // amended → new oid
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head).toContain('rebase (continue): c1 subject');
      });
    });
  });

  describe('Given an edit stop amended by a staged change and a post-rewrite hook', () => {
    describe('When continue is called', () => {
      it('Then post-rewrite amend maps the edited commit to the amended one', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await ctx.fs.writeUtf8(work(ctx, 'extra.txt'), 'extra\n');
        await add(ctx, ['extra.txt']);

        // Act
        await rebaseContinue(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect(amendRewrites(runner).map((call) => call.stdin)).toEqual([`${c1} ${tip}\n`]);
      });
    });
  });

  describe('Given an edit stop continued with no tree change and a post-rewrite hook', () => {
    describe('When continue is called', () => {
      it('Then post-rewrite still maps the edited commit to HEAD', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        const c2 = await writeAddCommit(ctx, '2.txt', '2\n', 'c2 subject');
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'pick', oid: c2 },
          ],
        });

        // Act
        await rebaseContinue(ctx);

        // Assert
        const result = rebaseRewrites(runner);
        expect(result.map((call) => call.stdin)).toEqual([`${c1} ${c1}\n${c2} ${c2}\n`]);
      });
    });
  });

  describe('Given an edit stop where the caller committed on top', () => {
    describe('When continued', () => {
      it('Then the caller commit is kept and the edited commit is not amended', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'pick', oid: c2 },
          ],
        });
        const extra = await writeAddCommit(ctx, 'extra.txt', 'extra\n', 'extra');

        // Act
        await rebaseContinue(ctx);

        // Assert
        const result = await readCommit(ctx, await mainTipOid(ctx));
        expect(result.message).toBe('c2 subject\n');
        expect(result.parents).toEqual([extra]);
        expect((await readCommit(ctx, extra)).parents).toEqual([c1]);
      });
    });
  });

  describe('Given an edit stop where the caller committed on top and staged more', () => {
    describe('When continued', () => {
      it('Then it refuses with WORKING_TREE_DIRTY naming the staged path', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await writeAddCommit(ctx, 'extra.txt', 'extra\n', 'extra');
        await ctx.fs.writeUtf8(work(ctx, 'extra.txt'), 'more\n');
        await add(ctx, ['extra.txt']);

        // Act
        const result = await dataOf(() => rebaseContinue(ctx));

        // Assert
        expect(result).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['extra.txt'],
          untracked: [],
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(true);
      });
    });
  });

  describe('Given an edit stop that is skipped', () => {
    describe('When skip is called', () => {
      it('Then the already-made edit commit is kept and the rest replays on top of it', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'pick', oid: c2 },
          ],
        });
        await ctx.fs.writeUtf8(work(ctx, 'scratch.txt'), 'discarded\n');
        await add(ctx, ['scratch.txt']);

        // Act
        const result = await rebaseSkip(ctx);

        // Assert — skip discards the staged change only; c1 stays, c2 fast-forwards onto it
        expect(result.kind).toBe('rebased');
        expect(await mainTipOid(ctx)).toBe(c2);
        expect((await readCommit(ctx, c2)).parents).toEqual([c1]);
        expect(await ctx.fs.exists(work(ctx, 'scratch.txt'))).toBe(false);
      });
    });
  });

  describe('Given an interactive rebase with a non-pick verb that conflicts', () => {
    describe('When the conflict is resolved and continued', () => {
      it('Then it commits the resolution and replays the remaining drop', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });
        expect(stop.kind).toBe('conflict');

        // Resolve the conflict
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert — t1 + resolved-t2 on main; t3 dropped
        expect(result.kind).toBe('rebased');
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (finish): returning to refs/heads/topic');
        expect(head[1]).toBe('rebase (continue): t2 subject');
      });
    });

    describe('When the resolution is committed by the caller and continued', () => {
      it('Then the caller commit stands in for the stopped pick', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });
        const manual = await writeAddCommit(ctx, 'f.txt', 'RESOLVED\n', 'manual');

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result).toEqual({ kind: 'rebased', commits: [] });
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(manual);
      });
    });

    describe.each(['fixup', 'squash'] as const)(
      'When a conflicted %s is amended into its group by hand and continued',
      (action) => {
        it('Then the hand-made message stands and the group state is dropped', async () => {
          // Arrange
          const { ctx, t1, t2, t3 } = await seedTopicConflict();
          await rebaseRun(ctx, {
            upstream: 'main',
            interactive: [
              { action: 'pick', oid: t1 },
              { action, oid: t2 },
              { action: 'pick', oid: t3 },
            ],
          });
          await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
          await add(ctx, ['f.txt']);
          await reset(ctx, { mode: 'soft', rev: 'HEAD~1' });
          const amended = (await commit(ctx, { message: 't1 by hand', author: FEAT_AUTHOR })).id;
          const sut = rebaseContinue;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.kind).toBe('rebased');
          const tip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
          expect((await readCommit(ctx, tip)).parents).toEqual([amended]);
          expect((await readCommit(ctx, amended)).message).toBe('t1 by hand\n');
        });
      },
    );

    describe('When a conflicted squash is amended by hand and the rebase stops again later', () => {
      it('Then the later stop carries no group state', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'edit', oid: t3 },
          ],
        });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);
        await reset(ctx, { mode: 'soft', rev: 'HEAD~1' });
        await commit(ctx, { message: 't1 by hand', author: FEAT_AUTHOR });
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('stopped');
        const present = async (name: string) =>
          ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/${name}`);
        expect(await present('current-fixups')).toBe(false);
        expect(await present('message-squash')).toBe(false);
      });
    });

    describe('When the conflict is skipped', () => {
      it('Then the conflicting commit is discarded and the rest replays', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });
        expect(stop.kind).toBe('conflict');

        // Act
        const result = await rebaseSkip(ctx);

        // Assert — t2 skipped, t3 dropped, only t1 replayed atop main
        expect(result.kind).toBe('rebased');
        const topicTip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        expect((await readCommit(ctx, topicTip)).message).toBe('t1 subject\n'); // t2/t3 gone
      });
    });
  });

  describe('Given a reword scheduled after a stop', () => {
    describe('When the inline message cannot survive the stop', () => {
      it('Then the reword keeps the original message (documented limitation)', async () => {
        // Arrange — edit c1 stops; the reword of c2 is in the remaining todo
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'reword', oid: c2, message: 'lost across the stop' },
          ],
        });

        // Act — continue with no change; the reword replays without its message
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c2 subject\n'); // original kept, not "lost across the stop"
      });
    });
  });
});

describe('rebaseRun (interactive squash / fixup)', () => {
  describe('Given a single squash', () => {
    describe('When the next commit is squashed into the previous', () => {
      it('Then one combined commit carries both messages on the base parent', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'squash', oid: c2 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n\nc2 subject\n');
        expect(tip.parents).toEqual([base]); // the group commit replaces c1, on base
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[1]).toBe('rebase (squash): c1 subject');
      });
    });
  });

  describe('Given a single fixup', () => {
    describe('When the next commit is fixed up into the previous', () => {
      it('Then the combined commit keeps only the base message', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'fixup', oid: c2 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n'); // c2's message dropped
        expect(tip.parents).toEqual([base]);
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[1]).toBe('rebase (fixup): c1 subject');
      });
    });
  });

  describe('Given a squash chain', () => {
    describe('When two commits squash into the first', () => {
      it('Then all three messages combine into one commit on base', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'squash', oid: c2 },
            { action: 'squash', oid: c3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n\nc2 subject\n\nc3 subject\n');
        expect(tip.parents).toEqual([base]);
        // The intermediate group commit (c2) carries the raw, uncleaned
        // template — only the final member's commit is cleaned.
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[2]).toBe('rebase (squash): # This is a combination of 2 commits.');
      });
    });
  });

  describe('Given a fixup chain', () => {
    describe('When two commits fix up into the first', () => {
      it('Then it produces the intermediate template reflog then the cleaned final', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'fixup', oid: c2 },
            { action: 'fixup', oid: c3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n'); // both fixups dropped
        const head = await reflogMessages(ctx, 'HEAD');
        expect(head[0]).toBe('rebase (finish): returning to refs/heads/main');
        expect(head[1]).toBe('rebase (fixup): c1 subject'); // final, cleaned
        expect(head[2]).toBe('rebase (fixup): # This is a combination of 2 commits.'); // intermediate
      });
    });
  });

  describe('Given a squash then a fixup', () => {
    describe('When the group mixes a kept and a skipped message', () => {
      it('Then the final message keeps the squash but drops the fixup', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'squash', oid: c2 },
            { action: 'fixup', oid: c3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n\nc2 subject\n'); // c3 (fixup) dropped
      });
    });
  });

  describe('Given a squash with an explicit combined message', () => {
    describe('When the squash carries an inline message', () => {
      it('Then the combined commit uses it verbatim', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'squash', oid: c2, message: 'merged c1 and c2' },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('merged c1 and c2\n');
      });
    });
  });

  describe('Given a squash with an explicit combined message followed by another member', () => {
    describe('When the later member carries no squash message of its own', () => {
      it.each([
        ['a fixup', { action: 'fixup' as const }],
        ['a fixup with an ignored message', { action: 'fixup' as const, message: 'ignored' }],
        ['a squash without a message', { action: 'squash' as const }],
      ])('Then %s keeps the earlier squash message', async (_label, later) => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'squash', oid: c2, message: 'merged c1 and c2' },
            { ...later, oid: c3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('merged c1 and c2\n');
      });
    });
  });

  describe('Given a leading squash', () => {
    describe('When the first non-drop instruction is a squash', () => {
      it('Then it refuses with the todo-invalid error (no previous commit)', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();

        // Act
        const result = await dataReason(() =>
          rebaseRun(ctx, { upstream: base, interactive: [{ action: 'squash', oid: c1 }] }),
        );

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [{ line: 1, action: 'squash', revision: c1, reason: 'no-previous-commit' }],
        });
      });
    });
  });

  describe('Given a squash whose meld conflicts', () => {
    describe('When the rebase stops on it', () => {
      it('Then amend records HEAD, the group commit the resolution amends', async () => {
        // Arrange
        const { ctx, t1, t2 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });

        // Assert
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await readMerge(ctx, 'amend')).toBe(`${head}\n`);
      });
    });

    describe('When the group base was rebased before the meld conflicted', () => {
      const stopped = async (hooks?: MemoryHookRunner) => {
        const seeded = await seedTopicConflict(hooks);
        await rebaseRun(seeded.ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: seeded.t1 },
            { action: 'squash', oid: seeded.t2 },
          ],
        });
        return seeded;
      };

      it('Then rewritten-pending names the base by its original oid and rewritten-list omits it', async () => {
        // Arrange
        const { ctx, t1 } = await stopped();
        const sut = readMerge;

        // Act
        const pending = await sut(ctx, 'rewritten-pending');

        // Assert
        expect(pending).toBe(`${t1}\n`);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/rewritten-list`)).toBe(false);
      });

      it('Then post-rewrite maps the base and the member to the combined commit', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, t1, t2 } = await stopped(runner);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);

        // Act
        await rebaseContinue(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const [call] = rebaseRewrites(runner);
        expect(call?.stdin).toBe(`${t1} ${tip}\n${t2} ${tip}\n`);
      });

      it('Then post-rewrite amend maps the rebased base to the resolution commit', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx } = await stopped(runner);
        const rebasedBase = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);

        // Act
        await rebaseContinue(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const [call] = amendRewrites(runner);
        expect(call?.stdin).toBe(`${rebasedBase} ${tip}\n`);
        expect(amendRewrites(runner)).toHaveLength(1);
      });
    });

    describe('When the group base was rebased and the meld is skipped', () => {
      it('Then post-rewrite maps the base and the skipped member to the kept group commit', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, t1, t2 } = await seedTopicConflict(runner);
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const [call] = rebaseRewrites(runner);
        expect(call?.stdin).toBe(`${t1} ${tip}\n${t2} ${tip}\n`);
      });
    });

    describe('When the meld is skipped', () => {
      it('Then the group commit at HEAD is kept, not dropped like an edit', async () => {
        // Arrange
        const { ctx, t1, t2 } = await seedTopicConflict();
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });
        const groupHead = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = rebaseSkip;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(groupHead);
      });
    });

    describe('When resolved and continued', () => {
      it('Then it commits the combined group and persists the group state at the stop', async () => {
        // Arrange — t1 clean onto main; squash t2 melds a conflicting f.txt
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const mainTip = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });

        // Assert — stopped on the squash meld with the full group state on disk
        expect(stop.kind).toBe('conflict');
        if (stop.kind === 'conflict') {
          expect(stop.commit).toBe(t2);
          expect(stop.remaining).toBe(1); // the trailing `drop t3`
        }
        expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${t2}`);
        // The picked t1 (group base) is pending its rewrite to the final group oid.
        expect((await readMerge(ctx, 'rewritten-pending')).trim()).toMatch(/^[0-9a-f]{40}$/);
        expect(await readMerge(ctx, 'message-squash')).toContain(
          '# This is a combination of 2 commits.',
        );
        // The backup todo is written once, on the fresh-run stop.
        const backup = `${ctx.layout.gitDir}/rebase-merge/git-rebase-todo.backup`;
        expect(await ctx.fs.exists(backup)).toBe(true);

        // Resolve, continue
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);
        const done = await rebaseContinue(ctx);

        // Assert — one combined commit (t1 + t2) replacing the base, on main's tip
        expect(done.kind).toBe('rebased');
        const topicTip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const combined = await readCommit(ctx, topicTip);
        expect(combined.message).toBe('t1 subject\n\nt2 subject\n');
        expect(combined.parents).toEqual([mainTip]); // group commit replaced t1', not stacked
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe('rebase (continue): t1 subject');
      });
    });
  });

  describe('Given a squash whose meld produces a distinct-types conflict', () => {
    describe('When the meld stops', () => {
      it('Then message and MERGE_MSG carry message-squash, with no conflicts list as git writes', async () => {
        // Arrange — base has `p` regular; t1 adds unrelated a.txt; t2 squashes
        // and changes `p` regular; main replaces `p` with a symlink.
        // Squash meld of t1+t2 onto main hits distinct-types on `p`.
        // In rebase, theirs = t2 → rename suffix is p~<t2-abbrev> (t2 sub).
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'p', 'base-p\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1 sub');
        const t2 = await writeAddCommit(ctx, 'p', 'topic-p\n', 't2 sub');
        await checkout(ctx, { rev: 'main' });
        // Replace p with a symlink on main
        await ctx.fs.rm(work(ctx, 'p'));
        await ctx.fs.symlink('link-tgt', work(ctx, 'p'));
        await add(ctx, ['p']);
        await commit(ctx, { message: 'main-symlink', author: FEAT_AUTHOR });
        // Checkout topic: must remove symlink so checkout can place regular file
        await ctx.fs.rm(work(ctx, 'p'));
        await checkout(ctx, { rev: 'topic' });

        // Act
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });

        // Assert — a meld stop keeps the combined message as is
        expect(stop.kind).toBe('conflict');
        const msg = await readMerge(ctx, 'message');
        expect(msg).toBe(await readMerge(ctx, 'message-squash'));
        expect(msg).not.toContain('# Conflicts:');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(msg);
      });
    });
  });

  describe('Given an interactive pick that produces a distinct-types conflict', () => {
    describe('When the step stops', () => {
      it('Then MERGE_MSG lists recorded paths from the distinct-types conflict', async () => {
        // Arrange — base has `p` regular; topic t1 changes `p` regular;
        // main replaces `p` with a symlink. Interactive pick of t1 conflicts.
        // In rebase, theirs = t1 → rename suffix is p~<t1-abbrev> (topic-change).
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'p', 'base-p\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'p', 'topic-p\n', 'topic-change');
        await checkout(ctx, { rev: 'main' });
        // Replace p with a symlink on main
        await ctx.fs.rm(work(ctx, 'p'));
        await ctx.fs.symlink('link-tgt', work(ctx, 'p'));
        await add(ctx, ['p']);
        await commit(ctx, { message: 'main-symlink', author: FEAT_AUTHOR });
        // Checkout topic: must remove symlink so checkout can place regular file
        await ctx.fs.rm(work(ctx, 'p'));
        await checkout(ctx, { rev: 'topic' });

        // Act
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [{ action: 'pick', oid: t1 }],
        });

        // Assert — conflict; message lists both recorded paths
        expect(stop.kind).toBe('conflict');
        const msg = await readMerge(ctx, 'message');
        expect(msg).toContain('# Conflicts:\n');
        expect(msg).toContain('#\tp\n');
        // The regular side (theirs = t1) is renamed p~<t1-abbrev> (topic-change)
        const abbrev = t1.slice(0, 7);
        expect(msg).toContain(`#\tp~${abbrev} (topic-change)\n`);
      });
    });
  });

  describe('Given a drop before a squash', () => {
    describe('When the squash becomes the first applied instruction', () => {
      it('Then it refuses with the todo-invalid error (no previous commit)', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act — dropping c1 leaves the squash with nothing to fold into
        const result = await dataReason(() =>
          rebaseRun(ctx, {
            upstream: base,
            interactive: [
              { action: 'drop', oid: c1 },
              { action: 'squash', oid: c2 },
            ],
          }),
        );

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [{ line: 2, action: 'squash', revision: c2, reason: 'no-previous-commit' }],
        });
      });
    });
  });

  describe('Given a leading fixup', () => {
    describe('When the first non-drop instruction is a fixup', () => {
      it('Then it refuses with the todo-invalid error (no previous commit)', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await dataReason(() =>
          rebaseRun(ctx, {
            upstream: base,
            interactive: [
              { action: 'fixup', oid: c1 },
              { action: 'pick', oid: c2 },
            ],
          }),
        );

        // Assert
        expect(result).toEqual({
          code: 'REBASE_TODO_INVALID',
          faults: [{ line: 1, action: 'fixup', revision: c1, reason: 'no-previous-commit' }],
        });
      });
    });
  });

  describe('Given a squash whose meld conflicts on the last line of its group', () => {
    describe('When the stop state is persisted', () => {
      it('Then SQUASH_MSG holds the combined draft, as message-squash does', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });

        // Assert
        const draft = await readMerge(ctx, 'message-squash');
        expect(draft).toContain('# This is a combination of 2 commits.');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(draft);
      });
    });
  });

  describe('Given a squash then a fixup whose meld conflicts on the last line', () => {
    describe('When the stop state is persisted', () => {
      it('Then SQUASH_MSG holds the combined draft, as the group holds a squash', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t3 },
            { action: 'fixup', oid: t2 },
          ],
        });

        // Assert
        const draft = await readMerge(ctx, 'message-squash');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(draft);
      });
    });
  });

  describe('Given a squash whose meld conflicted and a pick follows it', () => {
    describe('When the resolution is continued', () => {
      it('Then SQUASH_MSG is gone with the commit', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'pick', oid: t3 },
          ],
        });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a squash whose meld conflicts and a squash follows it', () => {
    describe('When the stop state is persisted', () => {
      it('Then no SQUASH_MSG is written, as the group is not closed', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'squash', oid: t3 },
          ],
        });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a prepare-commit-msg hook that refuses the last squash of a group', () => {
    describe('When the meld stops on it', () => {
      it('Then SQUASH_MSG holds the combined draft, as message-squash does', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        let ctx!: Context;
        const { runner } = scriptedHookRunner(() => ctx, script);
        ctx = createMemoryContext({ hooks: runner });
        const seeded = await seedTopicConflictOn(ctx);
        let seen = '';
        script['prepare-commit-msg'] = {
          exitCode: 1,
          effect: async (c) => {
            seen = await c.fs.readUtf8(`${c.layout.gitDir}/COMMIT_EDITMSG`);
          },
          refuseWhen: () => seen.includes('t3 subject'),
        };
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() =>
          sut(ctx, {
            upstream: 'main',
            interactive: [
              { action: 'pick', oid: seeded.t1 },
              { action: 'squash', oid: seeded.t3 },
            ],
          }),
        );

        // Assert
        expect(data).toMatchObject({ code: 'HOOK_FAILED', hook: 'prepare-commit-msg' });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(
          '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1 subject\n\n# This is the commit message #2:\n\nt3 subject\n',
        );
      });
    });
  });

  describe('Given a fixup in a group with no squash whose meld conflicts', () => {
    describe('When the stop state is persisted', () => {
      it('Then no SQUASH_MSG is written', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'fixup', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/SQUASH_MSG`)).toBe(false);
      });
    });
  });

  describe('Given a fixup whose meld conflicts', () => {
    describe('When the stop state is persisted', () => {
      it('Then message-squash marks the fixup body as skipped', async () => {
        // Arrange — t1 clean onto main; fixup t2 melds a conflicting f.txt
        const { ctx, t1, t2, t3 } = await seedTopicConflict();

        // Act
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'fixup', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });

        // Assert — the fixup member is commented out under the skip header
        expect(stop.kind).toBe('conflict');
        expect(await readMerge(ctx, 'current-fixups')).toBe(`fixup ${t2}`);
        expect(await readMerge(ctx, 'message-squash')).toContain(
          '# The commit message #2 will be skipped:',
        );
      });
    });
  });

  describe('Given a fixup that follows its pick and whose meld conflicts', () => {
    describe('When the stop state is persisted', () => {
      it("Then message-fixup holds the group base's message and message and MERGE_MSG carry message-squash", async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'fixup', oid: t2 },
            { action: 'drop', oid: t3 },
          ],
        });

        // Assert
        const squash = await readMerge(ctx, 'message-squash');
        expect(await readMerge(ctx, 'message-fixup')).toBe((await readCommit(ctx, t1)).message);
        expect(await readMerge(ctx, 'message')).toBe(squash);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(squash);
      });
    });
  });

  describe('Given a squash then a fixup whose meld conflicts', () => {
    describe('When the stop state is persisted', () => {
      it('Then no message-fixup is left, as a squash in the group drops it', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'fixup', oid: t3 },
          ],
        });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/message-fixup`)).toBe(false);
      });
    });
  });

  describe('Given a squash group whose second member conflicts', () => {
    describe('When the interactive rebase stops on that member', () => {
      it('Then the stop lists every melded member and the oid folded after the group base, in meld order', async () => {
        // Arrange — t3 (c.txt) melds cleanly into t1; t2 (f.txt) then conflicts with main
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t3 },
            { action: 'squash', oid: t2 },
          ],
        });

        // Assert
        const linesOf = async (name: string): Promise<ReadonlyArray<string>> =>
          (await readMerge(ctx, name)).trimEnd().split('\n');
        expect(await linesOf('current-fixups')).toEqual([`squash ${t3}`, `squash ${t2}`]);
        expect((await linesOf('rewritten-pending')).slice(1)).toEqual([t3]);
      });
    });
  });

  describe.each([
    {
      title: 'a squash then a fixup follow the skipped member',
      lines: ['pick t1', 'squash t3', 'fixup t4'],
      pending: (o: Oids) => `${o.t1}\n${o.t3}\n`,
      fixups: (o: Oids) => `fixup ${o.t4}`,
      messageSquash:
        '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1 subject\n' +
        '\n# The commit message #2 will be skipped:\n\n# t4 subject\n',
    },
    {
      title: 'a squash precedes the skipped member and a squash follows it',
      lines: ['pick t1', 'squash t2', 'squash t3', 'squash t4'],
      pending: (o: Oids) => `${o.t1}\n${o.t2}\n${o.t3}\n`,
      fixups: (o: Oids) => `squash ${o.t2}\nsquash ${o.t4}`,
      messageSquash:
        '# This is a combination of 3 commits.\n# This is the 1st commit message:\n\nt1 subject\n' +
        '\n# This is the commit message #2:\n\nt2 subject\n' +
        '\n# This is the commit message #3:\n\nt4 subject\n',
    },
    {
      title: 'a fixup precedes the skipped member and a fixup follows it',
      lines: ['pick t1', 'fixup t2', 'squash t3', 'fixup t4'],
      pending: (o: Oids) => `${o.t1}\n${o.t2}\n${o.t3}\n`,
      fixups: (o: Oids) => `fixup ${o.t2}\nfixup ${o.t4}`,
      messageSquash:
        '# This is a combination of 3 commits.\n# This is the 1st commit message:\n\nt1 subject\n' +
        '\n# The commit message #2 will be skipped:\n\n# t2 subject\n' +
        '\n# The commit message #3 will be skipped:\n\n# t4 subject\n',
    },
  ])('Given $title', ({ lines, fixups, pending, messageSquash }) => {
    describe('When the conflicted member is skipped and the next member conflicts', () => {
      it('Then current-fixups no longer lists the skipped member', async () => {
        // Arrange
        const seeded = await seedFourConflicting();
        const { ctx } = seeded;
        await rebaseRun(ctx, { upstream: 'main', interactive: planOf(lines, seeded) });
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await readMerge(ctx, 'current-fixups')).toBe(fixups(seeded));
      });

      it('Then rewritten-pending holds the group base, the earlier members and the skipped one', async () => {
        // Arrange
        const seeded = await seedFourConflicting();
        const { ctx } = seeded;
        await rebaseRun(ctx, { upstream: 'main', interactive: planOf(lines, seeded) });
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await readMerge(ctx, 'rewritten-pending')).toBe(pending(seeded));
      });

      it('Then message-squash numbers only the members that remain', async () => {
        // Arrange
        const seeded = await seedFourConflicting();
        const { ctx } = seeded;
        await rebaseRun(ctx, { upstream: 'main', interactive: planOf(lines, seeded) });
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await readMerge(ctx, 'message-squash')).toBe(messageSquash);
      });
    });
  });

  describe.each(['squash', 'fixup'] as const)(
    'Given a conflicted %s followed by another group member',
    (verb) => {
      describe('When the conflict is resolved and the rebase continues', () => {
        it('Then post-rewrite maps the whole group to the melded commit', async () => {
          // Arrange
          const runner = new MemoryHookRunner();
          const { ctx, t1, t2, t3 } = await seedTopicConflict(runner);
          await rebaseRun(ctx, {
            upstream: 'main',
            interactive: [
              { action: 'pick', oid: t1 },
              { action: verb, oid: t2 },
              { action: verb, oid: t3 },
            ],
          });
          await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'R\n');
          await add(ctx, ['f.txt']);
          const sut = rebaseContinue;

          // Act
          await sut(ctx);

          // Assert
          const tip = await resolveRef(ctx, 'HEAD' as RefName);
          const [call] = rebaseRewrites(runner);
          expect(call?.stdin).toBe(`${t1} ${tip}\n${t2} ${tip}\n${t3} ${tip}\n`);
        });
      });
    },
  );

  describe('Given a conflicted squash resolved and continued onto two edit stops', () => {
    describe('When the first edit stop is continued with a clean tree', () => {
      it('Then the second stop still carries the group message-squash, as git leaves it', async () => {
        // Arrange
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const t4 = await writeAddCommit(ctx, 'd.txt', 'd\n', 't4 subject');
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
            { action: 'edit', oid: t3 },
            { action: 'edit', oid: t4 },
          ],
        });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'R\n');
        await add(ctx, ['f.txt']);
        await rebaseContinue(ctx);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/message-squash`)).toBe(true);
      });
    });
  });

  describe('Given an interactive rebase stopped on an edit', () => {
    describe('When the stop is skipped', () => {
      it('Then post-rewrite maps the edited commit to HEAD, as git does', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1 subject');
        const t2 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 't2 subject');
        const t3 = await writeAddCommit(ctx, 'c.txt', 'c\n', 't3 subject');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'drop', oid: t2 },
            { action: 'edit', oid: t3 },
          ],
        });
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const parent = (await readCommit(ctx, tip)).parents[0];
        const stdin = runner.calls
          .filter((call) => call.name === 'post-rewrite')
          .map((call) => call.stdin);
        expect(stdin).toEqual([`${t1} ${parent}\n${t3} ${tip}\n`]);
      });
    });
  });

  describe('Given a squash that melds into a folded base', () => {
    describe('When the meld conflicts before any in-loop pick runs', () => {
      it('Then rewritten-pending carries the folded base oid', async () => {
        // Arrange — main: g0→gO; topic off gO adds a (f=A, folds onto gO),
        // m (f=M), z (f=Z). Squashing z melds it onto the folded a and
        // conflicts on f.txt (base m vs ours a vs theirs z), so the group's
        // only pending oid is the folded base itself.
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'g.txt', '0\n', 'g0');
        await writeAddCommit(ctx, 'g.txt', 'O\n', 'gO');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const a = await writeAddCommit(ctx, 'f.txt', 'A\n', 'A subject');
        const m = await writeAddCommit(ctx, 'f.txt', 'M\n', 'M subject');
        const z = await writeAddCommit(ctx, 'f.txt', 'Z\n', 'Z subject');

        // Act
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: a },
            { action: 'drop', oid: m },
            { action: 'squash', oid: z },
          ],
        });

        // Assert — the folded a (verbatim oid) is the lone pending rewrite
        expect(stop.kind).toBe('conflict');
        if (stop.kind === 'conflict') expect(stop.commit).toBe(z);
        expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${z}`);
        expect((await readMerge(ctx, 'rewritten-pending')).trim()).toBe(a);
      });
    });
  });

  describe('Given a fixup group ended by a trailing pick', () => {
    describe('When a pick follows the melded fixup', () => {
      it('Then the group commit takes the cleaned message, not the raw template', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();

        // Act — c1 folds, c2 fixes up into it (the group ends here, before c3)
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'fixup', oid: c2 },
            { action: 'pick', oid: c3 },
          ],
        });

        // Assert — c3's parent is the cleaned group commit (c2's body dropped)
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c3 subject\n');
        const group = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(group.message).toBe('c1 subject\n');
      });
    });
  });

  describe('Given a fixup carrying an inline message', () => {
    describe('When the fixup melds into the base', () => {
      it('Then the inline message is ignored (only the base message survives)', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();

        // Act
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'fixup', oid: c2, message: 'ignored by fixup' },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(tip.message).toBe('c1 subject\n');
      });
    });
  });
});

describe('rebaseRun (interactive, detached HEAD)', () => {
  describe('Given a detached HEAD whose interactive replay conflicts', () => {
    describe('When the conflicting pick stops', () => {
      it('Then head-name records "detached HEAD"', async () => {
        // Arrange — detach at the topic tip, then replay its commits onto main
        const { ctx, t1, t2 } = await seedTopicConflict();
        await checkout(ctx, { rev: t2 });

        // Act — t2 conflicts with main's f.txt
        const result = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
          ],
        });

        // Assert
        expect(result.kind).toBe('conflict');
        expect((await readMerge(ctx, 'head-name')).trimEnd()).toBe('detached HEAD');
      });
    });
  });
});

describe('rebase — hooks', () => {
  /** seedDivergent, but on a hook-wired Context. */
  const seedDivergentHooked = async (runner: MemoryHookRunner): Promise<Context> => {
    const ctx = createMemoryContext({ hooks: runner });
    await init(ctx);
    await setUser(ctx);
    await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
    await branchCreate(ctx, { name: 'topic' });
    await checkout(ctx, { rev: 'topic' });
    await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
    await writeAddCommit(ctx, 't2.txt', 't2\n', 't2');
    await checkout(ctx, { rev: 'main' });
    await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
    await checkout(ctx, { rev: 'topic' });
    return ctx;
  };

  /** The post-rewrite stdin tsgit must send: one `<source> <created>` line per replayed commit. */
  const expectedRewriteStdin = (result: Awaited<ReturnType<typeof rebaseRun>>): string => {
    if (result.kind !== 'rebased') throw new Error('expected rebased');
    return result.commits.map((c) => `${c.source} ${c.created}\n`).join('');
  };

  describe('Given a pre-rebase hook that exits non-zero', () => {
    describe('When rebaseRun', () => {
      it('Then it throws HOOK_FAILED and no ref moved', async () => {
        // Arrange
        const runner = new MemoryHookRunner({
          'pre-rebase': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'blocked' },
        });
        const ctx = await seedDivergentHooked(runner);
        const topicBefore = await resolveRef(ctx, 'refs/heads/topic' as RefName);

        // Act
        let caught: unknown;
        try {
          await rebaseRun(ctx, { upstream: 'main' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'HOOK_FAILED',
          hook: 'pre-rebase',
          exitCode: 1,
          stderr: 'blocked',
        });
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(topicBefore);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a pre-rebase hook that passes', () => {
    describe('When rebaseRun', () => {
      it('Then the rebase proceeds and pre-rebase fired with the upstream argument', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = await seedDivergentHooked(runner);

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        expect(result.kind).toBe('rebased');
        const preRebase = runner.calls.filter((c) => c.name === 'pre-rebase');
        expect(preRebase).toHaveLength(1);
        expect(preRebase[0]?.args).toEqual(['main']);
      });
    });
  });

  describe('Given a flat rebase of topic onto main', () => {
    describe('When run starts', () => {
      it('Then post-checkout fires once with orig head, onto and 1 after pre-rebase', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = await seedDivergentHooked(runner);
        const origHead = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const onto = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const fired = runner.calls.length;

        // Act
        await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        const started = runner.calls.slice(fired);
        expect(started.map((call) => call.name).slice(0, 2)).toEqual([
          'pre-rebase',
          'post-checkout',
        ]);
        const checkouts = started.filter((call) => call.name === 'post-checkout');
        expect(checkouts.map((call) => call.args)).toEqual([[origHead, onto, '1']]);
      });
    });
  });

  describe('Given a rebaseMerges run of topic onto main', () => {
    describe('When it starts', () => {
      it('Then post-checkout fires once with orig head, onto and 1 after pre-rebase', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = await seedDivergentHooked(runner);
        const origHead = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const onto = await resolveRef(ctx, 'refs/heads/main' as RefName);
        const fired = runner.calls.length;

        // Act
        await rebaseRun(ctx, { upstream: 'main', rebaseMerges: true });

        // Assert
        const started = runner.calls.slice(fired);
        expect(started.map((call) => call.name).slice(0, 2)).toEqual([
          'pre-rebase',
          'post-checkout',
        ]);
        const checkouts = started.filter((call) => call.name === 'post-checkout');
        expect(checkouts.map((call) => call.args)).toEqual([[origHead, onto, '1']]);
      });
    });
  });

  describe('Given an interactive run whose first pick folds', () => {
    describe('When it starts', () => {
      it('Then post-checkout fires with orig head, the folded head and 1', async () => {
        // Arrange
        const { ctx, log, base, c1, c2 } = await seedScriptedReword({});
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'drop', oid: c2 },
          ],
        });

        // Assert
        const checkouts = log.filter((call) => call.name === 'post-checkout');
        expect(checkouts.map((call) => call.args)).toEqual([[c2, c1, '1']]);
      });
    });
  });

  describe('Given a finished plain rebase', () => {
    describe('When rebaseRun completes', () => {
      it('Then post-rewrite fires with the rebase label and the rewritten-pair stdin', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = await seedDivergentHooked(runner);

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert
        const postRewrite = rebaseRewrites(runner);
        expect(postRewrite).toHaveLength(1);
        expect(postRewrite[0]?.args).toEqual(['rebase']);
        expect(postRewrite[0]?.stdin).toBe(expectedRewriteStdin(result));
      });
    });
  });

  describe('Given a finished interactive rebase that rewrites a commit', () => {
    describe('When rebaseRun completes interactively', () => {
      it('Then post-rewrite fires with the rebase label and the rewritten-pair stdin', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
        const c1 = await writeAddCommit(ctx, 'f.txt', 'A\n', 'c1 subject');
        const c2 = await writeAddCommit(ctx, 'f.txt', 'B\n', 'c2 subject');

        // Act — reword c1 (genuine rewrite), pick c2 atop it.
        const result = await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'reword', oid: c1, message: 'reworded c1' },
            { action: 'pick', oid: c2 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        // An interactive rebase always does work, so pre-rebase fires too.
        expect(runner.calls.some((call) => call.name === 'pre-rebase')).toBe(true);
        const postRewrite = rebaseRewrites(runner);
        expect(postRewrite).toHaveLength(1);
        expect(postRewrite[0]?.args).toEqual(['rebase']);
        expect(postRewrite[0]?.stdin).toBe(expectedRewriteStdin(result));
        // The first rewritten pair maps the reworded source to a new oid.
        expect(postRewrite[0]?.stdin.startsWith(`${c1} `)).toBe(true);
      });
    });
  });

  describe('Given an up-to-date rebase (no rewrites)', () => {
    describe('When rebaseRun', () => {
      it('Then post-rewrite does not fire', async () => {
        // Arrange — main = base; topic = base + t1, so onto === merge-base.
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert — git fires neither pre-rebase nor post-rewrite on a no-op rebase.
        expect(result.kind).toBe('up-to-date');
        expect(runner.calls.some((call) => call.name === 'post-rewrite')).toBe(false);
        expect(runner.calls.some((call) => call.name === 'pre-rebase')).toBe(false);
      });
    });
  });

  describe('Given a fast-forward rebase (topic is an ancestor of upstream)', () => {
    describe('When rebaseRun fast-forwards with nothing to replay', () => {
      it('Then pre-rebase fires but post-rewrite does not (no rewrites)', async () => {
        // Arrange — topic = base; main = base + m1 + m2.
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
        await writeAddCommit(ctx, 'm2.txt', 'm2\n', 'm2');
        await checkout(ctx, { rev: 'topic' });

        // Act
        const result = await rebaseRun(ctx, { upstream: 'main' });

        // Assert — work happened (the branch moved) so pre-rebase fires, but no
        // commit was rewritten so post-rewrite stays silent.
        expect(result.kind).toBe('rebased');
        expect(runner.calls.some((call) => call.name === 'pre-rebase')).toBe(true);
        expect(runner.calls.some((call) => call.name === 'post-rewrite')).toBe(false);
      });
    });
  });

  describe('Given an interactive rebase that rewrites, stops, then continues past the stop', () => {
    describe('When a reword remains after the resolved conflict', () => {
      it('Then post-rewrite carries the pre-stop rewrite pair, not only the resumed commits', async () => {
        // Arrange — main advances `f.txt` so picking `t1` genuinely rewrites it;
        // `t2` then conflicts, stranding `t1 → t1'` in `rewritten-list` across the
        // stop. The trailing `reword` keeps the resume on the interactive engine,
        // so the carried-forward rewrite seed must survive into the final
        // post-rewrite stdin.
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'L\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1 subject');
        const t2 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 't2 subject');
        const t3 = await writeAddCommit(ctx, 'c.txt', 'c\n', 't3 subject');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        const stop = await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
            { action: 'reword', oid: t3, message: 'reworded t3' },
          ],
        });
        expect(stop.kind).toBe('conflict'); // t1 rewritten, t2 conflicts, reword t3 remains
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert — the finishing post-rewrite leads with the pre-stop `t1` pair.
        expect(result.kind).toBe('rebased');
        const postRewrite = rebaseRewrites(runner);
        expect(postRewrite).toHaveLength(1);
        const stdin = postRewrite[0]?.stdin ?? '';
        expect(stdin.startsWith(`${t1} `)).toBe(true);
        expect(stdin.split('\n').filter(Boolean)).toHaveLength(3); // t1 + resolved-t2 + reworded-t3
      });
    });
  });
});

describe('rebase at a shallow boundary', () => {
  describe('Given an edit stop whose amend commit is a masked shallow boundary', () => {
    describe('When skip is called', () => {
      it('Then it keeps the boundary commit and finishes — skip never needs its parent', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${c1}\n`);
        invalidateShallowSet(ctx);

        // Act
        const result = await rebaseSkip(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await mainTipOid(ctx)).toBe(c1);
      });
    });

    describe('When the working tree is amended then continued', () => {
      it('Then the replacement commit is a root commit — the masked parent list carries over', async () => {
        // Arrange — same masking; the amended replacement inherits the grafted
        // (empty) parent list instead of writing a phantom parent header.
        const { ctx, base, c1 } = await seedLinear();
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await ctx.fs.writeUtf8(work(ctx, 'extra.txt'), 'extra\n');
        await add(ctx, ['extra.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${c1}\n`);
        invalidateShallowSet(ctx);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await mainTipOid(ctx);
        expect(tip).not.toBe(c1);
        const tipData = await readCommit(ctx, tip);
        expect(tipData.parents).toEqual([]);
      });
    });
  });
});

const ALTERNATE_OBJECTS = '/repo/alt/objects';

/** A conflict stop resolved and staged, over a context that lists an alternate object store. */
const resolvedStopWithAlternate = async (): Promise<Context> => {
  const ctx = createMemoryContext({
    files: {
      '/repo/.git/objects/info/alternates': new TextEncoder().encode(`${ALTERNATE_OBJECTS}\n`),
    },
  });
  await ctx.fs.mkdir(ALTERNATE_OBJECTS);
  await seedConflict(ctx);
  await resolveToHead(ctx, 'l1\nRESOLVED\n');
  return ctx;
};

/** Makes the listed alternate, not the primary, refuse to load. */
const failAlternateLoad = async (ctx: Context): Promise<void> => {
  const [, alternate] = (await objectStoreMod.getObjectStore(ctx)).sources;
  if (alternate === undefined) throw new Error('expected an alternate source');
  vi.spyOn(alternate.registry, 'assertLoadable').mockRejectedValue(
    new Error('alternate cannot load'),
  );
};

describe('Given an alternate that fails to load', () => {
  describe('When rebaseRun', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx } = await seedDivergent();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = rebaseRun;

      // Act
      const attempt = sut(ctx, { upstream: 'main' });

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When rebaseRun has nothing to replay', () => {
    it('Then it reports up-to-date without gating every source', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
      const gate = vi.spyOn(objectStoreMod, 'assertEverySourceLoadable');
      const sut = rebaseRun;

      // Act
      const result = await sut(ctx, { upstream: 'main' });

      // Assert
      expect(result).toEqual({ kind: 'up-to-date' });
      expect(gate).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    });
  });
  describe('When rebaseRun is interactive', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const { ctx, base, c1 } = await seedLinear();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = rebaseRun;

      // Act
      const attempt = sut(ctx, { upstream: base, interactive: [{ action: 'pick', oid: c1 }] });

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When rebaseContinue', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const ctx = await seedConflict();
      await resolveToHead(ctx, 'l1\nRESOLVED\n');
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = rebaseContinue;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
  describe('When rebaseContinue over an unresolved conflict', () => {
    it('Then the conflict refuses before the source is loaded', async () => {
      // Arrange
      const ctx = await seedConflict();
      await failSourceLoad(ctx);
      const sut = rebaseContinue;

      // Act
      const data = await dataOf(() => sut(ctx));

      // Assert
      expect(data).toMatchObject({ code: 'MERGE_HAS_CONFLICTS', paths: ['f.txt'] });
      vi.restoreAllMocks();
    });
  });
  describe('When rebaseContinue under a valueless commit.cleanup', () => {
    it('Then the primary source refuses before the config', async () => {
      // Arrange
      const ctx = await seedConflict();
      await resolveToHead(ctx, 'l1\nRESOLVED\n');
      await appendConfig(ctx, '\n[commit]\n\tcleanup\n');
      invalidateConfigCache(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = rebaseContinue;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      vi.restoreAllMocks();
    });

    it('Then the config refuses before an alternate is loaded', async () => {
      // Arrange
      const ctx = await resolvedStopWithAlternate();
      await appendConfig(ctx, '\n[commit]\n\tcleanup\n');
      invalidateConfigCache(ctx);
      await failAlternateLoad(ctx);
      const sut = rebaseContinue;

      // Act
      const data = await dataOf(() => sut(ctx));

      // Assert
      expect(data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
      vi.restoreAllMocks();
    });
  });
  describe('When rebaseSkip', () => {
    it('Then it rejects with the alternate error and leaves every file untouched', async () => {
      // Arrange
      const ctx = await seedConflict();
      const before = await snapshotFiles(ctx);
      const loadError = await failSourceLoad(ctx);
      const sut = rebaseSkip;

      // Act
      const attempt = sut(ctx);

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
      vi.restoreAllMocks();
    });
  });
});

describe('rebase — stop markers and continue refusals', () => {
  describe('Given an edit that does not fast-forward', () => {
    describe('When the rebase stops at it', () => {
      it('Then stopped-sha and REBASE_HEAD name the commit the todo picked', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'edit', oid: c2 },
          ],
        });

        // Assert
        const result = await readMerge(ctx, 'stopped-sha');
        expect(result).toBe(`${c2}\n`);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${c2}\n`);
      });
    });
  });

  describe('Given an edit stop on the last line', () => {
    describe('When continued', () => {
      it('Then REBASE_HEAD names the edited commit', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'edit', oid: c2 },
          ],
        });
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${c2}\n`);
      });
    });
  });

  describe('Given a conflict stop on a middle line', () => {
    describe('When continued to the end', () => {
      it('Then REBASE_HEAD is gone', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
        await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
        await writeAddCommit(ctx, 'b.txt', 'b\n', 't3');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await rebaseRun(ctx, { upstream: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given a conflict stop followed by three more lines', () => {
    describe('When continued to the end', () => {
      it('Then REBASE_HEAD is gone', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't1');
        for (const name of ['a', 'b', 'c']) await writeAddCommit(ctx, name, `${name}\n`, name);
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await rebaseRun(ctx, { upstream: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(false);
      });
    });
  });

  describe.each([
    { loop: 'flat', interactive: false },
    { loop: 'interactive', interactive: true },
  ])('Given a $loop conflict stop on the last line', ({ interactive }) => {
    describe('When continued', () => {
      it('Then REBASE_HEAD still names the stopped commit, as git leaves it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        const t1 = await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't1');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        await rebaseRun(ctx, {
          upstream: 'main',
          ...(interactive
            ? { interactive: [{ action: 'reword', oid: t1, message: 't1 reworded' }] }
            : {}),
        });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${t1}\n`);
      });
    });
  });

  describe('Given an interactive rebase with no stop', () => {
    describe('When it finishes', () => {
      it('Then no REBASE_HEAD exists', async () => {
        // Arrange
        const { ctx, base, c3 } = await seedLinear();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: [{ action: 'pick', oid: c3 }] });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(false);
      });
    });
  });

  describe.each([
    { label: 'a squash group closing the todo', actions: ['squash', 'squash'], left: 'c3' },
    {
      label: 'a squash then fixup group closing the todo',
      actions: ['squash', 'fixup'],
      left: 'c3',
    },
    {
      label: 'a fixup then squash group closing the todo',
      actions: ['fixup', 'squash'],
      left: 'c3',
    },
    { label: 'a fixup-only group closing the todo', actions: ['fixup', 'fixup'], left: undefined },
    { label: 'a squash group followed by a pick', actions: ['squash', 'pick'], left: undefined },
  ] as const)('Given $label', ({ actions, left }) => {
    describe('When the interactive rebase finishes', () => {
      it('Then REBASE_HEAD is left only after a squash group git commits through its editor', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: actions[0], oid: c2 },
            { action: actions[1], oid: c3 },
          ],
        });

        // Assert
        expect(result.kind).toBe('rebased');
        const file = `${ctx.layout.gitDir}/REBASE_HEAD`;
        const expected = left === undefined ? undefined : `${c3}\n`;
        expect((await ctx.fs.exists(file)) ? await ctx.fs.readUtf8(file) : undefined).toBe(
          expected,
        );
      });
    });
  });

  describe('Given a squash group of a base and two members and a post-rewrite hook', () => {
    describe('When the interactive rebase finishes', () => {
      it('Then post-rewrite maps every group commit to the final one, once each', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const c1 = await writeAddCommit(ctx, '1.txt', '1\n', 'c1 subject');
        const c2 = await writeAddCommit(ctx, '2.txt', '2\n', 'c2 subject');
        const c3 = await writeAddCommit(ctx, '3.txt', '3\n', 'c3 subject');
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'reword', oid: c1, message: 'c1 reworded' },
            { action: 'squash', oid: c2 },
            { action: 'squash', oid: c3 },
          ],
        });

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect(rebaseRewrites(runner).map((call) => call.stdin)).toEqual([
          `${c1} ${tip}\n${c2} ${tip}\n${c3} ${tip}\n`,
        ]);
      });
    });
  });

  describe('Given a REBASE_HEAD left by a finished rebase', () => {
    describe('When a new rebase replays its first line', () => {
      it('Then REBASE_HEAD is gone', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'edit', oid: c2 },
          ],
        });
        await rebaseContinue(ctx);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: c1,
          interactive: [{ action: 'pick', oid: await mainTipOid(ctx) }],
        });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given an edit stop with a tracked file changed but not staged', () => {
    describe('When continue runs', () => {
      it('Then it refuses on the unstaged path and keeps the stop', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await ctx.fs.writeUtf8(work(ctx, '1.txt'), 'changed\n');
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['1.txt'],
          untracked: [],
        });
        expect(await readMerge(ctx, 'amend')).toBe(`${c1}\n`);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c1);
      });
    });
  });

  describe('Given an edit stop with only an untracked file added', () => {
    describe('When continue runs', () => {
      it('Then the rebase completes', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        await rebaseRun(ctx, { upstream: base, interactive: [{ action: 'edit', oid: c1 }] });
        await ctx.fs.writeUtf8(work(ctx, 'loose.txt'), 'loose\n');
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });

  describe('Given a conflict stop resolved with another tracked file left unstaged', () => {
    describe('When continue runs', () => {
      it('Then it refuses on the unstaged path', async () => {
        // Arrange
        const { ctx } = await seedTopicConflict();
        await rebaseRun(ctx, { upstream: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'RESOLVED\n');
        await add(ctx, ['f.txt']);
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'changed\n');
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
      });
    });
  });
});

describe('rebase AUTO_MERGE lifecycle', () => {
  describe('Given a stop on the last pick resolved with `add`', () => {
    describe('When continued', () => {
      it('Then AUTO_MERGE is gone once the resolution is committed', async () => {
        // Arrange
        const ctx = await seedConflict();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });

  describe('Given a topic whose picks each merge cleanly', () => {
    describe('When rebased', () => {
      it("Then AUTO_MERGE names the last pick's result tree", async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(`${tip.tree}\n`);
      });
    });
  });

  describe('Given a leftover AUTO_MERGE', () => {
    describe('When an interactive todo of drops only runs', () => {
      it('Then AUTO_MERGE still names the leftover tree', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${base}\n`);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'drop', oid: c2 },
            { action: 'drop', oid: c3 },
          ],
        });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(`${base}\n`);
      });
    });

    describe('When a drop precedes a pick', () => {
      it('Then the pick replaces it with its own result tree', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${base}\n`);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c3 },
          ],
        });

        // Assert
        const tip = await readCommit(ctx, await mainTipOid(ctx));
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(`${tip.tree}\n`);
      });
    });

    describe('When the last line of a reordered todo is a drop', () => {
      it('Then AUTO_MERGE is gone, as git unlinks it at that line too', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${base}\n`);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c1 },
            { action: 'drop', oid: c3 },
          ],
        });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });

  describe('Given a stale AUTO_MERGE and a branch already on its upstream', () => {
    describe('When rebased', () => {
      it("Then AUTO_MERGE is gone, as git's up-to-date finish drops it", async () => {
        // Arrange
        const { ctx, mainTip } = await seedDivergent();
        const [base] = (await readCommit(ctx, mainTip)).parents;
        const stale = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${stale}\n`);
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base! });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });
  describe('Given a last pick whose change upstream already made', () => {
    describe('When rebased', () => {
      it('Then AUTO_MERGE is gone, as git drops it with the emptied pick', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'm1.txt'), 'm1\n');
        await add(ctx, ['m1.txt']);
        await writeAddCommit(ctx, 't1.txt', 't1\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
      });
    });
  });
  describe('Given a pick that conflicts', () => {
    describe('When the rebase stops on it', () => {
      it('Then MERGE_MSG holds the stop message, as git leaves it for the commit', async () => {
        // Arrange
        const sut = seedConflict;

        // Act
        const ctx = await sut();

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          await readMerge(ctx, 'message'),
        );
      });
    });

    describe('When the resolution is continued', () => {
      it('Then MERGE_MSG is gone with the commit', async () => {
        // Arrange
        const ctx = await seedConflict();
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(false);
      });
    });
  });
});

describe('rebase over a rescheduled pick with two picks', () => {
  const seedTwoPicks = async (): Promise<{
    ctx: Context;
    first: ObjectId;
    second: ObjectId;
  }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await setUser(ctx);
    const base = await gitlinkCommit(ctx, {
      parents: [],
      sub: GITLINK_A,
      files: { 'f.txt': 'f\n' },
      message: 'base\n',
    });
    const first = await gitlinkCommit(ctx, {
      parents: [base],
      sub: GITLINK_A,
      files: { 'f.txt': 'f\n', 'k1.txt': 'k1\n' },
      message: 'one\n',
    });
    const second = await gitlinkCommit(ctx, {
      parents: [first],
      sub: GITLINK_A,
      files: { 'f.txt': 'two\n', 'k1.txt': 'k1\n' },
      message: 'two\n',
    });
    const ontoTip = await gitlinkCommit(ctx, {
      parents: [base],
      sub: GITLINK_A,
      files: { 'f.txt': 'onto\n' },
      message: 'onto\n',
    });
    await pointBranch(ctx, 'main', second);
    await pointBranch(ctx, 'side', ontoTip);
    await reset(ctx, { mode: 'hard', rev: 'main' });
    await ctx.fs.rm(`${ctx.layout.gitDir}/ORIG_HEAD`);
    await stageGitlink(ctx, GITLINK_C);
    return { ctx, first, second };
  };

  describe('Given a staged gitlink refusing the first of two picks', () => {
    describe('When the rebase is refused', () => {
      it('Then done holds the first pick alone and the todo both picks', async () => {
        // Arrange
        const { ctx, first, second } = await seedTwoPicks();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'side' }));

        // Assert
        expect(await readMerge(ctx, 'done')).toBe(`pick ${first} # one\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(
          `pick ${first} # one\npick ${second} # two\n`,
        );
      });
    });

    describe('When the gitlink is unstaged and the rebase continued into a conflict on the second pick', () => {
      it('Then done lists the rescheduled pick again, then the second pick, as git writes it', async () => {
        // Arrange
        const { ctx, first, second } = await seedTwoPicks();
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));
        await stageGitlink(ctx, GITLINK_A);

        // Act
        const result = await rebaseContinue(ctx);

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await readMerge(ctx, 'done')).toBe(
          `pick ${first} # one\npick ${first} # one\npick ${second} # two\n`,
        );
        expect(await readMerge(ctx, 'msgnum')).toBe('3\n');
        expect(await readMerge(ctx, 'end')).toBe('3\n');
      });
    });
  });

  describe('Given a staged gitlink and a --rebase-merges todo opening with a label', () => {
    describe('When the rebase runs', () => {
      it('Then no pick is refused: the todo resets to onto first and the staged gitlink is dropped', async () => {
        // Arrange
        const { ctx } = await seedTwoPicks();
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: 'side', rebaseMerges: true });

        // Assert
        expect(result.kind).toBe('conflict');
        const sub = (await readIndex(ctx)).entries.find((entry) => entry.path === 'sub');
        expect(sub?.id).toBe(GITLINK_A);
      });
    });
  });
});

describe('rebase restaging a carried gitlink', () => {
  const holdsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean =>
    haystack.some((_, at) => needle.every((byte, offset) => haystack[at + offset] === byte));

  describe('Given the index write that restages the gitlink fails', () => {
    describe('When the rebase runs', () => {
      it('Then the failure surfaces and the index lock is released', async () => {
        // Arrange
        const { ctx } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        const restaged = hexToBytes(GITLINK_C);
        const rename = ctx.fs.rename.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'rename').mockImplementation(async (from, to) => {
          if (to.endsWith('/index') && holdsBytes(await ctx.fs.read(from), restaged)) {
            throw new Error('restage failed');
          }
          return rename(from, to);
        });
        const sut = rebaseRun;

        // Act
        const failure = await sut(ctx, { upstream: 'side' }).catch((err: unknown) => err);

        // Assert
        expect((failure as Error).message).toBe('restage failed');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });
});

describe('rebase start over an untracked occupant', () => {
  const REFUSED = { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['m1.txt'] };

  const topicCommits = async (ctx: Context): Promise<ReadonlyArray<ObjectId>> => {
    const t2 = await resolveRef(ctx, 'refs/heads/topic' as RefName);
    const t1 = (await readCommit(ctx, t2)).parents[0] as ObjectId;
    return [t1, t2];
  };

  const expectUntouchedStart = async (ctx: Context, topicTip: ObjectId): Promise<void> => {
    expect(await ctx.fs.readUtf8(work(ctx, 'm1.txt'))).toBe('untracked\n');
    expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(topicTip);
    expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe('ref: refs/heads/topic\n');
    expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
    expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
  };

  describe('Given an untracked file where onto adds a path', () => {
    describe('When the flat rebase starts', () => {
      it('Then it refuses, HEAD stays on the branch and no rebase state or ORIG_HEAD is left', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        const topicTip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'm1.txt'), 'untracked\n');
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(data).toEqual(REFUSED);
        await expectUntouchedStart(ctx, topicTip);
      });
    });

    describe('When the interactive rebase starts', () => {
      it('Then it refuses, HEAD stays on the branch and no rebase state or ORIG_HEAD is left', async () => {
        // Arrange
        const { ctx } = await seedDivergent();
        const topicTip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const [t1, t2] = await topicCommits(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'm1.txt'), 'untracked\n');
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() =>
          sut(ctx, {
            upstream: 'main',
            interactive: [
              { action: 'pick', oid: t1 as ObjectId },
              { action: 'pick', oid: t2 as ObjectId },
            ],
          }),
        );

        // Assert
        expect(data).toEqual(REFUSED);
        await expectUntouchedStart(ctx, topicTip);
      });
    });
  });

  describe('Given an untracked file where a fast-forward pick adds a path', () => {
    describe('When the rebase continues from an edit stop', () => {
      it('Then it refuses and HEAD stays on the edited commit', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 },
            { action: 'pick', oid: c2 },
          ],
        });
        await ctx.fs.writeUtf8(work(ctx, '2.txt'), 'untracked\n');
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: [],
          untracked: ['2.txt'],
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(c1);
        expect(await ctx.fs.readUtf8(work(ctx, '2.txt'))).toBe('untracked\n');
      });
    });
  });
});

describe('rebase over a line an untracked occupant refuses', () => {
  const XAVIER: AuthorIdentity = {
    name: 'Xavier',
    email: 'xavier@y',
    timestamp: 1_700_000_500,
    timezoneOffset: '+0000',
  };
  const OCCUPIED = { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['n'] };

  /** base(keep); u: U; main: W(w), X(adds n), Z(deletes n); `n` is an untracked occupant. */
  const seedOccupied = async (): Promise<{
    ctx: Context;
    w: ObjectId;
    x: ObjectId;
    z: ObjectId;
  }> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await setUser(ctx);
    await writeAddCommit(ctx, 'keep', 'keep\n', 'base');
    await branchCreate(ctx, { name: 'u' });
    await checkout(ctx, { rev: 'u' });
    await writeAddCommit(ctx, 'uu', 'uu\n', 'U');
    await checkout(ctx, { rev: 'main' });
    const w = await writeAddCommit(ctx, 'w', 'w\n', 'w');
    const x = await writeAddCommit(ctx, 'n', 'n\n', 'x', XAVIER);
    await rm(ctx, ['n']);
    const z = (await commit(ctx, { message: 'z', author: FEAT_AUTHOR })).id;
    await ctx.fs.writeUtf8(work(ctx, 'n'), 'occ\n');
    return { ctx, w, x, z };
  };

  const entriesOf = async (ctx: Context): Promise<string[]> =>
    (await ctx.fs.readdir(`${ctx.layout.gitDir}/rebase-merge`)).map((entry) => entry.name).sort();

  describe('Given the occupant refuses the second pick of a flat start', () => {
    describe('When the rebase runs', () => {
      it('Then it throws the occupant refusal', async () => {
        // Arrange
        const { ctx } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        expect(data).toEqual(OCCUPIED);
      });

      it('Then HEAD is the rewritten first pick and the occupant is untouched', async () => {
        // Arrange
        const { ctx, w } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, head)).message).toBe('w\n');
        expect(head).not.toBe(w);
        expect(await ctx.fs.readUtf8(work(ctx, 'n'))).toBe('occ\n');
      });

      it('Then done ends with the refused line and the todo heads with it', async () => {
        // Arrange
        const { ctx, w, x, z } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        expect(await readMerge(ctx, 'done')).toBe(`pick ${w} # w\npick ${x} # x\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${x} # x\npick ${z} # z\n`);
      });

      it('Then end counts the whole todo and msgnum the lines run', async () => {
        // Arrange
        const { ctx } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        expect(await readMerge(ctx, 'end')).toBe('3\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
      });

      it('Then author-script holds the refused commit author and REBASE_HEAD names it', async () => {
        // Arrange
        const { ctx, x } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        expect(await readMerge(ctx, 'author-script')).toBe(
          "GIT_AUTHOR_NAME='Xavier'\nGIT_AUTHOR_EMAIL='xavier@y'\nGIT_AUTHOR_DATE='@1700000500 +0000'\n",
        );
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${x}\n`);
      });

      it('Then rewritten-list records the first pick', async () => {
        // Arrange
        const { ctx, w } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await readMerge(ctx, 'rewritten-list')).toBe(`${w} ${head}\n`);
      });

      it('Then head-name records a detached rebase when HEAD was detached', async () => {
        // Arrange
        const { ctx, z } = await seedOccupied();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${z}\n`);
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        expect(await readMerge(ctx, 'head-name')).toBe('detached HEAD\n');
      });

      it('Then the state files are exactly the ones git leaves', async () => {
        // Arrange
        const { ctx } = await seedOccupied();
        const sut = rebaseRun;

        // Act
        await dataOf(() => sut(ctx, { upstream: 'u' }));

        // Assert
        expect(await entriesOf(ctx)).toEqual([
          'author-script',
          'done',
          'drop_redundant_commits',
          'end',
          'git-rebase-todo',
          'git-rebase-todo.backup',
          'head-name',
          'interactive',
          'msgnum',
          'no-reschedule-failed-exec',
          'onto',
          'orig-head',
          'rewritten-list',
        ]);
      });
    });
  });

  describe('Given a conflict stop whose resolution is continued into an occupant', () => {
    const seedStopped = async (): Promise<{ ctx: Context; w: ObjectId; x: ObjectId }> => {
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'keep', 'keep\n', 'base');
      await branchCreate(ctx, { name: 'u' });
      await checkout(ctx, { rev: 'u' });
      await writeAddCommit(ctx, 'keep', 'u\n', 'U');
      await checkout(ctx, { rev: 'main' });
      const w = await writeAddCommit(ctx, 'keep', 'w\n', 'w');
      const x = await writeAddCommit(ctx, 'n', 'n\n', 'x', XAVIER);
      await rm(ctx, ['n']);
      await commit(ctx, { message: 'z', author: FEAT_AUTHOR });
      const stop = await rebaseRun(ctx, { upstream: 'u' });
      expect(stop.kind).toBe('conflict');
      await ctx.fs.writeUtf8(work(ctx, 'keep'), 'resolved\n');
      await add(ctx, ['keep']);
      await ctx.fs.writeUtf8(work(ctx, 'n'), 'occ\n');
      return { ctx, w, x };
    };

    describe('When the rebase continues', () => {
      it('Then the stop files of the conflict are gone and the refused line is rescheduled', async () => {
        // Arrange
        const { ctx, x } = await seedStopped();
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        for (const stale of ['message', 'patch', 'stopped-sha']) {
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/${stale}`)).toBe(false);
        }
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${x}\n`);
        expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
      });

      it('Then the rewrite of the resolved pick is recorded', async () => {
        // Arrange
        const { ctx, w } = await seedStopped();
        const sut = rebaseContinue;

        // Act
        await dataOf(() => sut(ctx));

        // Assert
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await readMerge(ctx, 'rewritten-list')).toBe(`${w} ${head}\n`);
      });
    });
  });

  describe('Given a refused line retried while the occupant stays', () => {
    describe('When the rebase continues', () => {
      it('Then it is refused again and done lists the line once more', async () => {
        // Arrange
        const { ctx, w, x, z } = await seedOccupied();
        await dataOf(() => rebaseRun(ctx, { upstream: 'u' }));
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        expect(await readMerge(ctx, 'done')).toBe(`pick ${w} # w\npick ${x} # x\npick ${x} # x\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${x} # x\npick ${z} # z\n`);
        expect(await readMerge(ctx, 'end')).toBe('4\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('3\n');
      });
    });

    describe('When the occupant is removed and the rebase continues', () => {
      it('Then the rebase finishes', async () => {
        // Arrange
        const { ctx } = await seedOccupied();
        await dataOf(() => rebaseRun(ctx, { upstream: 'u' }));
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });
  });

  describe('Given a second occupant refusing a later line after the first retry succeeded', () => {
    describe('When the rebase continues', () => {
      it('Then the rewrite list carries every pick committed before and after the first refusal', async () => {
        // Arrange
        const { ctx, w, x, z } = await seedOccupied();
        await writeAddCommit(ctx, 'q', 'q\n', 'q');
        await dataOf(() => rebaseRun(ctx, { upstream: 'u' }));
        await ctx.fs.rm(work(ctx, 'n'));
        await ctx.fs.writeUtf8(work(ctx, 'q'), 'occ\n');
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['q'] });
        const pairs = (await readMerge(ctx, 'rewritten-list')).trim().split('\n');
        expect(pairs.map((pair) => pair.split(' ')[0])).toEqual([w, x, z]);
      });
    });
  });

  describe('Given a fast-forward pick the occupant refuses', () => {
    describe('When a flat rebase --onto runs', () => {
      it('Then HEAD stays and the dropped pick is not recorded as rewritten', async () => {
        // Arrange
        const { ctx, w, x } = await seedOccupied();
        const base = (await readCommit(ctx, w)).parents[0] as ObjectId;
        const sut = rebaseRun;

        // Act
        const data = await dataOf(() => sut(ctx, { upstream: base, onto: w }));

        // Assert
        expect(data).toEqual(OCCUPIED);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(w);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/rewritten-list`)).toBe(false);
        expect(await readMerge(ctx, 'done')).toBe(`pick ${w} # w\npick ${x} # x\n`);
        expect(await ctx.fs.readUtf8(work(ctx, 'n'))).toBe('occ\n');
      });
    });
  });
});

describe('rebase -i over a line an untracked occupant refuses', () => {
  const XAVIER: AuthorIdentity = {
    name: 'Xavier',
    email: 'xavier@y',
    timestamp: 1_700_000_500,
    timezoneOffset: '+0000',
  };
  const OCCUPIED = { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['n'] };

  /** base(keep); u: U; main: W(w), X(adds n by Xavier), Z(deletes n). */
  const seed = async (
    hooks?: MemoryHookRunner,
  ): Promise<{
    ctx: Context;
    base: ObjectId;
    w: ObjectId;
    x: ObjectId;
    z: ObjectId;
  }> => {
    const ctx = createMemoryContext(hooks === undefined ? undefined : { hooks });
    await init(ctx);
    await setUser(ctx);
    const base = await writeAddCommit(ctx, 'keep', 'keep\n', 'base');
    await branchCreate(ctx, { name: 'u' });
    await checkout(ctx, { rev: 'u' });
    await writeAddCommit(ctx, 'uu', 'uu\n', 'U');
    await checkout(ctx, { rev: 'main' });
    const w = await writeAddCommit(ctx, 'w', 'w\n', 'w');
    const x = await writeAddCommit(ctx, 'n', 'n\n', 'x', XAVIER);
    await rm(ctx, ['n']);
    const z = (await commit(ctx, { message: 'z', author: FEAT_AUTHOR })).id;
    return { ctx, base, w, x, z };
  };

  const occupy = (ctx: Context): Promise<void> => ctx.fs.writeUtf8(work(ctx, 'n'), 'occ\n');

  const entriesOf = async (ctx: Context): Promise<string[]> =>
    (await ctx.fs.readdir(`${ctx.layout.gitDir}/rebase-merge`)).map((entry) => entry.name).sort();

  /** `edit W; pick X; pick Z` stopped on W, with `n` occupied, then `--continue` refused. */
  const refusedAfterEditStop = async () => {
    const s = await seed();
    const stop = await rebaseRun(s.ctx, {
      upstream: 'u',
      interactive: [
        { action: 'edit', oid: s.w },
        { action: 'pick', oid: s.x },
        { action: 'pick', oid: s.z },
      ],
    });
    expect(stop.kind).toBe('stopped');
    await occupy(s.ctx);
    const data = await dataOf(() => rebaseContinue(s.ctx));
    return { ...s, data };
  };

  describe('Given an edit stop continued into an occupied pick', () => {
    describe('When the rebase continues', () => {
      it('Then it throws the occupant refusal', async () => {
        // Arrange / Act
        const { data } = await refusedAfterEditStop();

        // Assert
        expect(data).toEqual(OCCUPIED);
      });

      it('Then done, todo, end and msgnum are those git leaves', async () => {
        // Arrange / Act
        const { ctx, w, x, z } = await refusedAfterEditStop();

        // Assert
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${x} # x\npick ${z} # z\n`);
        expect(await readMerge(ctx, 'end')).toBe('3\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
      });

      it('Then REBASE_HEAD, author-script and rewritten-list name the refused pick', async () => {
        // Arrange / Act
        const { ctx, w, x } = await refusedAfterEditStop();

        // Assert
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${x}\n`);
        expect(await readMerge(ctx, 'author-script')).toBe(
          "GIT_AUTHOR_NAME='Xavier'\nGIT_AUTHOR_EMAIL='xavier@y'\nGIT_AUTHOR_DATE='@1700000500 +0000'\n",
        );
        expect(await readMerge(ctx, 'rewritten-list')).toBe(`${w} ${head}\n`);
      });

      it('Then no stop file of the edit remains and the policy file is absent', async () => {
        // Arrange / Act
        const { ctx } = await refusedAfterEditStop();

        // Assert
        expect(await entriesOf(ctx)).toEqual([
          'author-script',
          'done',
          'end',
          'git-rebase-todo',
          'git-rebase-todo.backup',
          'head-name',
          'interactive',
          'msgnum',
          'no-reschedule-failed-exec',
          'onto',
          'orig-head',
          'rewritten-list',
        ]);
      });
    });

    describe('When the occupant is removed and the rebase continues', () => {
      it('Then the retried pick and the rest are replayed', async () => {
        // Arrange
        const { ctx } = await refusedAfterEditStop();
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
      });
    });

    describe('When the occupant stays and the rebase continues', () => {
      it('Then it is refused again and done lists the line once more', async () => {
        // Arrange
        const { ctx, w, x, z } = await refusedAfterEditStop();
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\npick ${x} # x\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${x} # x\npick ${z} # z\n`);
        expect(await readMerge(ctx, 'end')).toBe('4\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('3\n');
      });
    });

    describe('When the rebase is skipped with the occupant kept', () => {
      it('Then it is refused again and done lists the line once more', async () => {
        // Arrange
        const { ctx, w, x } = await refusedAfterEditStop();
        const sut = rebaseSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\npick ${x} # x\n`);
        expect(await readMerge(ctx, 'end')).toBe('4\n');
      });
    });
  });

  describe.each(['squash', 'fixup'] as const)(
    'Given an edit stop followed by a %s line',
    (verb) => {
      describe('When the rebase continues', () => {
        it('Then post-rewrite maps the edited commit and the member to the melded commit', async () => {
          // Arrange
          const runner = new MemoryHookRunner();
          const { ctx, w, x, z } = await seed(runner);
          const stop = await rebaseRun(ctx, {
            upstream: 'u',
            interactive: [
              { action: 'edit', oid: w },
              { action: verb, oid: x },
              { action: 'pick', oid: z },
            ],
          });
          expect(stop.kind).toBe('stopped');
          const sut = rebaseContinue;

          // Act
          await sut(ctx);

          // Assert
          const tip = await resolveRef(ctx, 'HEAD' as RefName);
          const melded = (await readCommit(ctx, tip)).parents[0];
          const [call] = rebaseRewrites(runner);
          expect(call?.stdin).toBe(`${w} ${melded}\n${x} ${melded}\n${z} ${tip}\n`);
        });
      });
    },
  );

  describe('Given a rescheduled interactive pick followed by an edit line', () => {
    describe('When the occupant is removed and the rebase continues', () => {
      it('Then the interactive loop stops for editing on that line', async () => {
        // Arrange
        const s = await seed();
        await occupy(s.ctx);
        await dataOf(() =>
          rebaseRun(s.ctx, {
            upstream: 'u',
            interactive: [
              { action: 'pick', oid: s.w },
              { action: 'pick', oid: s.x },
              { action: 'edit', oid: s.z },
            ],
          }),
        );
        await s.ctx.fs.rm(work(s.ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        const result = await sut(s.ctx);

        // Assert
        expect(result).toEqual({ kind: 'stopped', commit: s.z, remaining: 0 });
      });
    });

    describe('When a change is staged and the rebase continues', () => {
      it('Then it refuses with end re-counted and the state kept', async () => {
        // Arrange
        const { ctx, w, x } = await refusedAfterEditStop();
        await ctx.fs.rm(work(ctx, 'n'));
        await ctx.fs.writeUtf8(work(ctx, 'staged'), 's\n');
        await add(ctx, ['staged']);
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['staged'],
          untracked: [],
        });
        expect(await readMerge(ctx, 'end')).toBe('4\n');
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\n`);
      });
    });
  });

  describe.each(['pick', 'edit', 'reword'] as const)(
    'Given a %s line refused at the start',
    (verb) => {
      describe('When the interactive rebase runs', () => {
        it('Then the line is rescheduled with the first pick rewritten', async () => {
          // Arrange
          const { ctx, w, x, z } = await seed();
          await occupy(ctx);
          const refused =
            verb === 'reword'
              ? ({ action: 'reword', oid: x, message: 'x reworded' } as const)
              : ({ action: verb, oid: x } as const);
          const sut = rebaseRun;

          // Act
          const data = await dataOf(() =>
            sut(ctx, {
              upstream: 'u',
              interactive: [{ action: 'pick', oid: w }, refused, { action: 'pick', oid: z }],
            }),
          );

          // Assert
          expect(data).toEqual(OCCUPIED);
          const head = await resolveRef(ctx, 'HEAD' as RefName);
          expect(await readMerge(ctx, 'done')).toBe(`pick ${w} # w\n${verb} ${x} # x\n`);
          expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`${verb} ${x} # x\npick ${z} # z\n`);
          expect(await readMerge(ctx, 'rewritten-list')).toBe(`${w} ${head}\n`);
          expect(await readMerge(ctx, 'end')).toBe('3\n');
          expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
          expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`)).toBe(`${x}\n`);
          expect(await entriesOf(ctx)).not.toContain('drop_redundant_commits');
        });
      });
    },
  );

  describe('Given every line of an interactive rebase is a pick and the second is refused', () => {
    describe('When the interactive rebase runs', () => {
      it('Then the state directory holds the flat reschedule files without the empty-commit policy', async () => {
        // Arrange
        const { ctx, w, x, z } = await seed();
        await occupy(ctx);
        const sut = rebaseRun;

        // Act
        await dataOf(() =>
          sut(ctx, {
            upstream: 'u',
            interactive: [
              { action: 'pick', oid: w },
              { action: 'pick', oid: x },
              { action: 'pick', oid: z },
            ],
          }),
        );

        // Assert
        expect(await entriesOf(ctx)).toEqual([
          'author-script',
          'done',
          'end',
          'git-rebase-todo',
          'git-rebase-todo.backup',
          'head-name',
          'interactive',
          'msgnum',
          'no-reschedule-failed-exec',
          'onto',
          'orig-head',
          'rewritten-list',
        ]);
      });
    });
  });

  describe('Given earlier picks and a fixup group whose member the occupant refuses', () => {
    /** `pick A; pick B; pick C; fixup X; pick Z` with `n` occupied: X adds `n`, Z removes it. */
    const refusedAfterPicks = async (hooks?: MemoryHookRunner) => {
      const ctx = createMemoryContext(hooks === undefined ? undefined : { hooks });
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'keep', 'keep\n', 'base');
      await branchCreate(ctx, { name: 'u' });
      await checkout(ctx, { rev: 'u' });
      await writeAddCommit(ctx, 'uu', 'uu\n', 'U');
      await checkout(ctx, { rev: 'main' });
      const a = await writeAddCommit(ctx, 'a', 'a\n', 'a');
      const b = await writeAddCommit(ctx, 'b', 'b\n', 'b');
      const c = await writeAddCommit(ctx, 'c', 'c\n', 'c');
      const x = await writeAddCommit(ctx, 'n', 'n\n', 'x', XAVIER);
      await rm(ctx, ['n']);
      const z = (await commit(ctx, { message: 'z', author: FEAT_AUTHOR })).id;
      await ctx.fs.writeUtf8(work(ctx, 'n'), 'occ\n');
      const data = await dataOf(() =>
        rebaseRun(ctx, {
          upstream: 'u',
          interactive: [
            { action: 'pick', oid: a },
            { action: 'pick', oid: b },
            { action: 'pick', oid: c },
            { action: 'fixup', oid: x },
            { action: 'pick', oid: z },
          ],
        }),
      );
      return { ctx, a, b, c, x, z, data };
    };

    describe('When the interactive rebase runs', () => {
      it('Then rewritten-list holds the earlier picks and rewritten-pending the group base under its original oid', async () => {
        // Arrange / Act
        const { ctx, a, b, c, data } = await refusedAfterPicks();

        // Assert
        expect(data).toEqual(OCCUPIED);
        const listed = (await readMerge(ctx, 'rewritten-list')).trim().split('\n');
        expect(listed.map((line) => line.split(' ')[0])).toEqual([a, b]);
        expect(await readMerge(ctx, 'rewritten-pending')).toBe(`${c}\n`);
      });
    });

    describe('When the occupant is removed and the rebase continues', () => {
      it('Then post-rewrite maps the earlier picks, the group and the last pick', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, a, b, c, x, z } = await refusedAfterPicks(runner);
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const [call] = rebaseRewrites(runner);
        const sources = (call?.stdin ?? '')
          .trim()
          .split('\n')
          .map((line) => line.split(' ')[0]);
        expect(sources).toEqual([a, b, c, x, z]);
      });
    });
  });

  describe('Given a plain pick the occupant refuses after an earlier pick', () => {
    describe('When the occupant is removed and the rebase continues', () => {
      it('Then post-rewrite maps the earlier pick along with the rest', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, w, x, z } = await seed(runner);
        await occupy(ctx);
        await dataOf(() =>
          rebaseRun(ctx, {
            upstream: 'u',
            interactive: [
              { action: 'pick', oid: w },
              { action: 'pick', oid: x },
              { action: 'pick', oid: z },
            ],
          }),
        );
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const [call] = rebaseRewrites(runner);
        const sources = (call?.stdin ?? '')
          .trim()
          .split('\n')
          .map((line) => line.split(' ')[0]);
        expect(sources).toEqual([w, x, z]);
      });
    });
  });

  describe.each(['squash', 'fixup'] as const)('Given a %s member the occupant refuses', (verb) => {
    const refusedMeld = async (hooks?: MemoryHookRunner) => {
      const s = await seed(hooks);
      await occupy(s.ctx);
      const data = await dataOf(() =>
        rebaseRun(s.ctx, {
          upstream: 'u',
          interactive: [
            { action: 'pick', oid: s.w },
            { action: verb, oid: s.x },
            { action: 'pick', oid: s.z },
          ],
        }),
      );
      return { ...s, data };
    };

    describe('When the rebase runs', () => {
      it('Then the group files are rescheduled and no rewritten-list or amend is left', async () => {
        // Arrange / Act
        const { ctx, w, x, data } = await refusedMeld();

        // Assert
        expect(data).toEqual(OCCUPIED);
        const entries = await entriesOf(ctx);
        expect(await readMerge(ctx, 'current-fixups')).toBe(`${verb} ${x}`);
        expect(await readMerge(ctx, 'rewritten-pending')).toBe(`${w}\n`);
        expect(entries).not.toContain('rewritten-list');
        expect(entries).not.toContain('amend');
        expect(entries.includes('message-fixup')).toBe(verb === 'fixup');
      });

      it('Then message-squash holds the group template', async () => {
        // Arrange / Act
        const { ctx } = await refusedMeld();

        // Assert
        const template = await readMerge(ctx, 'message-squash');
        expect(template.startsWith('# This is a combination of 2 commits.\n')).toBe(true);
        const lines = template.split('\n');
        expect(lines).toContain('w');
        expect(lines.includes('x')).toBe(verb === 'squash');
      });
    });

    describe('When the occupant stays and the rebase continues', () => {
      it('Then it is refused again with the group files and no rewritten-list', async () => {
        // Arrange
        const { ctx, w, x } = await refusedMeld();
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        expect(await readMerge(ctx, 'current-fixups')).toBe(`${verb} ${x}\n${verb} ${x}`);
        expect(await readMerge(ctx, 'rewritten-pending')).toBe(`${w}\n`);
        expect(await entriesOf(ctx)).not.toContain('rewritten-list');
      });
    });

    describe('When the occupant is removed and the rebase continues', () => {
      it('Then post-rewrite maps the group base and the member along with the rest', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, w, x, z } = await refusedMeld(runner);
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const [call] = rebaseRewrites(runner);
        const sources = (call?.stdin ?? '')
          .trim()
          .split('\n')
          .map((l) => l.split(' ')[0]);
        expect(sources).toEqual([w, x, z]);
      });

      it('Then post-rewrite maps the group base and the member to the melded commit', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, w, x, z } = await refusedMeld(runner);
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const melded = (await readCommit(ctx, tip)).parents[0];
        const [call] = rebaseRewrites(runner);
        expect(call?.stdin).toBe(`${w} ${melded}\n${x} ${melded}\n${z} ${tip}\n`);
      });

      it('Then the group is melded and the history is the one without a refusal', async () => {
        // Arrange
        const { ctx, w } = await refusedMeld();
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        const melded = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(tip.message).toBe('z\n');
        // git's retry appends the rescheduled squash to its message once more
        expect(melded.message).toBe(verb === 'squash' ? 'w\n\nx\n\nx\n' : 'w\n');
        expect(melded.parents).not.toContain(w);
        expect((await readCommit(ctx, melded.parents[0] as ObjectId)).message).toBe('U\n');
      });
    });
  });

  describe('Given a fixup group that no occupant refuses', () => {
    describe('When the rebase runs', () => {
      it('Then post-rewrite maps the group base and the member to the melded commit', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, w, x, z } = await seed(runner);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'u',
          interactive: [
            { action: 'pick', oid: w },
            { action: 'fixup', oid: x },
            { action: 'pick', oid: z },
          ],
        });

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const melded = (await readCommit(ctx, tip)).parents[0];
        const [call] = rebaseRewrites(runner);
        expect(call?.stdin).toBe(`${w} ${melded}\n${x} ${melded}\n${z} ${tip}\n`);
      });

      it('Then post-rewrite amend fires for the meld, before the rebase call', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, w, x, z } = await seed(runner);
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'u',
          interactive: [
            { action: 'pick', oid: w },
            { action: 'fixup', oid: x },
            { action: 'pick', oid: z },
          ],
        });

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const melded = (await readCommit(ctx, tip)).parents[0];
        const rebasedBase = result.kind === 'rebased' ? result.commits[0]?.created : undefined;
        const labels = runner.calls.filter((c) => c.name === 'post-rewrite').map((c) => c.args);
        expect(labels).toEqual([['amend'], ['rebase']]);
        expect(amendRewrites(runner)[0]?.stdin).toBe(`${rebasedBase} ${melded}\n`);
      });
    });
  });

  describe('Given a three-member fixup group whose middle member the occupant refuses', () => {
    describe('When the occupant is removed and the rebase continues', () => {
      it('Then post-rewrite maps every member to the final group commit', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, w, x, z } = await seed(runner);
        await occupy(ctx);
        await dataOf(() =>
          rebaseRun(ctx, {
            upstream: 'u',
            interactive: [
              { action: 'pick', oid: w },
              { action: 'fixup', oid: x },
              { action: 'fixup', oid: z },
            ],
          }),
        );
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const [call] = rebaseRewrites(runner);
        expect(call?.stdin).toBe(`${w} ${tip}\n${x} ${tip}\n${z} ${tip}\n`);
      });
    });
  });

  describe('Given a reworded group base whose squash member the occupant refuses', () => {
    describe('When the occupant is removed and the rebase continues', () => {
      it('Then the retried group keeps the reworded base message', async () => {
        // Arrange
        const { ctx, w, x, z } = await seed();
        await occupy(ctx);
        await dataOf(() =>
          rebaseRun(ctx, {
            upstream: 'u',
            interactive: [
              { action: 'reword', oid: w, message: 'w reworded' },
              { action: 'squash', oid: x },
              { action: 'pick', oid: z },
            ],
          }),
        );
        await ctx.fs.rm(work(ctx, 'n'));
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
        const melded = await readCommit(ctx, tip.parents[0] as ObjectId);
        expect(melded.message).toBe('w reworded\n\nx\n\nx\n');
      });
    });
  });

  describe('Given a fast-forwarded interactive pick the occupant refuses', () => {
    describe('When the edit stop before it is continued', () => {
      it('Then HEAD stays on the edited commit and rewritten-list maps it to itself', async () => {
        // Arrange
        const { ctx, base, w, x, z } = await seed();
        await rebaseRun(ctx, {
          upstream: base,
          interactive: [
            { action: 'edit', oid: w },
            { action: 'pick', oid: x },
            { action: 'pick', oid: z },
          ],
        });
        await occupy(ctx);
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(w);
        expect(await readMerge(ctx, 'rewritten-list')).toBe(`${w} ${w}\n`);
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\n`);
      });
    });
  });
  describe('Given every line a pick and the occupant planted before the start', () => {
    describe('When the interactive rebase runs', () => {
      it('Then the state files are exactly the flat start without the policy file', async () => {
        // Arrange
        const { ctx, w, x, z } = await seed();
        await occupy(ctx);
        const sut = rebaseRun;

        // Act
        await dataOf(() =>
          sut(ctx, {
            upstream: 'u',
            interactive: [
              { action: 'pick', oid: w },
              { action: 'pick', oid: x },
              { action: 'pick', oid: z },
            ],
          }),
        );

        // Assert
        expect(await entriesOf(ctx)).toEqual([
          'author-script',
          'done',
          'end',
          'git-rebase-todo',
          'git-rebase-todo.backup',
          'head-name',
          'interactive',
          'msgnum',
          'no-reschedule-failed-exec',
          'onto',
          'orig-head',
          'rewritten-list',
        ]);
      });
    });
  });

  describe('Given a later line the occupant refuses after an earlier pick replayed', () => {
    const seedLater = async () => {
      const ctx = createMemoryContext();
      await init(ctx);
      await setUser(ctx);
      await writeAddCommit(ctx, 'keep', 'keep\n', 'base');
      await branchCreate(ctx, { name: 'u' });
      await checkout(ctx, { rev: 'u' });
      await writeAddCommit(ctx, 'uu', 'uu\n', 'U');
      await checkout(ctx, { rev: 'main' });
      const w = await writeAddCommit(ctx, 'w', 'w\n', 'w');
      const x = await writeAddCommit(ctx, 'x', 'x\n', 'x');
      const y = await writeAddCommit(ctx, 'n', 'n\n', 'y');
      return { ctx, w, x, y };
    };

    describe('When the edit stop is continued', () => {
      it('Then the replayed pick is rewritten and the refused line heads the todo', async () => {
        // Arrange
        const { ctx, w, x, y } = await seedLater();
        await rebaseRun(ctx, {
          upstream: 'u',
          interactive: [
            { action: 'edit', oid: w },
            { action: 'pick', oid: x },
            { action: 'pick', oid: y },
          ],
        });
        await occupy(ctx);
        const sut = rebaseContinue;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual(OCCUPIED);
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\npick ${y} # y\n`);
        expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${y} # y\n`);
        expect(await readMerge(ctx, 'end')).toBe('3\n');
        expect(await readMerge(ctx, 'msgnum')).toBe('3\n');
        const pairs = (await readMerge(ctx, 'rewritten-list')).trim().split('\n');
        expect(pairs.map((pair) => pair.split(' ')[0])).toEqual([w, x]);
        expect(pairs[1]?.split(' ')[1]).toBe(head);
      });
    });
  });

  describe('Given a rescheduled interactive pick and a tracked file replaced by an untracked one', () => {
    describe('When the rebase is skipped', () => {
      it('Then the skip refuses and the state is kept', async () => {
        // Arrange
        const { ctx, w, x } = await refusedAfterEditStop();
        await ctx.fs.rm(work(ctx, 'n'));
        await rm(ctx, ['keep'], { cached: true });
        await ctx.fs.writeUtf8(work(ctx, 'keep'), 'occ\n');
        const sut = rebaseSkip;

        // Act
        const data = await dataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['keep'] });
        expect(await readMerge(ctx, 'done')).toBe(`edit ${w} # w\npick ${x} # x\n`);
        expect(await readMerge(ctx, 'msgnum')).toBe('2\n');
      });
    });
  });
});

const gitFileExists = (ctx: Context, name: string): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/${name}`);

const plantStopMarkers = async (ctx: Context): Promise<void> => {
  const stopped = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/rebase-merge/stopped-sha`);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`, stopped);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, stopped);
};

const resolveToHead = async (ctx: Context, content: string): Promise<void> => {
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), content);
  await add(ctx, ['f.txt']);
};

const interactiveStop = async (
  lastLine: boolean,
): Promise<Awaited<ReturnType<typeof seedTopicConflict>>> => {
  const seeded = await seedTopicConflict();
  const { ctx, t1, t2, t3 } = seeded;
  const tail = lastLine ? [] : [{ action: 'pick' as const, oid: t3 }];
  await rebaseRun(ctx, {
    upstream: 'main',
    interactive: [
      { action: 'pick', oid: t1 },
      { action: 'reword', oid: t2, message: 'reworded' },
      ...tail,
    ],
  });
  await plantStopMarkers(ctx);
  return seeded;
};

describe('rebase stop cleanup on resume', () => {
  describe('Given a flat conflict stop resolved back to HEAD', () => {
    describe('When continued', () => {
      it('Then MERGE_MSG is gone', async () => {
        // Arrange
        const ctx = await seedConflict();
        await resolveToHead(ctx, 'l1\nMAIN\n');
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'MERGE_MSG')).toBe(false);
      });

      it('Then CHERRY_PICK_HEAD is gone and AUTO_MERGE is kept', async () => {
        // Arrange
        const ctx = await seedConflict();
        await plantStopMarkers(ctx);
        await resolveToHead(ctx, 'l1\nMAIN\n');
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await gitFileExists(ctx, 'AUTO_MERGE')).toBe(true);
      });
    });
  });

  describe('Given a flat conflict stop resolved with a change and a CHERRY_PICK_HEAD', () => {
    describe('When continued', () => {
      it('Then CHERRY_PICK_HEAD is gone', async () => {
        // Arrange
        const ctx = await seedConflict();
        await plantStopMarkers(ctx);
        await resolveToHead(ctx, 'l1\nRESOLVED\n');
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      });
    });
  });

  describe('Given an interactive conflict stop on a middle reword resolved back to HEAD', () => {
    describe('When continued', () => {
      it('Then MERGE_MSG and CHERRY_PICK_HEAD are gone', async () => {
        // Arrange
        const { ctx } = await interactiveStop(false);
        await resolveToHead(ctx, 'MAIN\n');
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'MERGE_MSG')).toBe(false);
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      });
    });
  });

  describe('Given an interactive conflict stop on the last reword resolved back to HEAD', () => {
    describe('When continued', () => {
      it('Then CHERRY_PICK_HEAD is gone and AUTO_MERGE is kept', async () => {
        // Arrange
        const { ctx } = await interactiveStop(true);
        await resolveToHead(ctx, 'MAIN\n');
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await gitFileExists(ctx, 'AUTO_MERGE')).toBe(true);
      });
    });
  });

  describe('Given an interactive conflict stop on a middle line', () => {
    describe('When skipped', () => {
      it('Then MERGE_MSG and CHERRY_PICK_HEAD are gone', async () => {
        // Arrange
        const { ctx } = await interactiveStop(false);
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'MERGE_MSG')).toBe(false);
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      });
    });
  });

  describe('Given an interactive conflict stop on the last line', () => {
    describe('When skipped', () => {
      it('Then MERGE_MSG, CHERRY_PICK_HEAD and AUTO_MERGE are gone', async () => {
        // Arrange
        const { ctx } = await interactiveStop(true);
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await gitFileExists(ctx, 'MERGE_MSG')).toBe(false);
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
        expect(await gitFileExists(ctx, 'AUTO_MERGE')).toBe(false);
      });
    });
  });
});

const seedScriptedConflict = async (
  script: Partial<Record<HookName, HookScript>>,
): Promise<{ ctx: Context; log: ScriptedHookCall[] }> => {
  let ctx!: Context;
  const { runner, log } = scriptedHookRunner(() => ctx, script);
  ctx = createMemoryContext({ hooks: runner });
  await seedConflict(ctx);
  log.length = 0;
  return { ctx, log };
};

const resolveConflict = async (ctx: Context): Promise<void> => {
  await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
  await add(ctx, ['f.txt']);
};

describe('rebaseContinue (commit hooks)', () => {
  describe('Given a flat conflict stop resolved with every commit hook wired', () => {
    describe('When continued', () => {
      it('Then the resolution commit fires prepare-commit-msg with the stop message and post-commit', async () => {
        // Arrange
        const { ctx, log } = await seedScriptedConflict({});
        await resolveConflict(ctx);
        const sut = rebaseContinue;
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;

        // Act
        await sut(ctx);

        // Assert
        const commitHooks = log.filter((call) => !rebaseRewriteCall(call));
        expect(commitHooks.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          {
            name: 'prepare-commit-msg',
            args: [editMsg, 'message'],
            file: 't2\n\n# Conflicts:\n#\tf.txt\n',
          },
          { name: 'post-commit', args: [], file: undefined },
        ]);
      });
    });
  });
});

describe('rebaseContinue (meld commit hooks)', () => {
  describe('Given a squash meld conflict resolved with every commit hook wired', () => {
    describe('When continued', () => {
      it('Then the group commit fires prepare-commit-msg with the template, post-commit, then post-rewrite amend', async () => {
        // Arrange
        let ctx!: Context;
        const { runner, log } = scriptedHookRunner(() => ctx, {});
        ctx = createMemoryContext({ hooks: runner });
        const { t1, t2 } = await seedTopicConflictOn(ctx);
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });
        await resolveConflict(ctx);
        log.length = 0;
        const sut = rebaseContinue;
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;

        // Act
        await sut(ctx);

        // Assert
        const commitHooks = log.filter((call) => !rebaseRewriteCall(call));
        expect(commitHooks.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          {
            name: 'prepare-commit-msg',
            args: [editMsg, 'message'],
            file: '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1 subject\n\n# This is the commit message #2:\n\nt2 subject\n',
          },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['amend'], file: undefined },
        ]);
      });
    });
  });
});

const hookNames = (log: ReadonlyArray<ScriptedHookCall>): ReadonlyArray<string> =>
  log.filter((call) => !rebaseRewriteCall(call)).map(({ name }) => name);

const seedScriptedMeldStop = async (
  script: Partial<Record<HookName, HookScript>>,
): Promise<{ ctx: Context; log: ScriptedHookCall[] }> => {
  let ctx!: Context;
  const { runner, log } = scriptedHookRunner(() => ctx, script);
  ctx = createMemoryContext({ hooks: runner });
  const { t1, t2 } = await seedTopicConflictOn(ctx);
  await rebaseRun(ctx, {
    upstream: 'main',
    interactive: [
      { action: 'pick', oid: t1 },
      { action: 'squash', oid: t2 },
    ],
  });
  await resolveConflict(ctx);
  log.length = 0;
  return { ctx, log };
};

const refusalOf = async (run: () => Promise<unknown>): Promise<TsgitError['data']> => {
  try {
    await run();
  } catch (err) {
    return (err as TsgitError).data;
  }
  throw new Error('expected a refusal');
};

describe('rebaseContinue (commit hooks, further stop kinds)', () => {
  describe('Given an interactive pick stop resolved', () => {
    describe('When continued', () => {
      it('Then it fires prepare-commit-msg then post-commit', async () => {
        // Arrange
        let ctx!: Context;
        const { runner, log } = scriptedHookRunner(() => ctx, {});
        ctx = createMemoryContext({ hooks: runner });
        const { t1, t2 } = await seedTopicConflictOn(ctx);
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
          ],
        });
        await resolveConflict(ctx);
        log.length = 0;
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(hookNames(log)).toEqual(['prepare-commit-msg', 'post-commit']);
        expect(log[0]?.args[1]).toBe('message');
      });
    });
  });

  describe('Given a prepare-commit-msg that rewrites the message', () => {
    describe('When a flat stop is continued', () => {
      it('Then the commit and its reflog entry carry the rewritten message', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        const { ctx } = await seedScriptedConflict(script);
        await resolveConflict(ctx);
        script['prepare-commit-msg'] = { rewrite: 'rewritten by prepare-commit-msg\n' };
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        expect((await readCommit(ctx, tip)).message).toBe('rewritten by prepare-commit-msg\n');
        expect(await reflogMessages(ctx, 'HEAD')).toContain(
          'rebase (continue): rewritten by prepare-commit-msg',
        );
      });
    });
  });

  describe('Given a refusing prepare-commit-msg', () => {
    describe('When a flat stop is continued', () => {
      it('Then it throws HOOK_FAILED and keeps the stop with the resolution staged', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        const { ctx } = await seedScriptedConflict(script);
        await resolveConflict(ctx);
        script['prepare-commit-msg'] = { exitCode: 1 };
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const indexBefore = (await readIndex(ctx)).entries;
        const sut = rebaseContinue;

        // Act
        const data = await refusalOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await gitFileExists(ctx, 'MERGE_MSG')).toBe(true);
        expect(await gitFileExists(ctx, 'rebase-merge/stopped-sha')).toBe(true);
        expect(await gitFileExists(ctx, 'rebase-merge/message')).toBe(true);
        expect((await readIndex(ctx)).entries).toEqual(indexBefore);
      });
    });

    describe('When a meld stop is continued', () => {
      it('Then it throws HOOK_FAILED and keeps the stop with the resolution staged', async () => {
        // Arrange
        const script: Partial<Record<HookName, HookScript>> = {};
        const { ctx } = await seedScriptedMeldStop(script);
        script['prepare-commit-msg'] = { exitCode: 1 };
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const indexBefore = (await readIndex(ctx)).entries;
        const sut = rebaseContinue;

        // Act
        const data = await refusalOf(() => sut(ctx));

        // Assert
        expect(data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
        expect(await gitFileExists(ctx, 'MERGE_MSG')).toBe(true);
        expect(await gitFileExists(ctx, 'rebase-merge/stopped-sha')).toBe(true);
        expect(await gitFileExists(ctx, 'rebase-merge/message')).toBe(true);
        expect((await readIndex(ctx)).entries).toEqual(indexBefore);
      });
    });
  });
});

const GROUP_LINES = ['pick t1', 'squash t2', 'squash t3'] as const;

describe('rebaseSkip (a skipped member ends its group)', () => {
  describe('Given a squash group whose last member conflicts', () => {
    describe('When the conflicted member is skipped', () => {
      it('Then the group is re-committed with the cleaned template and maps every member to it', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const seeded = await seedFourConflicting(runner);
        const { ctx, t1, t2, t3 } = seeded;
        await rebaseRun(ctx, { upstream: 'main', interactive: planOf(GROUP_LINES, seeded) });
        const groupHead = await resolveRef(ctx, 'HEAD' as RefName);
        const groupData = await readCommit(ctx, groupHead);
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        const tipData = await readCommit(ctx, tip);
        expect(tipData.message).toBe('t1 subject\n\nt2 subject\n');
        expect(tipData.tree).toBe(groupData.tree);
        expect(tipData.parents).toEqual(groupData.parents);
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe('rebase (continue): t1 subject');
        expect(
          amendRewrites(runner)
            .map((call) => call.stdin)
            .slice(-1),
        ).toEqual([`${groupHead} ${tip}\n`]);
        expect(rebaseRewrites(runner)[0]?.stdin).toBe(`${t1} ${tip}\n${t2} ${tip}\n${t3} ${tip}\n`);
      });
    });
  });
});

type SkipLine = { action: 'pick' | 'drop' | 'edit' | 'reword' | 'squash' | 'fixup'; of: 't4' };

const tipMessageAfterSkip = async (
  lines: ReadonlyArray<string>,
  after: ReadonlyArray<SkipLine>,
): Promise<string> => {
  const seeded = await seedFourConflicting();
  const { ctx } = seeded;
  const plan = [
    ...planOf(lines, seeded),
    ...after.map(({ action, of }) => ({ action, oid: seeded[of], message: 't4 reworded' })),
  ];
  await rebaseRun(ctx, { upstream: 'main', interactive: plan });
  await rebaseSkip(ctx);
  return (await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName))).message;
};

describe('rebaseSkip (guards on re-committing a group)', () => {
  describe('Given the group stop was committed by hand', () => {
    describe('When the conflicted member is skipped', () => {
      it('Then no amend fires and HEAD stays the commit made by hand', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const seeded = await seedFourConflicting(runner);
        const { ctx } = seeded;
        await rebaseRun(ctx, { upstream: 'main', interactive: planOf(GROUP_LINES, seeded) });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'R\n');
        await add(ctx, ['f.txt']);
        const byHand = (await commit(ctx, { message: 'by hand' })).id;
        const amendsBefore = amendRewrites(runner).map((call) => call.stdin);
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(byHand);
        expect(amendRewrites(runner).map((call) => call.stdin)).toEqual(amendsBefore);
      });
    });
  });

  describe('Given a group of the base and the skipped member only', () => {
    describe('When the conflicted member is skipped', () => {
      it('Then no re-commit happens and HEAD stays the base commit with its raw message', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, t1, t2 } = await seedTopicConflict(runner);
        await rebaseRun(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });
        const groupHead = await resolveRef(ctx, 'HEAD' as RefName);
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(groupHead);
        expect((await readCommit(ctx, groupHead)).message).toBe('t1 subject\n');
        expect(amendRewrites(runner)).toEqual([]);
      });
    });
  });
});

describe('rebaseSkip (what follows the skipped member)', () => {
  describe.each([
    { title: 'a pick', after: [{ action: 'pick', of: 't4' }] },
    { title: 'a drop', after: [{ action: 'drop', of: 't4' }] },
    { title: 'an edit', after: [{ action: 'edit', of: 't4' }] },
    { title: 'a reword', after: [{ action: 'reword', of: 't4' }] },
    { title: 'the end of the todo', after: [] },
  ] as const)('Given $title follows the skipped member', ({ after }) => {
    describe('When the conflicted member is skipped', () => {
      it('Then the group is re-committed with the cleaned template', async () => {
        // Arrange
        const sut = tipMessageAfterSkip;

        // Act
        const result = await sut(GROUP_LINES, after);

        // Assert
        expect(result).toBe('t1 subject\n\nt2 subject\n');
      });
    });
  });

  describe.each([
    { title: 'a squash', after: [{ action: 'squash', of: 't4' }] },
    { title: 'a fixup', after: [{ action: 'fixup', of: 't4' }] },
  ] as const)('Given $title follows the skipped member', ({ after }) => {
    describe('When the conflicted member is skipped', () => {
      it('Then the group stays open on its raw template', async () => {
        // Arrange
        const sut = tipMessageAfterSkip;

        // Act
        const result = await sut(GROUP_LINES, after);

        // Assert
        expect(result).toBe(
          '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1 subject\n\n# This is the commit message #2:\n\nt2 subject\n',
        );
      });
    });
  });

  describe.each([
    { title: 'a fixup chain', lines: ['pick t1', 'fixup t2', 'fixup t3'], message: 't1 subject\n' },
    {
      title: 'a squash then a fixup',
      lines: ['pick t1', 'squash t2', 'fixup t3'],
      message: 't1 subject\n\nt2 subject\n',
    },
    {
      title: 'a fixup then a squash',
      lines: ['pick t1', 'fixup t2', 'squash t3'],
      message: 't1 subject\n',
    },
  ])('Given $title ending on the conflicted member', ({ lines, message }) => {
    describe('When the conflicted member is skipped', () => {
      it('Then the re-committed message keeps only the members that were not fixups', async () => {
        // Arrange
        const sut = tipMessageAfterSkip;

        // Act
        const result = await sut(lines, []);

        // Assert
        expect(result).toBe(message);
      });
    });
  });
});

const seedScriptedGroupStop = async (
  script: Partial<Record<HookName, HookScript>>,
): Promise<{ ctx: Context; log: ScriptedHookCall[]; oids: Oids }> => {
  let ctx!: Context;
  const { runner, log } = scriptedHookRunner(() => ctx, script);
  ctx = createMemoryContext({ hooks: runner });
  const oids = await seedFourConflictingOn(ctx);
  await rebaseRun(ctx, { upstream: 'main', interactive: planOf(GROUP_LINES, oids) });
  log.length = 0;
  return { ctx, log, oids };
};

describe('rebaseSkip (commit hooks over the re-committed group)', () => {
  describe('Given every commit hook wired and a group ending on the skipped member', () => {
    describe('When the conflicted member is skipped', () => {
      it('Then prepare-commit-msg sees HEAD message with source commit, then post-commit, then post-rewrite amend', async () => {
        // Arrange
        const { ctx, log } = await seedScriptedGroupStop({});
        const groupMessage = (await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName)))
          .message;
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        const commitHooks = log.filter((call) => !rebaseRewriteCall(call));
        expect(commitHooks.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          {
            name: 'prepare-commit-msg',
            args: [editMsg, 'commit', 'HEAD'],
            file: groupMessage,
          },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['amend'], file: undefined },
        ]);
      });
    });
  });

  describe('Given a prepare-commit-msg that rewrites the message', () => {
    describe('When the conflicted member is skipped', () => {
      it('Then the re-commit and its reflog entry carry the cleaned rewrite', async () => {
        // Arrange
        const { ctx } = await seedScriptedGroupStop({
          'prepare-commit-msg': { rewrite: '# dropped\nrewritten by prepare-commit-msg\n' },
        });
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'HEAD' as RefName);
        expect((await readCommit(ctx, tip)).message).toBe('rewritten by prepare-commit-msg\n');
        expect(await reflogMessages(ctx, 'HEAD')).toContain(
          'rebase (continue): rewritten by prepare-commit-msg',
        );
      });
    });
  });
});

const refusedGroupSkip = async (): Promise<{
  ctx: Context;
  oids: Oids;
  groupHead: ObjectId;
  script: Partial<Record<HookName, HookScript>>;
  log: ScriptedHookCall[];
  data: TsgitError['data'];
}> => {
  const script: Partial<Record<HookName, HookScript>> = {};
  const { ctx, oids, log } = await seedScriptedGroupStop(script);
  const groupHead = await resolveRef(ctx, 'HEAD' as RefName);
  script['prepare-commit-msg'] = { exitCode: 1 };
  const data = await refusalOf(() => rebaseSkip(ctx));
  delete script['prepare-commit-msg'];
  return { ctx, oids, groupHead, script, log, data };
};

describe('rebaseSkip (a refusing prepare-commit-msg)', () => {
  describe('Given the hook refuses the re-commit of the group', () => {
    describe('When the conflicted member is skipped', () => {
      it('Then it throws HOOK_FAILED naming the hook and its exit code', async () => {
        // Arrange
        const sut = refusedGroupSkip;

        // Act
        const { data } = await sut();

        // Assert
        expect(data).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
      });

      it('Then HEAD stays the group commit and the skipped line is already dropped from current-fixups', async () => {
        // Arrange
        const sut = refusedGroupSkip;

        // Act
        const { ctx, oids, groupHead } = await sut();

        // Assert
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(groupHead);
        expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${oids.t2}`);
        expect(await readMerge(ctx, 'amend')).toBe(`${groupHead}\n`);
        expect(await readMerge(ctx, 'rewritten-pending')).toBe(`${oids.t1}\n${oids.t2}\n`);
        expect(await resolveRef(ctx, 'REBASE_HEAD' as RefName)).toBe(oids.t3);
      });
    });

    describe('When the rebase is then continued', () => {
      it('Then it ends at the group commit with no amend and maps every member to it', async () => {
        // Arrange
        const { ctx, oids, groupHead, log } = await refusedGroupSkip();
        log.length = 0;
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(groupHead);
        expect(log.filter((call) => call.args[0] === 'amend')).toEqual([]);
        const [mapped] = log.filter((call) => call.args[0] === 'rebase');
        expect(mapped?.stdin).toBe(
          `${oids.t1} ${groupHead}\n${oids.t2} ${groupHead}\n${oids.t3} ${groupHead}\n`,
        );
      });
    });

    describe('When the rebase is then skipped again', () => {
      it('Then it ends at the group commit and maps every member to it', async () => {
        // Arrange
        const { ctx, oids, groupHead, log } = await refusedGroupSkip();
        log.length = 0;
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(groupHead);
        expect(log.filter((call) => call.args[0] === 'amend')).toEqual([]);
        const [mapped] = log.filter((call) => call.args[0] === 'rebase');
        expect(mapped?.stdin).toBe(
          `${oids.t1} ${groupHead}\n${oids.t2} ${groupHead}\n${oids.t3} ${groupHead}\n`,
        );
      });
    });
  });
});

interface FlatPickSeed {
  readonly ctx: Context;
  readonly log: ScriptedHookCall[];
  readonly mainTip: ObjectId;
  readonly t1: ObjectId;
  readonly t2: ObjectId;
}

/** main: base; topic off base adds t1, t2; main advances with m1. HEAD on topic. */
const seedFlatPicks = async (
  script: Partial<Record<HookName, HookScript>>,
  config = '',
): Promise<FlatPickSeed> => {
  let ctx!: Context;
  const live: Partial<Record<HookName, HookScript>> = {};
  const { runner, log } = scriptedHookRunner(() => ctx, live);
  ctx = createMemoryContext({ hooks: runner });
  await init(ctx);
  await setUser(ctx);
  if (config !== '') await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode(config));
  await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const t1 = await writeAddCommit(ctx, 't1.txt', 't1\n', 't1\n');
  const t2 = await writeAddCommit(ctx, 't2.txt', 't2\n', 't2\n');
  await checkout(ctx, { rev: 'main' });
  const mainTip = await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  log.length = 0;
  Object.assign(live, script);
  return { ctx, log, mainTip, t1, t2 };
};

const dataOfError = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    return (err as TsgitError).data;
  }
  return undefined;
};

const SKIP_DROPPED_MARKERS: ReadonlyArray<string> = ['AUTO_MERGE', 'CHERRY_PICK_HEAD', 'MERGE_MSG'];
const SKIP_KEPT_MARKERS: ReadonlyArray<string> = ['REBASE_HEAD', 'ORIG_HEAD'];

/** git's skip resets to HEAD and drops the pick markers before its sequencer dies on the
 *  config; every `rebase-merge/` file, `REBASE_HEAD` and `ORIG_HEAD` stay as they were. */
const expectSkippedStop = async (
  ctx: Context,
  before: ReadonlyMap<string, string>,
): Promise<void> => {
  const gitDir = ctx.layout.gitDir;
  const kept = SKIP_KEPT_MARKERS.map((name) => `${gitDir}/${name}`);
  const stopState = (files: ReadonlyMap<string, string>) =>
    [...files].filter(
      ([file]) => file.startsWith(`${gitDir}/rebase-merge/`) || kept.includes(file),
    );
  expect(stopState(await snapshotFiles(ctx))).toEqual(stopState(before));
  for (const name of SKIP_DROPPED_MARKERS) {
    expect(await ctx.fs.exists(`${gitDir}/${name}`)).toBe(false);
  }
  const head = await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName));
  expect(await stagedChangePaths(ctx, head.tree)).toEqual([]);
  expect(await unstagedChangePaths(ctx)).toEqual([]);
};

const headMessage = async (ctx: Context): Promise<string> =>
  (await readCommit(ctx, await resolveRef(ctx, 'HEAD' as RefName))).message;

const REWRITTEN = 'NEW t2\n\n# a note\nadded  \n\n';

describe('rebaseRun (flat pick commit hooks)', () => {
  describe('Given every hook is wired and two picks replay onto an advanced main', () => {
    describe('When the rebase runs', () => {
      it('Then each pick fires prepare-commit-msg then post-commit before post-rewrite', async () => {
        // Arrange
        const { ctx, log } = await seedFlatPicks({});
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        const fired = log.filter(
          (call) => call.name !== 'pre-rebase' && call.name !== 'post-checkout',
        );
        expect(fired.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          { name: 'prepare-commit-msg', args: [editMsg, 'message'], file: 't1\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'prepare-commit-msg', args: [editMsg, 'message'], file: 't2\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['rebase'], file: undefined },
        ]);
      });
    });

    describe('When the hook rewrites the message', () => {
      it('Then the commit keeps that text verbatim and the reflog reads its subject', async () => {
        // Arrange
        const { ctx } = await seedFlatPicks({ 'prepare-commit-msg': { rewrite: REWRITTEN } });
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await headMessage(ctx)).toBe(REWRITTEN);
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe('rebase (pick): NEW t2');
      });
    });
  });

  describe('Given a runner that reports no hook installed', () => {
    describe('When the rebase runs', () => {
      it('Then no COMMIT_EDITMSG is written and post-commit is still asked for', async () => {
        // Arrange
        const runner = new MemoryHookRunner({});
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
        await writeAddCommit(ctx, 't2.txt', 't2\n', 't2');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        const seeded = runner.calls.length;
        await ctx.fs.rmRecursive(`${ctx.layout.gitDir}/COMMIT_EDITMSG`);
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(false);
        expect(
          runner.calls
            .slice(seeded)
            .map((call) => call.name)
            .filter((name) => name !== 'pre-rebase' && name !== 'post-checkout'),
        ).toEqual(['post-commit', 'post-commit', 'post-rewrite']);
      });
    });
  });

  describe('Given a context without a hook runner', () => {
    describe('When the rebase runs', () => {
      it('Then no COMMIT_EDITMSG is written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await setUser(ctx);
        await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        await branchCreate(ctx, { name: 'topic' });
        await checkout(ctx, { rev: 'topic' });
        await writeAddCommit(ctx, 't1.txt', 't1\n', 't1');
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'm1.txt', 'm1\n', 'm1');
        await checkout(ctx, { rev: 'topic' });
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(false);
      });
    });
  });

  describe('Given the topic already sits on the upstream tip', () => {
    describe('When the rebase runs', () => {
      it('Then no commit hook fires for the fast-forwarded picks', async () => {
        // Arrange
        const { ctx, log } = await seedFlatPicks({});
        await checkout(ctx, { rev: 'main' });
        await writeAddCommit(ctx, 'ahead.txt', 'a\n', 'ahead');
        await checkout(ctx, { rev: 'topic' });
        await rebaseRun(ctx, { upstream: 'main' });
        log.length = 0;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(log.map((call) => call.name)).not.toContain('prepare-commit-msg');
        expect(log.map((call) => call.name)).not.toContain('post-commit');
      });
    });
  });

  describe('Given commit.cleanup strip and a hook that appends a comment', () => {
    describe('When the rebase runs', () => {
      it('Then the comment is stripped from the commit', async () => {
        // Arrange
        const { ctx } = await seedFlatPicks(
          { 'prepare-commit-msg': { rewrite: REWRITTEN } },
          '\n[commit]\n\tcleanup = strip\n',
        );
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await headMessage(ctx)).toBe('NEW t2\n\nadded\n');
      });
    });
  });

  describe('Given commit.cleanup strip, core.commentChar `;` and a hook that appends comments', () => {
    describe('When the rebase runs', () => {
      it('Then only the lines opening with `;` are dropped', async () => {
        // Arrange
        const { ctx } = await seedFlatPicks(
          { 'prepare-commit-msg': { rewrite: 'NEW t2\n\n# h\n; semi\n' } },
          '\n[core]\n\tcommentChar = ";"\n[commit]\n\tcleanup = strip\n',
        );
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await headMessage(ctx)).toBe('NEW t2\n\n# h\n');
      });
    });
  });

  describe('Given commit.cleanup whitespace and a hook that appends a comment', () => {
    describe('When the rebase runs', () => {
      it('Then only the whitespace is cleaned', async () => {
        // Arrange
        const { ctx } = await seedFlatPicks(
          { 'prepare-commit-msg': { rewrite: REWRITTEN } },
          '\n[commit]\n\tcleanup = whitespace\n',
        );
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await headMessage(ctx)).toBe('NEW t2\n\n# a note\nadded\n');
      });
    });
  });

  describe('Given a hook that empties the message', () => {
    describe('When the rebase runs', () => {
      it('Then the commit is empty and the reflog subject has no trailing space', async () => {
        // Arrange
        const { ctx } = await seedFlatPicks({ 'prepare-commit-msg': { rewrite: '' } });
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await headMessage(ctx)).toBe('');
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe('rebase (pick):');
      });
    });
  });

  describe('Given a prepare-commit-msg hook that refuses', () => {
    describe('When the first pick runs', () => {
      it('Then it stops on the pick with git’s files and throws HOOK_FAILED', async () => {
        // Arrange
        const { ctx, log, mainTip, t1 } = await seedFlatPicks({
          'prepare-commit-msg': { exitCode: 1 },
        });
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(error).toMatchObject({
          code: 'HOOK_FAILED',
          hook: 'prepare-commit-msg',
          exitCode: 1,
        });
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
        const gitDir = ctx.layout.gitDir;
        expect(await readMerge(ctx, 'message')).toBe('t1\n');
        expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe('t1\n');
        expect(await ctx.fs.readUtf8(`${gitDir}/CHERRY_PICK_HEAD`)).toBe(`${t1}\n`);
        expect(await ctx.fs.readUtf8(`${gitDir}/REBASE_HEAD`)).toBe(`${t1}\n`);
        expect(await ctx.fs.exists(`${gitDir}/rebase-merge/amend`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${gitDir}/COMMIT_EDITMSG`)).toBe('t1\n');
        expect(log.map((call) => call.name)).not.toContain('post-commit');
      });
    });
  });

  describe('Given a valueless commit.cleanup', () => {
    describe('When the rebase starts', () => {
      it('Then it refuses before any state change', async () => {
        // Arrange
        const { ctx, mainTip } = await seedFlatPicks({}, '\n[commit]\n\tcleanup\n');
        const topic = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() => sut(ctx, { upstream: 'main' }));

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(topic);
        expect(topic).not.toBe(mainTip);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When the plain or the interactive rebase starts', () => {
      it.each([
        ['plain', (): Partial<RebaseRunInput> => ({})],
        [
          'interactive',
          (t1: ObjectId): Partial<RebaseRunInput> => ({
            interactive: [{ action: 'pick', oid: t1 }],
          }),
        ],
      ])('Then the %s run fires pre-rebase before it refuses', async (_mode, todo) => {
        // Arrange
        const { ctx, log, t1 } = await seedFlatPicks({}, '\n[commit]\n\tcleanup\n');
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() => sut(ctx, { upstream: 'main', ...todo(t1) }));

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        expect(log.map((call) => [call.name, ...call.args])).toEqual([['pre-rebase', 'main']]);
        expect(await headIsSymbolic(ctx)).toBe(true);
      });
    });

    describe('When a rebase of a dirty tree starts with autostash', () => {
      it.each([
        ['plain', (): Partial<RebaseRunInput> => ({})],
        [
          'interactive',
          (t1: ObjectId): Partial<RebaseRunInput> => ({
            interactive: [{ action: 'pick', oid: t1 }],
          }),
        ],
      ])('Then the %s run refuses with the autostash kept in rebase-merge', async (_mode, todo) => {
        // Arrange
        const { ctx, t1 } = await seedFlatPicks({}, '\n[commit]\n\tcleanup\n');
        const topic = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'dirty\n');
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() =>
          sut(ctx, { upstream: 'main', autostash: true, ...todo(t1) }),
        );

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        const names = await ctx.fs.readdir(`${ctx.layout.gitDir}/rebase-merge`);
        expect(names.map((entry) => entry.name)).toEqual(['autostash']);
        const stash = (await readMerge(ctx, 'autostash')).trim() as ObjectId;
        expect((await readCommit(ctx, stash)).parents[0]).toBe(topic);
        expect(await ctx.fs.readUtf8(work(ctx, 'base.txt'))).toBe('base\n');
        expect(await headIsSymbolic(ctx)).toBe(true);
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(topic);
      });
    });

    describe('When a conflict stop is continued', () => {
      const conflictStop = async (): Promise<Context> => {
        const ctx = await seedConflict();
        await appendConfig(ctx, '\n[commit]\n\tcleanup\n');
        invalidateConfigCache(ctx);
        return ctx;
      };

      it('Then continue over an unresolved conflict refuses on the conflict first', async () => {
        // Arrange
        const ctx = await conflictStop();
        const before = await snapshotFiles(ctx);
        const sut = rebaseContinue;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toMatchObject({ code: 'MERGE_HAS_CONFLICTS', paths: ['f.txt'] });
        expect(await snapshotFiles(ctx)).toEqual(before);
      });

      it('Then continue over an unresolved conflict and an unstaged change refuses on the change first', async () => {
        // Arrange
        const ctx = await conflictStop();
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'changed\n');
        const before = await snapshotFiles(ctx);
        const sut = rebaseContinue;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });

    describe('When a refused stop is continued, skipped or aborted', () => {
      const refusedStop = async (): Promise<Context> => {
        const { ctx } = await seedFlatPicks({ 'prepare-commit-msg': { exitCode: 1 } });
        await rebaseRun(ctx, { upstream: 'main' }).catch(() => undefined);
        await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('\n[commit]\n\tcleanup\n'));
        invalidateConfigCache(ctx);
        return ctx;
      };

      it('Then continue refuses and leaves the stop untouched', async () => {
        // Arrange
        const ctx = await refusedStop();
        const before = await snapshotFiles(ctx);
        const sut = rebaseContinue;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        expect(await snapshotFiles(ctx)).toEqual(before);
      });

      it('Then continue over an unstaged change refuses on the change first', async () => {
        // Arrange
        const ctx = await refusedStop();
        await ctx.fs.writeUtf8(work(ctx, 'base.txt'), 'changed\n');
        const sut = rebaseContinue;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['base.txt'],
          untracked: [],
        });
      });

      it('Then skip resets the stop and drops its pick markers before it refuses', async () => {
        // Arrange
        const ctx = await refusedStop();
        const before = await snapshotFiles(ctx);
        const sut = rebaseSkip;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        await expectSkippedStop(ctx, before);
        const gitDir = ctx.layout.gitDir;
        const marked = SKIP_DROPPED_MARKERS.filter((name) => before.has(`${gitDir}/${name}`));
        expect(marked).toEqual(SKIP_DROPPED_MARKERS);
        expect(await ctx.fs.exists(work(ctx, 't1.txt'))).toBe(false);
      });

      it('Then skip of a pick refused for a staged change resets it before it refuses', async () => {
        // Arrange
        const { ctx } = await seedStagedGitlink({ ontoSub: GITLINK_A });
        await dataOf(() => rebaseRun(ctx, { upstream: 'side' }));
        await appendConfig(ctx, '\n[commit]\n\tcleanup\n');
        invalidateConfigCache(ctx);
        const before = await snapshotFiles(ctx);
        const sut = rebaseSkip;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        await expectSkippedStop(ctx, before);
      });

      it('Then abort succeeds', async () => {
        // Arrange
        const ctx = await refusedStop();
        const sut = rebaseAbort;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });
  });
});

describe('rebaseRun (interactive pick-step commit hooks)', () => {
  const PICK_STEP_ONLY = (args: ReadonlyArray<string>): boolean => args[1] === 'message';

  describe('Given every hook is wired and two picks replay interactively', () => {
    describe('When the rebase runs', () => {
      it('Then each pick fires prepare-commit-msg then post-commit before post-rewrite', async () => {
        // Arrange
        const { ctx, log, t1, t2 } = await seedFlatPicks({});
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'pick', oid: t2 },
          ],
        });

        // Assert
        const fired = log.filter(
          (call) => call.name !== 'pre-rebase' && call.name !== 'post-checkout',
        );
        expect(fired.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          { name: 'prepare-commit-msg', args: [editMsg, 'message'], file: 't1\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'prepare-commit-msg', args: [editMsg, 'message'], file: 't2\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['rebase'], file: undefined },
        ]);
      });
    });

    describe('When the hook rewrites the message under commit.cleanup strip', () => {
      it('Then the commit keeps the cleaned text and the reflog reads its subject', async () => {
        // Arrange
        const { ctx, t1 } = await seedFlatPicks(
          { 'prepare-commit-msg': { rewrite: REWRITTEN } },
          '\n[commit]\n\tcleanup = strip\n',
        );
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', interactive: [{ action: 'pick', oid: t1 }] });

        // Assert
        expect(await headMessage(ctx)).toBe('NEW t2\n\nadded\n');
        expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe('rebase (pick): NEW t2');
      });
    });
  });

  describe('Given an edit line over a diverged pick', () => {
    describe('When the rebase runs', () => {
      it('Then the pair fires for its pick, the reflog reads rebase (edit) and it stops', async () => {
        // Arrange
        const { ctx, log, t1 } = await seedFlatPicks({});
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'main',
          interactive: [{ action: 'edit', oid: t1 }],
        });

        // Assert
        expect(result.kind).toBe('stopped');
        expect(
          log
            .filter((call) => call.name !== 'pre-rebase' && call.name !== 'post-checkout')
            .map((call) => call.name),
        ).toEqual(['prepare-commit-msg', 'post-commit']);
        expect((await reflogMessages(ctx, 'HEAD'))[0]).toBe('rebase (edit): t1');
      });
    });
  });

  describe('Given a reword line over a diverged pick', () => {
    describe('When the rebase runs', () => {
      it('Then the pick pair precedes the amend four and the pick step reads rebase (reword)', async () => {
        // Arrange
        const { ctx, log, t1 } = await seedFlatPicks({});
        const editMsg = `${ctx.layout.gitDir}/COMMIT_EDITMSG`;
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: 'main',
          interactive: [{ action: 'reword', oid: t1, message: 'R' }],
        });

        // Assert
        const fired = log.filter(
          (call) =>
            call.name !== 'pre-rebase' && call.name !== 'post-checkout' && !rebaseRewriteCall(call),
        );
        expect(fired.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          { name: 'prepare-commit-msg', args: [editMsg, 'message'], file: 't1\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'pre-commit', args: [], file: undefined },
          { name: 'prepare-commit-msg', args: [editMsg, 'commit', 'HEAD'], file: 't1\n' },
          { name: 'commit-msg', args: [editMsg], file: 'R\n' },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['amend'], file: undefined },
        ]);
        expect((await reflogMessages(ctx, 'HEAD'))[2]).toBe('rebase (reword): t1');
      });
    });
  });

  describe.each(['pick', 'edit', 'reword'] as const)(
    'Given a prepare-commit-msg hook that refuses the pick of a %s line',
    (action) => {
      describe('When the rebase runs', () => {
        it('Then it stops on the pick with git’s files, no amend, and throws HOOK_FAILED', async () => {
          // Arrange
          const { ctx, mainTip, t1, t2 } = await seedFlatPicks({
            'prepare-commit-msg': { exitCode: 1, refuseWhen: PICK_STEP_ONLY },
          });
          const sut = rebaseRun;

          // Act
          const error = await dataOfError(() =>
            sut(ctx, {
              upstream: 'main',
              interactive: [
                action === 'reword' ? { action, oid: t1, message: 'R' } : { action, oid: t1 },
                { action: 'pick', oid: t2 },
              ],
            }),
          );

          // Assert
          expect(error).toMatchObject({
            code: 'HOOK_FAILED',
            hook: 'prepare-commit-msg',
            exitCode: 1,
          });
          expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(mainTip);
          const gitDir = ctx.layout.gitDir;
          expect(await readMerge(ctx, 'message')).toBe('t1\n');
          expect(await ctx.fs.readUtf8(`${gitDir}/MERGE_MSG`)).toBe('t1\n');
          expect(await ctx.fs.readUtf8(`${gitDir}/CHERRY_PICK_HEAD`)).toBe(`${t1}\n`);
          expect(await ctx.fs.exists(`${gitDir}/rebase-merge/amend`)).toBe(false);
          expect(await readMerge(ctx, 'done')).toBe(`${action} ${t1} # t1\n`);
          expect(await readMerge(ctx, 'git-rebase-todo')).toBe(`pick ${t2} # t2\n`);
        });
      });
    },
  );

  describe('Given a valueless commit.cleanup', () => {
    describe('When an interactive rebase starts', () => {
      it('Then it refuses before any state change', async () => {
        // Arrange
        const { ctx, t1 } = await seedFlatPicks({}, '\n[commit]\n\tcleanup\n');
        const topic = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() =>
          sut(ctx, { upstream: 'main', interactive: [{ action: 'pick', oid: t1 }] }),
        );

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(topic);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge`)).toBe(false);
      });
    });

    describe('When an interactive stop is skipped', () => {
      const conflictStop = async (): Promise<Context> => {
        const { ctx, t1, t2, t3 } = await seedTopicConflict();
        const picks = [t1, t2, t3].map((oid) => ({ action: 'pick' as const, oid }));
        await rebaseRun(ctx, { upstream: 'main', interactive: picks });
        return ctx;
      };
      const editStop = async (): Promise<Context> => {
        const { ctx, t1, t2 } = await seedFlatPicks({});
        const todo = [
          { action: 'edit' as const, oid: t1 },
          { action: 'pick' as const, oid: t2 },
        ];
        await rebaseRun(ctx, { upstream: 'main', interactive: todo });
        return ctx;
      };

      it.each([
        ['conflict', conflictStop],
        ['edit', editStop],
      ])('Then the %s stop is reset before the skip refuses', async (_stop, stopOn) => {
        // Arrange
        const ctx = await stopOn();
        await appendConfig(ctx, '\n[commit]\n\tcleanup\n');
        invalidateConfigCache(ctx);
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        const before = await snapshotFiles(ctx);
        const sut = rebaseSkip;

        // Act
        const error = await dataOfError(() => sut(ctx));

        // Assert
        expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        await expectSkippedStop(ctx, before);
        expect(await resolveRef(ctx, 'HEAD' as RefName)).toBe(head);
      });
    });
  });
});

const HOOK_TEXT = '\n# hook note\nadded  \n\n';

const appendingHook: HookScript = {
  effect: async (ctx) => ctx.fs.append(`${ctx.layout.gitDir}/COMMIT_EDITMSG`, encode(HOOK_TEXT)),
};

interface MeldSeed {
  readonly ctx: Context;
  readonly log: ScriptedHookCall[];
  readonly base: ObjectId;
  readonly t1: ObjectId;
  readonly t2: ObjectId;
  readonly t3: ObjectId;
}

/** base; topic adds t1, t2, t3 (HEAD on topic), so a rebase onto `base` fast-forwards `pick t1`. */
const seedMeldOntoBase = async (
  script: Partial<Record<HookName, HookScript>>,
  config = '',
): Promise<MeldSeed> => {
  let ctx!: Context;
  const live: Partial<Record<HookName, HookScript>> = {};
  const { runner, log } = scriptedHookRunner(() => ctx, live);
  ctx = createMemoryContext({ hooks: runner });
  await init(ctx);
  await setUser(ctx);
  if (config !== '') await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode(config));
  const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
  const t1 = await writeAddCommit(ctx, 't1.txt', 't1\n', 't1\n');
  const t2 = await writeAddCommit(ctx, 't2.txt', 't2\n', 't2\n');
  const t3 = await writeAddCommit(ctx, 't3.txt', 't3\n', 't3\n');
  log.length = 0;
  Object.assign(live, script);
  return { ctx, log, base, t1, t2, t3 };
};

const meldTodo = (
  seed: MeldSeed,
  ...melds: ReadonlyArray<'fixup' | 'squash'>
): ReadonlyArray<{ action: 'pick' | 'fixup' | 'squash'; oid: ObjectId }> => [
  { action: 'pick', oid: seed.t1 },
  ...melds.map((action, i) => ({ action, oid: [seed.t2, seed.t3][i] as ObjectId })),
];

describe('rebaseRun (meld commit hooks)', () => {
  describe('Given a fixup meld and a hook that appends a comment', () => {
    describe('When the rebase runs', () => {
      it('Then the hook gets the base message and the group commit keeps the hook text verbatim', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': appendingHook });
        const { ctx, log, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup') });

        // Assert
        const fired = log.filter(
          (call) => call.name !== 'pre-rebase' && call.name !== 'post-checkout',
        );
        expect(fired.map(({ name, args, file }) => ({ name, args, file }))).toEqual([
          {
            name: 'prepare-commit-msg',
            args: [`${ctx.layout.gitDir}/COMMIT_EDITMSG`, 'message'],
            file: 't1\n',
          },
          { name: 'post-commit', args: [], file: undefined },
          { name: 'post-rewrite', args: ['amend'], file: undefined },
          { name: 'post-rewrite', args: ['rebase'], file: undefined },
        ]);
        expect(await headMessage(ctx)).toBe(`t1\n${HOOK_TEXT}`);
      });
    });
  });

  describe('Given a squash meld and a hook that appends a comment', () => {
    describe('When the rebase runs', () => {
      it('Then the group commit is the stripped combined message with the hook text', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': appendingHook });
        const { ctx, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'squash') });

        // Assert
        expect(await headMessage(ctx)).toBe('t1\n\nt2\n\nadded\n');
      });
    });
  });

  describe('Given a squash meld carrying its own message and a hook that appends a comment', () => {
    describe('When the rebase runs', () => {
      it('Then the hook sees the template and the commit is the stripped message, as an editor gives git', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': appendingHook });
        const { ctx, log, base, t1, t2 } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2, message: 'own\n# dropped\n' },
          ],
        });

        // Assert
        const hooked = log.find((call) => call.name === 'prepare-commit-msg');
        expect(hooked?.file).toBe(
          '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1\n\n# This is the commit message #2:\n\nt2\n',
        );
        expect(await headMessage(ctx)).toBe('own\n');
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(
          'own\n# dropped\n',
        );
      });
    });
  });

  describe('Given a squash meld and no prepare-commit-msg', () => {
    describe('When the rebase runs', () => {
      it('Then COMMIT_EDITMSG holds the combined message, as git writes it for its editor', async () => {
        // Arrange
        const ctx = createMemoryContext({ hooks: new MemoryHookRunner({}) });
        await init(ctx);
        await setUser(ctx);
        const base = await writeAddCommit(ctx, 'base.txt', 'base\n', 'base');
        const t1 = await writeAddCommit(ctx, 't1.txt', 't1\n', 't1\n');
        const t2 = await writeAddCommit(ctx, 't2.txt', 't2\n', 't2\n');
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: t1 },
            { action: 'squash', oid: t2 },
          ],
        });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/COMMIT_EDITMSG`)).toBe(
          '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1\n\n# This is the commit message #2:\n\nt2\n',
        );
      });
    });
  });

  describe('Given two fixups and a hook that appends a comment', () => {
    describe('When the rebase runs', () => {
      it('Then the first meld commits the template plus the hook text verbatim', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': appendingHook });
        const { ctx, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup', 'fixup') });

        // Assert
        const reflog = await reflogMessages(ctx, 'HEAD');
        expect(reflog[2]).toBe('rebase (fixup): # This is a combination of 2 commits.');
        expect(await headMessage(ctx)).toBe(`t1\n${HOOK_TEXT}`);
        const entries = await readReflog(ctx, 'HEAD' as RefName);
        const meldOne = await readCommit(ctx, entries[entries.length - 3]?.newId as ObjectId);
        expect(meldOne.message).toBe(
          `# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1\n\n# The commit message #2 will be skipped:\n\n# t2\n${HOOK_TEXT}`,
        );
      });
    });
  });

  describe('Given commit.cleanup strip and a hook that appends a comment', () => {
    describe('When a fixup then a squash meld', () => {
      it('Then every meld is cleaned', async () => {
        // Arrange
        const seed = await seedMeldOntoBase(
          { 'prepare-commit-msg': appendingHook },
          '\n[commit]\n\tcleanup = strip\n',
        );
        const { ctx, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup', 'squash') });

        // Assert
        expect(await headMessage(ctx)).toBe('t1\n\nt3\n\nadded\n');
        expect((await reflogMessages(ctx, 'HEAD'))[2]).toBe('rebase (fixup): t1');
      });
    });

    describe('When a longer group melds under core.commentChar `;`', () => {
      it.each([
        ['fixup', 't1\n', 't1\n'],
        ['squash', 't1\n\nt2\n', 't1\n\nt2\n\nt3\n'],
      ] as const)(
        'Then the first %s leaves no line of the template',
        async (action, intermediate, final) => {
          // Arrange
          const seed = await seedMeldOntoBase(
            {},
            '\n[core]\n\tcommentChar = ";"\n[commit]\n\tcleanup = strip\n',
          );
          const { ctx, base } = seed;
          const sut = rebaseRun;

          // Act
          await sut(ctx, { upstream: base, interactive: meldTodo(seed, action, action) });

          // Assert
          const entries = await readReflog(ctx, 'HEAD' as RefName);
          const meld = await readCommit(ctx, entries[entries.length - 3]?.newId as ObjectId);
          expect(meld.message).toBe(intermediate);
          expect((await reflogMessages(ctx, 'HEAD'))[2]).toBe(`rebase (${action}): t1`);
          expect(await headMessage(ctx)).toBe(final);
        },
      );
    });

    describe('When a fixup-only group melds', () => {
      it('Then the last meld is cleaned by commit.cleanup', async () => {
        // Arrange
        const seed = await seedMeldOntoBase(
          { 'prepare-commit-msg': appendingHook },
          '\n[commit]\n\tcleanup = strip\n',
        );
        const { ctx, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup') });

        // Assert
        expect(await headMessage(ctx)).toBe('t1\n\nadded\n');
      });
    });

    describe('When a fixup-only group melds under core.commentChar `;`', () => {
      it('Then the last meld drops the `;` lines of the hook and keeps its `#` lines', async () => {
        // Arrange
        const appending: HookScript = {
          effect: async (ctx) =>
            ctx.fs.append(`${ctx.layout.gitDir}/COMMIT_EDITMSG`, encode('\n# h\n; semi\n')),
        };
        const seed = await seedMeldOntoBase(
          { 'prepare-commit-msg': appending },
          '\n[core]\n\tcommentChar = ";"\n[commit]\n\tcleanup = strip\n',
        );
        const { ctx, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup') });

        // Assert
        expect(await headMessage(ctx)).toBe('t1\n\n# h\n');
      });
    });
  });

  describe('Given a hook that empties the message', () => {
    describe('When the last meld is a fixup', () => {
      it('Then the group commit has an empty message', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': { rewrite: '' } });
        const { ctx, base } = seed;
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup') });

        // Assert
        expect(await headMessage(ctx)).toBe('');
      });
    });

    describe('When the last meld is a squash', () => {
      it('Then it refuses with an empty message and leaves the meld stop', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': { rewrite: '' } });
        const { ctx, base, t2 } = seed;
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() =>
          sut(ctx, { upstream: base, interactive: meldTodo(seed, 'squash') }),
        );

        // Assert
        expect(error).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${t2}`);
      });
    });
  });

  describe('Given a prepare-commit-msg hook that refuses', () => {
    describe('When the last meld is a fixup', () => {
      it('Then it stops on the meld stop files without CHERRY_PICK_HEAD', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': { exitCode: 1 } });
        const { ctx, log, base, t1, t2 } = seed;
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() =>
          sut(ctx, { upstream: base, interactive: meldTodo(seed, 'fixup') }),
        );

        // Assert
        expect(error).toMatchObject({ code: 'HOOK_FAILED', hook: 'prepare-commit-msg' });
        expect(log.filter((call) => call.name === 'post-commit')).toEqual([]);
        expect(await readMerge(ctx, 'current-fixups')).toBe(`fixup ${t2}`);
        expect(await readMerge(ctx, 'rewritten-pending')).toBe(`${t1}\n`);
        expect(await readMerge(ctx, 'message-fixup')).toBe('t1\n');
        expect(await readMerge(ctx, 'message-squash')).toBe(
          '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1\n\n# The commit message #2 will be skipped:\n\n# t2\n',
        );
        expect(await readMerge(ctx, 'amend')).toBe(`${t1}\n`);
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      });
    });

    describe('When the last meld is a squash', () => {
      it('Then the stop carries no message-fixup', async () => {
        // Arrange
        const seed = await seedMeldOntoBase({ 'prepare-commit-msg': { exitCode: 1 } });
        const { ctx, base, t2 } = seed;
        const sut = rebaseRun;

        // Act
        const error = await dataOfError(() =>
          sut(ctx, { upstream: base, interactive: meldTodo(seed, 'squash') }),
        );

        // Assert
        expect(error).toMatchObject({ code: 'HOOK_FAILED', hook: 'prepare-commit-msg' });
        expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${t2}`);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/rebase-merge/message-fixup`)).toBe(false);
        expect(await gitFileExists(ctx, 'CHERRY_PICK_HEAD')).toBe(false);
      });
    });
  });
});

type NextPick = 'adds g' | 'edits f';

/** main: base with f, then m1; topic: t1, then a pick that adds `g` or edits `f`. HEAD on topic. */
const seedPickAfterHookStaging = async (
  nextPick: NextPick,
  stage: (ctx: Context) => Promise<void>,
): Promise<{ ctx: Context; mainTip: ObjectId; next: ObjectId }> => {
  let ctx!: Context;
  let armed = false;
  const { runner } = scriptedHookRunner(() => ctx, {
    'post-commit': {
      effect: async (live) => {
        if (!armed) return;
        armed = false;
        await stage(live);
      },
    },
  });
  ctx = createMemoryContext({ hooks: runner });
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'f', 'f\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await writeAddCommit(ctx, 't1', 't1\n', 't1');
  const next =
    nextPick === 'adds g'
      ? await writeAddCommit(ctx, 'g', 'g\n', 'next')
      : await writeAddCommit(ctx, 'f', 'f\nnext\n', 'next');
  await checkout(ctx, { rev: 'main' });
  const mainTip = await writeAddCommit(ctx, 'm1', 'm1\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  armed = true;
  return { ctx, mainTip, next };
};

const stageFile = async (ctx: Context, name: string, body: string): Promise<void> => {
  await ctx.fs.writeUtf8(work(ctx, name), body);
  await add(ctx, [name]);
};

const stagedPickRefusalCases: ReadonlyArray<{
  readonly title: string;
  readonly nextPick: NextPick;
  readonly path: string;
  readonly stage: (ctx: Context) => Promise<void>;
  readonly indexed: boolean;
}> = [
  {
    title: 'a staged addition of a path the next pick adds',
    nextPick: 'adds g',
    path: 'g',
    stage: (ctx) => stageFile(ctx, 'g', 'hook\n'),
    indexed: true,
  },
  {
    title: 'a staged edit of a path the next pick edits',
    nextPick: 'edits f',
    path: 'f',
    stage: (ctx) => stageFile(ctx, 'f', 'hook\n'),
    indexed: true,
  },
  {
    title: 'a staged deletion of a path the next pick edits',
    nextPick: 'edits f',
    path: 'f',
    stage: async (ctx) => {
      await rm(ctx, ['f']);
    },
    indexed: false,
  },
];

describe('rebaseRun when post-commit stages a change on a path the next pick writes', () => {
  describe.each(stagedPickRefusalCases)('Given $title', (scenario) => {
    describe('When rebased', () => {
      it('Then the pick is refused with the path and left rescheduled with its state kept', async () => {
        // Arrange
        const { ctx, mainTip } = await seedPickAfterHookStaging(scenario.nextPick, scenario.stage);
        const sut = rebaseRun;

        // Act
        const error = await refusalOf(() => sut(ctx, { upstream: mainTip }));

        // Assert
        expect(error).toMatchObject({
          code: 'WORKING_TREE_DIRTY',
          localChanges: [scenario.path],
          untracked: [],
        });
        const done = (await readMerge(ctx, 'done')).trimEnd().split('\n');
        const todo = (await readMerge(ctx, 'git-rebase-todo')).trimEnd().split('\n');
        expect(done).toHaveLength(2);
        expect(done.at(-1)).toMatch(/^pick [0-9a-f]{40} # next$/);
        expect(todo).toEqual([done.at(-1)]);
        expect(await gitFileExists(ctx, 'ORIG_HEAD')).toBe(true);
        expect(await gitFileExists(ctx, 'AUTO_MERGE')).toBe(false);
        const indexed = (await readIndex(ctx)).entries.some((e) => e.path === scenario.path);
        expect(indexed).toBe(scenario.indexed);
      });
    });
  });

  describe('Given a staged addition of a path the next pick adds', () => {
    describe('When the refused rebase is aborted', () => {
      it('Then the branch is back on its original tip', async () => {
        // Arrange
        const { ctx, mainTip, next } = await seedPickAfterHookStaging('adds g', (live) =>
          stageFile(live, 'g', 'hook\n'),
        );
        await refusalOf(() => rebaseRun(ctx, { upstream: mainTip }));
        const sut = rebaseAbort;

        // Act
        await sut(ctx);

        // Assert
        expect(await resolveRef(ctx, 'refs/heads/topic' as RefName)).toBe(next);
        expect(await gitFileExists(ctx, 'rebase-merge')).toBe(false);
      });
    });
  });
});

describe('rebaseRun when post-commit stages a change on a path the next pick leaves alone', () => {
  describe('Given a pick whose hook staged an unrelated path before the next pick', () => {
    describe('When rebased', () => {
      it('Then the rebase completes and the next commit absorbs the staged path', async () => {
        // Arrange
        const { ctx, mainTip } = await seedPickAfterHookStaging('adds g', (live) =>
          stageFile(live, 'w', 'hook\n'),
        );
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, { upstream: mainTip });

        // Assert
        expect(result.kind).toBe('rebased');
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        const tree = await readObject(ctx, tip.tree);
        if (tree.type !== 'tree') throw new Error('not a tree');
        expect(tree.entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(['g', 'w']));
      });
    });
  });
});

const LEFTOVER_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'MERGE_MSG', 'MERGE_MODE'] as const;

const plantLeftovers = async (ctx: Context, oid: ObjectId): Promise<void> => {
  const content = {
    MERGE_HEAD: `${oid}\n`,
    CHERRY_PICK_HEAD: `${oid}\n`,
    MERGE_MSG: 'leftover\n',
    MERGE_MODE: '',
  };
  for (const name of LEFTOVER_MARKERS)
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${name}`, content[name]);
};

const leftoversPresent = async (ctx: Context): Promise<Record<string, boolean>> =>
  Object.fromEntries(
    await Promise.all(
      LEFTOVER_MARKERS.map(async (name) => [name, await gitFileExists(ctx, name)] as const),
    ),
  );

const seedConflictUnder = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'f.txt', 'l1\nl2\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
  await writeAddCommit(ctx, 'f.txt', 'l1\nTOPIC\n', 't2');
  await checkout(ctx, { rev: 'main' });
  const mainTip = await writeAddCommit(ctx, 'f.txt', 'l1\nMAIN\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  await plantLeftovers(ctx, mainTip);
  await rebaseRun(ctx, { upstream: 'main' });
  return ctx;
};

const ALL_STAY = { MERGE_HEAD: true, CHERRY_PICK_HEAD: true, MERGE_MSG: true, MERGE_MODE: true };

describe('rebase — leftover merge and cherry-pick markers', () => {
  describe('Given a leftover MERGE_HEAD, CHERRY_PICK_HEAD, MERGE_MSG and MERGE_MODE', () => {
    describe('When a flat rebase picks cleanly', () => {
      it('Then the merge and cherry-pick markers and the message are gone and MERGE_MODE stays', async () => {
        // Arrange
        const { ctx, mainTip } = await seedDivergent();
        await plantLeftovers(ctx, mainTip);
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        expect(await leftoversPresent(ctx)).toEqual({
          MERGE_HEAD: false,
          CHERRY_PICK_HEAD: false,
          MERGE_MSG: false,
          MERGE_MODE: true,
        });
      });
    });

    describe('When the rebase stops on its first conflicting pick', () => {
      it('Then the markers are gone, MERGE_MSG holds the stop draft and MERGE_MODE stays', async () => {
        // Arrange
        const ctx = await seedConflictUnder();
        const sut = leftoversPresent;

        // Act
        const present = await sut(ctx);

        // Assert
        expect(present).toEqual({
          MERGE_HEAD: false,
          CHERRY_PICK_HEAD: false,
          MERGE_MSG: true,
          MERGE_MODE: true,
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`)).toBe(
          conflictMergeMsg('t2\n', [FilePathFactory.from('f.txt')]),
        );
      });
    });

    describe('When the stop is resolved with add and continued', () => {
      it('Then the resolution commit has one parent and MERGE_MODE is gone', async () => {
        // Arrange
        const ctx = await seedConflictUnder();
        const stoppedAt = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await readCommit(ctx, await resolveRef(ctx, 'refs/heads/topic' as RefName));
        expect(tip.parents).toEqual([stoppedAt]);
        expect(await gitFileExists(ctx, 'MERGE_MODE')).toBe(false);
      });
    });

    describe('When an interactive rebase reorders two picks', () => {
      it('Then the markers and the message are gone and MERGE_MODE stays', async () => {
        // Arrange
        const { ctx, base, c1, c2 } = await seedLinear();
        await plantLeftovers(ctx, c1);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c1 },
          ],
        });

        // Assert
        expect(await leftoversPresent(ctx)).toEqual({
          MERGE_HEAD: false,
          CHERRY_PICK_HEAD: false,
          MERGE_MSG: false,
          MERGE_MODE: true,
        });
      });
    });

    describe('When an interactive rebase picks commits that all fast-forward', () => {
      it('Then every marker stays, as in git, which never runs a merge for them', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        await plantLeftovers(ctx, c1);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 },
            { action: 'pick', oid: c2 },
            { action: 'pick', oid: c3 },
          ],
        });

        // Assert
        expect(await leftoversPresent(ctx)).toEqual(ALL_STAY);
      });
    });

    describe('When every instruction is a drop', () => {
      it('Then every marker stays', async () => {
        // Arrange
        const { ctx, base, c1, c2, c3 } = await seedLinear();
        await plantLeftovers(ctx, c1);
        const sut = rebaseRun;

        // Act
        await sut(ctx, {
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 },
            { action: 'drop', oid: c2 },
            { action: 'drop', oid: c3 },
          ],
        });

        // Assert
        expect(await leftoversPresent(ctx)).toEqual(ALL_STAY);
      });
    });

    describe('When the branch is already on its upstream', () => {
      it('Then every marker stays', async () => {
        // Arrange
        const { ctx, mainTip } = await seedDivergent();
        const base = (await readCommit(ctx, mainTip)).parents[0] ?? mainTip;
        await plantLeftovers(ctx, mainTip);
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: base });

        // Assert
        expect(await leftoversPresent(ctx)).toEqual(ALL_STAY);
      });
    });

    describe('When the todo is empty', () => {
      it('Then it refuses with INVALID_OPTION and every marker stays', async () => {
        // Arrange
        const { ctx, base, c1 } = await seedLinear();
        await plantLeftovers(ctx, c1);
        const sut = rebaseRun;

        // Act
        const code = await codeOf(() => sut(ctx, { upstream: base, interactive: [] }));

        // Assert
        expect(code).toBe('INVALID_OPTION');
        expect(await leftoversPresent(ctx)).toEqual(ALL_STAY);
      });
    });
  });
});

/** topic adds t1, sets f (conflicting with main) and adds t3; HEAD on topic. */
const seedHeaderTopic = async (): Promise<{ ctx: Context; mainTip: ObjectId; todo: TodoIds }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await writeAddCommit(ctx, 'f.txt', 'base\n', 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const t1 = await writeAddCommit(ctx, 'a.txt', 'a\n', 't1');
  const t2 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 't2');
  const t3 = await writeAddCommit(ctx, 'c.txt', 'c\n', 't3');
  await checkout(ctx, { rev: 'main' });
  const mainTip = await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm1');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, mainTip, todo: [t1, t2, t3] };
};

type TodoIds = readonly [ObjectId, ObjectId, ObjectId];

const allPick = (ids: ReadonlyArray<ObjectId>) =>
  ids.map((oid) => ({ action: 'pick' as const, oid }));

/** A loose object name sharing `shared` hex digits with `id`: the abbreviation reads names only. */
const addLooseRival = async (ctx: Context, id: ObjectId, shared: number): Promise<void> => {
  const next = id[shared] === '0' ? '1' : '0';
  const rival = `${id.slice(0, shared)}${next}`.padEnd(id.length, '0');
  await ctx.fs.write(
    `${ctx.layout.gitDir}/objects/${rival.slice(0, 2)}/${rival.slice(2)}`,
    new Uint8Array([1]),
  );
};

const configureAbbrev = async (ctx: Context, value: string): Promise<void> => {
  await appendConfig(ctx, `[core]\n\tabbrev = ${value}\n`);
  invalidateConfigCache(ctx);
};

const HEADER_FORMS = [
  { form: 'plain', interactive: false },
  { form: 'interactive', interactive: true },
];

describe('rebaseRun — abbreviated backup header', () => {
  describe.each([
    { state: 'core.abbrev=12', abbrev: '12', rival: false, lengths: [12, 12, 12] },
    { state: 'core.abbrev=no', abbrev: 'no', rival: false, lengths: [40, 40, 40] },
    {
      state: 'core.abbrev=4 and a rival sharing 4 digits with the upstream',
      abbrev: '4',
      rival: true,
      lengths: [5, 4, 5],
    },
  ])('Given $state', ({ abbrev, rival, lengths }) => {
    describe.each(HEADER_FORMS)('When a $form rebase stops', ({ interactive }) => {
      it(`Then the header ids are ${lengths.join(', ')} characters long`, async () => {
        // Arrange
        const { ctx, mainTip, todo } = await seedHeaderTopic();
        await configureAbbrev(ctx, abbrev);
        if (rival) await addLooseRival(ctx, mainTip, 4);
        const sut = rebaseRun;

        // Act
        const result = await sut(ctx, {
          upstream: 'main',
          ...(interactive ? { interactive: allPick(todo) } : {}),
        });

        // Assert
        expect(result.kind).toBe('conflict');
        const [upstream, origHead, onto] = [mainTip, todo[2], mainTip].map((id, i) =>
          id.slice(0, lengths[i]),
        );
        expect(await readMerge(ctx, 'git-rebase-todo.backup')).toContain(
          `# Rebase ${upstream}..${origHead} onto ${onto} (3 commands)\n`,
        );
      });
    });
  });
});

const NINE_LINES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const textOf = (lines: ReadonlyArray<string>): string => `${lines.join('\n')}\n`;

/** The first `k` main can hold so that the blob replaying y1 writes starts with `prefix`. */
const collidingLastLine = (prefix: string): string => {
  for (let counter = 0; ; counter++) {
    const last = `v${counter}`;
    const merged = textOf(['one', ...NINE_LINES.slice(1, 8), last]);
    const id = createHash('sha1').update(`blob ${merged.length}\0${merged}`).digest('hex');
    if (id.startsWith(prefix)) return last;
  }
};

/** topic: y1 changes line 1 of `k`, y2 sets `f`; main changes line 9 of `k` and sets `f`. */
const seedCollidingTopic = async (): Promise<{ ctx: Context; y1: ObjectId; y2: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await setUser(ctx);
  await configureAbbrev(ctx, '4');
  await writeAddCommit(ctx, 'f.txt', 'base\n', 'base-f');
  await writeAddCommit(ctx, 'k.txt', textOf(NINE_LINES), 'base');
  await branchCreate(ctx, { name: 'topic' });
  await checkout(ctx, { rev: 'topic' });
  const y1 = await writeAddCommit(ctx, 'k.txt', textOf(['one', ...NINE_LINES.slice(1)]), 'y1');
  const y2 = await writeAddCommit(ctx, 'f.txt', 'TOPIC\n', 'y2');
  await checkout(ctx, { rev: 'main' });
  const last = collidingLastLine(y2.slice(0, 4));
  await writeAddCommit(ctx, 'k.txt', textOf([...NINE_LINES.slice(0, 8), last]), 'm1');
  await writeAddCommit(ctx, 'f.txt', 'MAIN\n', 'm2');
  await checkout(ctx, { rev: 'topic' });
  return { ctx, y1, y2 };
};

describe('rebaseRun — a pick abbreviated before an earlier pick wrote its rival', () => {
  describe.each(HEADER_FORMS)(
    "Given y1's merged blob sharing 4 digits with y2 and a $form rebase",
    ({ interactive }) => {
      describe('When y2 stops on a conflict', () => {
        it('Then its label holds the 4 characters read before y1', async () => {
          // Arrange
          const { ctx, y1, y2 } = await seedCollidingTopic();
          const sut = rebaseRun;

          // Act
          const result = await sut(ctx, {
            upstream: 'main',
            ...(interactive ? { interactive: allPick([y1, y2]) } : {}),
          });

          // Assert
          expect(result.kind).toBe('conflict');
          const stopped = await ctx.fs.readUtf8(work(ctx, 'f.txt'));
          expect(stopped).toContain(`>>>>>>> ${y2.slice(0, 4)} (y2)\n`);
          await expect(abbreviateObjectId(ctx, y2)).resolves.toBe(y2.slice(0, 5));
        });
      });
    },
  );
});

describe('rebase conflict stop under commit.cleanup scissors', () => {
  const BLOCK = [
    't2',
    '',
    '# ------------------------ >8 ------------------------',
    '# Do not modify or remove the line above.',
    '# Everything below it will be ignored.',
    '#',
    '# Conflicts:',
    '#\tf.txt',
    '',
  ].join('\n');

  /** The history of `seedConflict`, back on `topic`, with `scissors` configured. */
  const seedScissors = async (): Promise<{ ctx: Context; t2: ObjectId }> => {
    const ctx = await seedConflict();
    await rebaseAbort(ctx);
    await appendConfig(ctx, '\n[commit]\n\tcleanup = scissors\n');
    invalidateConfigCache(ctx);
    return { ctx, t2: await resolveRef(ctx, 'refs/heads/topic' as RefName) };
  };

  const stopTexts = async (ctx: Context) => ({
    mergeMsg: await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`),
    message: await readMerge(ctx, 'message'),
  });

  describe('Given a rebase that conflicts', () => {
    describe('When run', () => {
      it('Then both messages open the conflict block with the cut line', async () => {
        // Arrange
        const { ctx } = await seedScissors();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main' });

        // Assert
        const result = await stopTexts(ctx);
        expect(result).toEqual({ mergeMsg: BLOCK, message: BLOCK });
      });
    });

    describe('When run interactively', () => {
      it('Then both messages open the conflict block with the cut line', async () => {
        // Arrange
        const { ctx, t2 } = await seedScissors();
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', interactive: [{ action: 'pick', oid: t2 }] });

        // Assert
        const result = await stopTexts(ctx);
        expect(result).toEqual({ mergeMsg: BLOCK, message: BLOCK });
      });
    });

    describe('When the stop is resolved and continued', () => {
      it('Then the commit holds the message alone', async () => {
        // Arrange
        const { ctx } = await seedScissors();
        await rebaseRun(ctx, { upstream: 'main' });
        await ctx.fs.writeUtf8(work(ctx, 'f.txt'), 'l1\nRESOLVED\n');
        await add(ctx, ['f.txt']);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        const tip = await resolveRef(ctx, 'refs/heads/topic' as RefName);
        const result = await readCommit(ctx, tip);
        expect(result.message).toBe('t2\n');
      });
    });
  });
});

describe('rebase (the message of a squash group under commit.cleanup)', () => {
  type GroupLine = readonly [action: 'pick' | 'squash' | 'fixup', message: string, file: string];

  const CUT = '# ------------------------ >8 ------------------------\n';
  const CLASH = 'f.txt';
  const ISSUE: ReadonlyArray<GroupLine> = [
    ['pick', '#12 fix', 'a.txt'],
    ['squash', 'squash! #12 fix', 'b.txt'],
  ];
  const HEADING = '# This is a combination of 2 commits.\n# This is the 1st commit message:\n\n';
  const ISSUE_TEMPLATE = `${HEADING}#12 fix\n\n# This is the commit message #2:\n\n# squash! #12 fix\n`;
  const TITLE = '# This is a combination of 2 commits.';

  /** One commit per line on `topic`, `main` one commit ahead; `f.txt` is what both sides change. */
  const seedGroup = async (cleanup: string | undefined, lines: ReadonlyArray<GroupLine>) => {
    const ctx = createMemoryContext();
    await init(ctx);
    await setUser(ctx);
    await writeAddCommit(ctx, CLASH, 'L\n', 'base');
    await branchCreate(ctx, { name: 'topic' });
    await checkout(ctx, { rev: 'topic' });
    const interactive: Array<{ action: GroupLine[0]; oid: ObjectId }> = [];
    for (const [action, message, file] of lines) {
      interactive.push({ action, oid: await writeAddCommit(ctx, file, `${message}\n`, message) });
    }
    await checkout(ctx, { rev: 'main' });
    await writeAddCommit(ctx, CLASH, 'MAIN\n', 'm1');
    await checkout(ctx, { rev: 'topic' });
    if (cleanup !== undefined) await appendConfig(ctx, `\n[commit]\n\tcleanup = ${cleanup}\n`);
    invalidateConfigCache(ctx);
    return { ctx, interactive };
  };

  const resolveClash = async (ctx: Context): Promise<void> => {
    await ctx.fs.writeUtf8(work(ctx, CLASH), 'RESOLVED\n');
    await add(ctx, [CLASH]);
  };

  /** Start the group, resolving nothing: a clash stops it. */
  const startGroup = async (cleanup: string | undefined, lines: ReadonlyArray<GroupLine>) => {
    const { ctx, interactive } = await seedGroup(cleanup, lines);
    await rebaseRun(ctx, { upstream: 'main', interactive });
    return ctx;
  };

  describe('Given a base and a `squash!` that both read as comments', () => {
    describe('When the group runs under a mode that keeps comment lines', () => {
      it.each(['whitespace', 'verbatim', 'scissors'])(
        'Then %s commits the template and logs its first line',
        async (cleanup) => {
          // Arrange
          const { ctx, interactive } = await seedGroup(cleanup, ISSUE);
          const sut = rebaseRun;

          // Act
          const result = await sut(ctx, { upstream: 'main', interactive });

          // Assert
          expect(result.kind).toBe('rebased');
          expect(await headMessage(ctx)).toBe(ISSUE_TEMPLATE);
          expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe(`rebase (squash): ${TITLE}`);
        },
      );
    });

    describe('When the group runs under a mode that drops them', () => {
      it.each([
        [undefined, ISSUE_TEMPLATE],
        ['strip', ISSUE_TEMPLATE.replace('#12 fix', '')],
      ])(
        'Then %s refuses the empty message and keeps the group open',
        async (cleanup, template) => {
          // Arrange
          const { ctx, interactive } = await seedGroup(cleanup, ISSUE);
          const sut = rebaseRun;

          // Act
          const error = await dataOfError(() => sut(ctx, { upstream: 'main', interactive }));

          // Assert
          expect(error).toEqual({ code: 'EMPTY_COMMIT_MESSAGE' });
          expect(await readMerge(ctx, 'current-fixups')).toBe(`squash ${interactive[1]?.oid}`);
          expect(await readMerge(ctx, 'message-squash')).toBe(template);
        },
      );
    });
  });

  describe('Given a last squash with its own message', () => {
    const OWN = `\nmine  \n# c\n\n\nend\n${CUT}below\n`;

    describe('When the group runs', () => {
      it.each([
        [undefined, 'mine\n\nend\nbelow\n'],
        ['strip', 'mine\n\nend\nbelow\n'],
        ['whitespace', `mine\n# c\n\nend\n${CUT}below\n`],
        ['verbatim', OWN],
        ['scissors', 'mine\n# c\n\nend\n'],
      ])('Then %s cleans that message', async (cleanup, expected) => {
        // Arrange
        const { ctx, interactive } = await seedGroup(cleanup, [
          ['pick', 'one', 'a.txt'],
          ['squash', 'two', 'b.txt'],
        ]);
        const own = interactive.map((line) =>
          line.action === 'squash' ? { ...line, message: OWN } : line,
        );
        const sut = rebaseRun;

        // Act
        await sut(ctx, { upstream: 'main', interactive: own });

        // Assert
        expect(await headMessage(ctx)).toBe(expected);
      });
    });
  });

  describe('Given a last squash whose clash is resolved', () => {
    const CLASHING: ReadonlyArray<GroupLine> = [
      ['pick', '#12 fix', 'a.txt'],
      ['squash', 'squash! #12 fix', CLASH],
    ];

    describe('When continued under a mode that keeps comment lines', () => {
      it.each(['whitespace', 'verbatim', 'scissors'])(
        'Then %s commits the template and logs its first line',
        async (cleanup) => {
          // Arrange
          const ctx = await startGroup(cleanup, CLASHING);
          await resolveClash(ctx);
          const sut = rebaseContinue;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.kind).toBe('rebased');
          expect(await headMessage(ctx)).toBe(ISSUE_TEMPLATE);
          expect((await reflogMessages(ctx, 'HEAD'))[1]).toBe(`rebase (continue): ${TITLE}`);
        },
      );
    });

    describe('When continued under a mode that drops them', () => {
      it.each([
        [undefined, ISSUE_TEMPLATE],
        ['strip', ISSUE_TEMPLATE.replace('#12 fix', '')],
      ])(
        'Then %s refuses the empty message and keeps the group open',
        async (cleanup, template) => {
          // Arrange
          const ctx = await startGroup(cleanup, CLASHING);
          await resolveClash(ctx);
          const sut = rebaseContinue;

          // Act
          const error = await dataOfError(() => sut(ctx));

          // Assert
          expect(error).toEqual({ code: 'EMPTY_COMMIT_MESSAGE' });
          expect(await readMerge(ctx, 'message-squash')).toBe(template);
        },
      );
    });
  });

  describe('Given a squash whose clash is resolved before another squash', () => {
    describe('When continued under whitespace', () => {
      it('Then the last squash keeps the template of the first', async () => {
        // Arrange
        const ctx = await startGroup('whitespace', [
          ['pick', '#12 fix', 'a.txt'],
          ['squash', 'squash! #12 fix', CLASH],
          ['squash', 'three', 'c.txt'],
        ]);
        await resolveClash(ctx);
        const sut = rebaseContinue;

        // Act
        await sut(ctx);

        // Assert
        expect(await headMessage(ctx)).toBe(
          `${HEADING}${ISSUE_TEMPLATE}\n# This is the commit message #2:\n\nthree\n`,
        );
      });
    });
  });

  describe('Given a last member that is skipped', () => {
    describe('When a squash stays in the group', () => {
      it.each([
        [undefined, 'one\n\ntwo\nbelow\n'],
        ['strip', 'one\n\ntwo\nbelow\n'],
        ['whitespace', `${HEADING}one\n\n# This is the commit message #2:\n\ntwo\n${CUT}below\n`],
        ['verbatim', `${HEADING}one\n\n# This is the commit message #2:\n\ntwo\n${CUT}below\n`],
        ['scissors', `${HEADING}one\n\n# This is the commit message #2:\n\ntwo\n`],
      ])(
        'Then %s cleans the message the group is committed with again',
        async (cleanup, expected) => {
          // Arrange
          const ctx = await startGroup(cleanup, [
            ['pick', 'one', 'a.txt'],
            ['squash', `two\n${CUT}below`, 'b.txt'],
            ['fixup', 'three', CLASH],
          ]);
          const sut = rebaseSkip;

          // Act
          await sut(ctx);

          // Assert
          expect(await headMessage(ctx)).toBe(expected);
        },
      );
    });

    describe('When a squash and a fixup stay in the group', () => {
      it('Then whitespace keeps the comment lines of the template', async () => {
        // Arrange
        const ctx = await startGroup('whitespace', [
          ['pick', 'one', 'a.txt'],
          ['squash', 'two', 'b.txt'],
          ['fixup', 'three', 'c.txt'],
          ['squash', 'four', CLASH],
        ]);
        const sut = rebaseSkip;

        // Act
        await sut(ctx);

        // Assert
        expect(await headMessage(ctx)).toBe(
          `${HEADING.replace('2 commits', '3 commits')}one\n\n# This is the commit message #2:\n\ntwo\n\n# The commit message #3 will be skipped:\n\n# three\n`,
        );
      });
    });

    describe('When only fixups stay in the group', () => {
      it.each(['whitespace', 'verbatim', 'scissors'])(
        'Then the comment lines go under %s too',
        async (cleanup) => {
          // Arrange
          const ctx = await startGroup(cleanup, [
            ['pick', 'one', 'a.txt'],
            ['fixup', 'two', 'b.txt'],
            ['squash', 'three', CLASH],
          ]);
          const sut = rebaseSkip;

          // Act
          await sut(ctx);

          // Assert
          expect(await headMessage(ctx)).toBe('one\n');
        },
      );
    });
  });
});
