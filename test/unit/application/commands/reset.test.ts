import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { reset } from '../../../../src/application/commands/reset.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { readIndex, readRawIndex } from '../../../../src/application/primitives/read-index.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { writeSymbolicRef } from '../../../../src/application/primitives/write-symbolic-ref.js';
import type { IndexEntry, IndexEntryFlags } from '../../../../src/domain/git-index/index.js';
import type {
  AuthorIdentity,
  FilePath,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { asBareContext } from './fixtures.js';

const HEAD = 'HEAD' as RefName;

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const seedTwoCommits = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const c1 = await commit(ctx, { message: 'first', author });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
  await add(ctx, ['b.txt']);
  const c2 = await commit(ctx, { message: 'second', author });
  return { ctx, c1: c1.id, c2: c2.id };
};

describe('reset', () => {
  describe('Given a soft reset to HEAD~1 (parent)', () => {
    describe('When reset', () => {
      it('Then current branch points at parent', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'soft', rev: c1 });

        // Assert
        expect(result.id).toBe(c1);
        expect(result.branch).toBe('refs/heads/main');
        const ref = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/refs/heads/main`);
        expect(ref.trim()).toBe(c1);
        expect(c2).not.toBe(c1);
      });
    });
  });

  describe('Given HEAD -> refs/heads/s -> refs/heads/x', () => {
    describe('When reset moves x forward', () => {
      it('Then x advances, s stays symbolic, and both x and HEAD log the move', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedTwoCommits();
        const store = getRefStore(ctx);
        await store.applyRefUpdates([{ kind: 'set', name: 'refs/heads/x' as RefName, id: c1 }]);
        await writeSymbolicRef(ctx, 'refs/heads/s' as RefName, 'refs/heads/x' as RefName);
        await writeSymbolicRef(ctx, HEAD, 'refs/heads/s' as RefName);

        // Act
        const result = await reset(ctx, { mode: 'soft', rev: c2 });

        // Assert
        expect(result.id).toBe(c2);
        const xValue = await store.resolveDirect('refs/heads/x' as RefName);
        expect(xValue).toEqual({ kind: 'direct', id: c2 });
        const sValue = await store.resolveDirect('refs/heads/s' as RefName);
        expect(sValue).toEqual({ kind: 'symbolic', target: 'refs/heads/x' });
        const xLog = await readReflog(ctx, 'refs/heads/x' as RefName);
        expect(xLog[xLog.length - 1]?.oldId).toBe(c1);
        expect(xLog[xLog.length - 1]?.newId).toBe(c2);
        const headLog = await readReflog(ctx, HEAD);
        expect(headLog[headLog.length - 1]?.oldId).toBe(c1);
        expect(headLog[headLog.length - 1]?.newId).toBe(c2);
      });
    });
  });

  describe('Given a SHA-256 repository and a soft reset to a raw 64-hex oid', () => {
    describe('When reset', () => {
      it('Then current branch points at that oid, taken verbatim', async () => {
        // Arrange
        const ctx = createMemoryContext({ algorithm: 'sha256' });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const { id: c1 } = await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'second', author });
        expect(c1).toHaveLength(64);

        // Act
        const result = await reset(ctx, { mode: 'soft', rev: c1 });

        // Assert
        expect(result.id).toBe(c1);
        const ref = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/refs/heads/main`);
        expect(ref.trim()).toBe(c1);
      });
    });
  });

  describe('Given mixed mode and target oid', () => {
    describe('When reset', () => {
      it('Then HEAD branch updated', async () => {
        // Arrange
        const { ctx, c1 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert
        expect(result.mode).toBe('mixed');
        expect(result.id).toBe(c1);
      });
    });
  });

  describe('Given hard mode and target oid', () => {
    describe('When reset', () => {
      it('Then result.mode=hard and HEAD branch updated', async () => {
        // Arrange
        const { ctx, c1 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'hard', rev: c1 });

        // Assert
        expect(result.mode).toBe('hard');
        expect(result.id).toBe(c1);
      });
    });
  });

  describe('Given a hard reset to parent', () => {
    describe('When reset', () => {
      it('Then both index and working tree match parent tree', async () => {
        // Arrange — commit-2 adds b.txt. Hard-resetting to c1 must drop b.txt from
        // BOTH the working tree AND the index, while leaving a.txt at c1's content.
        const { ctx, c1 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'hard', rev: c1 });

        // Assert — index
        expect(result.mode).toBe('hard');
        expect(result.id).toBe(c1);
        const index = await readIndex(ctx);
        const paths = index.entries.filter((e) => e.flags.stage === 0).map((e) => e.path);
        expect(paths).toEqual(['a.txt']);

        // Assert — working tree
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b.txt`)).toBe(false);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('a');
      });
    });
  });

  describe('Given a hard reset over a locally-modified file', () => {
    describe('When reset', () => {
      it('Then the file is overwritten (force: true wired)', async () => {
        // Arrange — modify a.txt without staging, then hard-reset to current HEAD.
        // Without force=true, the dirty-tree guard would throw
        // CHECKOUT_OVERWRITE_DIRTY. Hard reset must always overwrite.
        const { ctx, c2 } = await seedTwoCommits();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'LOCALLY MODIFIED');

        // Act
        await reset(ctx, { mode: 'hard', rev: c2 });

        // Assert — the file content reverts to the committed version.
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('a');
      });
    });
  });

  describe('Given a hard reset to current HEAD', () => {
    describe('When reset', () => {
      it('Then a clean tree is preserved (no spurious rewrites)', async () => {
        // Arrange
        const { ctx, c2 } = await seedTwoCommits();

        // Act
        await reset(ctx, { mode: 'hard', rev: c2 });

        // Assert — both files still on disk with their committed content; index
        // still has both entries.
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('a');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/b.txt`)).toBe('b');
        const index = await readIndex(ctx);
        const paths = index.entries.filter((e) => e.flags.stage === 0).map((e) => e.path);
        expect(paths).toEqual(['a.txt', 'b.txt']);
      });
    });
  });

  describe('Given a corrupted index that makes readIndex throw mid-hard-reset', () => {
    describe('When reset', () => {
      it('Then the lock is released so a follow-up reset can succeed', async () => {
        // Arrange — seed two commits, then truncate `.git/index` so the next
        // readIndex throws. After the failing reset, the lock must be released.
        const { ctx, c1 } = await seedTwoCommits();
        const indexPath = `${ctx.layout.gitDir}/index`;
        await ctx.fs.write(indexPath, new Uint8Array([0x00, 0x00, 0x00, 0x00]));

        // Act — first reset must fail.
        let firstError: unknown;
        try {
          await reset(ctx, { mode: 'hard', rev: c1 });
        } catch (err) {
          firstError = err;
        }
        expect(firstError).toBeDefined();

        // Repair the index so the follow-up read succeeds; the second reset must
        // NOT throw RESOURCE_LOCKED, proving the first attempt's lock was released.
        await ctx.fs.rm(indexPath);
        await reset(ctx, { mode: 'hard', rev: c1 });

        // Assert
        const stillLocked = await ctx.fs.exists(`${indexPath}.lock`);
        expect(stillLocked).toBe(false);
      });
    });
  });

  describe('Given an index.lock already on disk', () => {
    describe('When hard reset', () => {
      it('Then throws RESOURCE_LOCKED before reading the index (lock-first ordering)', async () => {
        // Arrange — pre-acquire the index lock manually, simulating a concurrent
        // writer. If the lock acquire ever moves AFTER readIndex (regression
        // toward the pre-Phase-13.2 TOCTOU), this test would not see
        // RESOURCE_LOCKED — instead the corrupted-readIndex code path would surface.
        const { ctx, c1 } = await seedTwoCommits();
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeExclusive(lockPath, new Uint8Array());

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'hard', rev: c1 });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; resource?: string } })?.data;
        expect(data?.code).toBe('RESOURCE_LOCKED');
        expect(data?.resource).toBe('index');
      });
    });
  });

  describe('Given a hard reset target that resolves to a non-commit object', () => {
    describe('When reset', () => {
      it('Then throws UNEXPECTED_OBJECT_TYPE expected=commit', async () => {
        // Arrange — pass a blob oid as target.
        const { ctx } = await seedTwoCommits();
        const { writeObject } = await import(
          '../../../../src/application/primitives/write-object.js'
        );
        const blobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('not-a-commit'),
          id: '' as ObjectId,
        });

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'hard', rev: blobId });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; expected?: string } })?.data;
        expect(data?.code).toBe('UNEXPECTED_OBJECT_TYPE');
        expect(data?.expected).toBe('commit');
      });
    });
  });

  describe('Given an unresolvable target', () => {
    describe('When reset', () => {
      it('Then throws REVPARSE_UNRESOLVED', async () => {
        // Arrange
        const { ctx } = await seedTwoCommits();

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'soft', rev: 'no-such-ref' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { code?: string } })?.data?.code).toBe('REVPARSE_UNRESOLVED');
      });
    });
  });

  describe('Given target as a branch name', () => {
    describe('When reset', () => {
      it('Then resolves via refs/heads/<name>', async () => {
        // Arrange
        const { ctx, c2 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'soft', rev: 'main' });

        // Assert — pin to the exact resolved oid so a mutation to the candidate
        // list (e.g. dropping the `refs/heads/${target}` prefix) is caught.
        expect(result.id).toBe(c2);
      });
    });
  });

  describe('Given target as HEAD', () => {
    describe('When reset', () => {
      it('Then no-op (HEAD already points there)', async () => {
        // Arrange
        const { ctx, c2 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'soft', rev: 'HEAD' });

        // Assert
        expect(result.id).toBe(c2);
      });
    });
  });

  describe('Given a soft reset to parent', () => {
    describe('When reset', () => {
      it('Then index is NOT rebuilt (b.txt still staged)', async () => {
        // Arrange — soft mode must not call rebuildIndexFromCommit. After resetting
        // soft to c1, the index must still reflect the c2 state (a.txt + b.txt).
        const { ctx, c1 } = await seedTwoCommits();

        // Act
        await reset(ctx, { mode: 'soft', rev: c1 });

        // Assert
        const index = await readIndex(ctx);
        const paths = index.entries.filter((e) => e.flags.stage === 0).map((e) => e.path);
        expect(paths).toEqual(['a.txt', 'b.txt']);
      });
    });
  });

  describe('Given a 41-hex target (boundary check on the oid regex)', () => {
    describe('When reset', () => {
      it('Then treated as a ref (REVPARSE_UNRESOLVED), not as an oid', async () => {
        // Arrange — 41 chars of `a` is hex but the wrong length. The /^[0-9a-f]{40}$/
        // anchors must reject it; a mutation that drops `^` or `$` would let a
        // 40-char substring match and route the string into the readObject path.
        const { ctx } = await seedTwoCommits();

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'soft', rev: 'a'.repeat(41) });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { code?: string } })?.data?.code).toBe('REVPARSE_UNRESOLVED');
      });
    });
  });

  describe('Given a corrupted index that makes readIndex throw mid-reset', () => {
    describe('When reset', () => {
      it('Then the lock is released so a follow-up reset can succeed', async () => {
        // Arrange — seed two commits, then truncate `.git/index` to a header-only
        // stub so the NEXT readIndex throws. After the failing reset, the lock
        // file must be cleaned up by the `finally` block; otherwise the follow-up
        // acquire would surface as RESOURCE_LOCKED instead of recovering.
        const { ctx, c1 } = await seedTwoCommits();
        const indexPath = `${ctx.layout.gitDir}/index`;
        await ctx.fs.write(indexPath, new Uint8Array([0x00, 0x00, 0x00, 0x00])); // invalid header

        // Act — first reset must fail.
        let firstError: unknown;
        try {
          await reset(ctx, { mode: 'mixed', rev: c1 });
        } catch (err) {
          firstError = err;
        }
        expect(firstError).toBeDefined();

        // Repair the index so the follow-up read succeeds, then re-attempt: the
        // follow-up reset must NOT throw RESOURCE_LOCKED — meaning the lock from
        // the first attempt was correctly released in the `finally`.
        await ctx.fs.rm(indexPath);
        await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert — if we got here, the second reset succeeded; no stale lock.
        const stillLocked = await ctx.fs.exists(`${indexPath}.lock`);
        expect(stillLocked).toBe(false);
      });
    });
  });

  describe('Given a mixed reset target that resolves to a non-commit object', () => {
    describe('When reset', () => {
      it('Then throws UNEXPECTED_OBJECT_TYPE expected=commit', async () => {
        // Arrange — write a standalone blob and pass its oid as `rev`. The mixed
        // path will resolve it to a non-commit object and must reject.
        const { ctx } = await seedTwoCommits();
        const { writeObject } = await import(
          '../../../../src/application/primitives/write-object.js'
        );
        const blobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('not-a-commit'),
          id: '' as ObjectId,
        });

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'mixed', rev: blobId });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; expected?: string } })?.data;
        expect(data?.code).toBe('UNEXPECTED_OBJECT_TYPE');
        expect(data?.expected).toBe('commit');
      });
    });
  });

  describe('Given a mixed reset to parent', () => {
    describe('When reset', () => {
      it('Then index equals parent tree (later-commit entry dropped)', async () => {
        // Arrange — commit-2 adds b.txt; resetting --mixed to commit-1 must drop b.txt from the index.
        const { ctx, c1 } = await seedTwoCommits();

        // Act
        const result = await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert
        expect(result.id).toBe(c1);
        const index = await readIndex(ctx);
        const paths = index.entries.filter((e) => e.flags.stage === 0).map((e) => e.path);
        expect(paths).toEqual(['a.txt']);
      });
      it('Then working tree is untouched', async () => {
        // Arrange
        const { ctx, c1 } = await seedTwoCommits();

        // Act
        await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert — both files still present on disk; only the index changed.
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b.txt`)).toBe(true);
      });
    });
  });

  describe('Given a mixed reset to current HEAD', () => {
    describe('When reset', () => {
      it('Then stat-cache donor preserves mtime for unchanged paths', async () => {
        // Arrange — capture pre-reset stat fields for a.txt.
        const { ctx, c2 } = await seedTwoCommits();
        const before = await readIndex(ctx);
        const beforeA = before.entries.find((e) => e.path === 'a.txt');
        expect(beforeA?.mtimeSeconds).toBeGreaterThan(0); // sanity: add() recorded an mtime

        // Act
        await reset(ctx, { mode: 'mixed', rev: c2 });

        // Assert — after reset to the same HEAD, donor entry's stat fields survive.
        const after = await readIndex(ctx);
        const afterA = after.entries.find((e) => e.path === 'a.txt');
        expect(afterA?.mtimeSeconds).toBe(beforeA?.mtimeSeconds);
        expect(afterA?.mtimeNanoseconds).toBe(beforeA?.mtimeNanoseconds);
        expect(afterA?.fileSize).toBe(beforeA?.fileSize);
        expect(afterA?.id).toBe(beforeA?.id);
      });
    });
  });

  describe('Given a mixed reset to parent', () => {
    describe('When reset', () => {
      it('Then changed path gets fresh zero stats', async () => {
        // Arrange — commit-2 modifies a.txt to new content (which changes its blob id).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'v1');
        await add(ctx, ['a.txt']);
        const c1 = await commit(ctx, { message: 'v1', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'v2');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'v2', author });

        // Act — reset --mixed back to v1's commit; a.txt's blob id should revert,
        // and because the donor's id (v2) no longer matches the target tree's id (v1),
        // the donor is rejected and stat fields are zeroed.
        await reset(ctx, { mode: 'mixed', rev: c1.id });

        // Assert
        const index = await readIndex(ctx);
        const entry = index.entries.find((e) => e.path === 'a.txt');
        expect(entry?.mtimeSeconds).toBe(0);
        expect(entry?.fileSize).toBe(0);
      });
    });
  });

  describe('Given a mixed reset on a bare repo', () => {
    describe('When reset', () => {
      it('Then throws BARE_REPOSITORY with operation=reset --mixed', async () => {
        // Arrange — mixed reset is keyed on `layout.bare` (is_bare_repository()),
        // not work-tree presence, so this is BARE_REPOSITORY, not WORK_TREE_REQUIRED.
        const ctx0 = createMemoryContext();
        await ctx0.fs.writeUtf8(`${ctx0.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        const ctx = asBareContext(ctx0);

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'mixed', rev: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert — pin both the code AND the operation string so a mutant that
        // empties the 'reset --mixed' literal is killed.
        const data = (caught as { data?: { code?: string; operation?: string } })?.data;
        expect(data?.code).toBe('BARE_REPOSITORY');
        expect(data?.operation).toBe('reset --mixed');
      });
    });
  });

  describe('Given a soft reset on a bare repo', () => {
    describe('When reset', () => {
      it('Then does NOT throw BARE_REPOSITORY or WORK_TREE_REQUIRED (soft stays ungated)', async () => {
        // Arrange
        const ctx0 = createMemoryContext();
        await ctx0.fs.writeUtf8(`${ctx0.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        const ctx = asBareContext(ctx0);

        // Act — the resolve step fails later (no commits seeded), but the
        // failure code must not be a work-tree/bareness refusal — that would
        // prove a guard fired for soft, which git never does.
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'soft', rev: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert
        const code = (caught as { data?: { code?: string } })?.data?.code;
        expect(code).not.toBe('BARE_REPOSITORY');
        expect(code).not.toBe('WORK_TREE_REQUIRED');
      });
    });
  });

  describe('Given hard mode on a bare repo', () => {
    describe('When reset', () => {
      it('Then throws WORK_TREE_REQUIRED with operation=reset --hard', async () => {
        // Arrange — fresh ctx with no work tree, seeded BEFORE any read.
        const ctx0 = createMemoryContext();
        await ctx0.fs.writeUtf8(`${ctx0.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        const ctx = asBareContext(ctx0);

        // Act
        let caught: unknown;
        try {
          await reset(ctx, { mode: 'hard', rev: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert — pin both the code AND the operation string so a mutant that
        // empties the 'reset --hard' literal is killed.
        const data = (caught as { data?: { code?: string; operation?: string } })?.data;
        expect(data?.code).toBe('WORK_TREE_REQUIRED');
        expect(data?.operation).toBe('reset --hard');
      });
    });
  });

  describe('Given a detached HEAD', () => {
    describe('When reset moves the detached HEAD', () => {
      it('Then the HEAD file is rewritten to "<id>\\n" and branch is undefined', async () => {
        // Arrange — detach HEAD onto c2 by overwriting the HEAD file with a raw oid.
        const { ctx, c1, c2 } = await seedTwoCommits();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${c2}\n`);

        // Act
        const result = await reset(ctx, { mode: 'soft', rev: c1 });

        // Assert — the detached path routes through `updateRef('HEAD', …)`, which
        // writes `${gitDir}/HEAD` with `${id}\n`. An emptied `'HEAD'` ref-name or a
        // skipped write would leave HEAD at c2.
        expect(result.branch).toBeUndefined();
        expect(result.id).toBe(c1);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe(`${c1}\n`);
      });

      it('Then HEAD records exactly one `reset: moving to <rev>` entry', async () => {
        // Arrange — detached at c2, resetting to c1 is a real move.
        const { ctx, c1, c2 } = await seedTwoCommits();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${c2}\n`);
        const before = await readReflog(ctx, HEAD);

        // Act
        await reset(ctx, { mode: 'soft', rev: c1 });

        // Assert — the move records the faithful message, once (no coupled-HEAD
        // double-log on the direct detached write).
        const result = await readReflog(ctx, HEAD);
        expect(result.length).toBe(before.length + 1);
        expect(result.at(-1)?.message).toBe(`reset: moving to ${c1}`);
      });
    });

    describe('When reset is a no-move (target equals the detached oid)', () => {
      it('Then no HEAD reflog entry is appended', async () => {
        // Arrange — detached at c2, capture the HEAD reflog tip before the reset.
        const { ctx, c2 } = await seedTwoCommits();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${c2}\n`);
        const before = await readReflog(ctx, HEAD);

        // Act — reset to the same oid: git's needs-commit semantics write nothing.
        await reset(ctx, { mode: 'soft', rev: c2 });

        // Assert — neither length nor tip changed; no spurious `reset: moving to`.
        const result = await readReflog(ctx, HEAD);
        expect(result.length).toBe(before.length);
        expect(result.at(-1)?.message).toBe(before.at(-1)?.message);
        expect(result.at(-1)?.message).not.toBe(`reset: moving to ${c2}`);
      });
    });
  });

  describe('Given a hard reset forward (written>0, deleted=0)', () => {
    describe('When reset', () => {
      it('Then the index commit runs and adds the new path', async () => {
        // Arrange — at c1 the working tree + index hold only a.txt. Resetting
        // forward to c2 writes b.txt (and re-writes a.txt via forceRewriteAll) so
        // written>0 while deleted=0. The lock.commit MUST run for b.txt to land in
        // the index. Kills the `result.written <= 0` mutant: that mutant turns the
        // guard into `false || false` → skip → index would stay ['a.txt'].
        const { ctx, c1, c2 } = await seedTwoCommits();
        await reset(ctx, { mode: 'hard', rev: c1 });
        const mid = await readIndex(ctx);
        expect(mid.entries.filter((e) => e.flags.stage === 0).map((e) => e.path)).toEqual([
          'a.txt',
        ]);

        // Act
        await reset(ctx, { mode: 'hard', rev: c2 });

        // Assert
        const index = await readIndex(ctx);
        const paths = index.entries.filter((e) => e.flags.stage === 0).map((e) => e.path);
        expect(paths).toEqual(['a.txt', 'b.txt']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b.txt`)).toBe(true);
      });
    });
  });

  describe('Given a hard reset to an empty-tree commit (written=0, deleted>0)', () => {
    describe('When reset', () => {
      it('Then the index commit runs and drops every path', async () => {
        // Arrange — c1 holds a.txt, cEmpty holds nothing. Resetting from c1 to
        // cEmpty deletes a.txt: deleted>0 while written=0. The lock.commit MUST run
        // for the index to empty. Kills `LogicalOperator -> &&` (false && true →
        // skip), `L125:31 ConditionalExpression -> false` (written>0 || false →
        // false → skip) and `deleted <= 0` (false || false → skip): every skip
        // would leave a.txt in the index.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c1 = await commit(ctx, { message: 'c1', author });
        await rm(ctx, ['a.txt'], {});
        const cEmpty = await commit(ctx, { message: 'empty', author });
        await reset(ctx, { mode: 'hard', rev: c1.id });
        const mid = await readIndex(ctx);
        expect(mid.entries.filter((e) => e.flags.stage === 0).map((e) => e.path)).toEqual([
          'a.txt',
        ]);

        // Act
        await reset(ctx, { mode: 'hard', rev: cEmpty.id });

        // Assert
        const index = await readIndex(ctx);
        expect(index.entries.filter((e) => e.flags.stage === 0)).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(false);
      });
    });
  });

  describe('Given stages 2-3 of a path absent from the target and a work file at that path', () => {
    describe('When reset --hard HEAD', () => {
      it('Then the path leaves the work tree and the index', async () => {
        // Arrange
        const { ctx, c2 } = await seedTwoCommits();
        const index = await readIndex(ctx);
        const staged = index.entries.find((e) => e.path === 'b.txt');
        if (staged === undefined) throw new Error('b.txt is not staged');
        const conflict = (stage: 2 | 3): IndexEntry => ({
          ...staged,
          path: 'n' as FilePath,
          flags: { ...staged.flags, stage },
        });
        const lock = await acquireIndexLock(ctx);
        await lock.commit([...index.entries, conflict(2), conflict(3)], 'replace');
        await lock.release();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/n`, 'conflicted\n');

        // Act
        await reset(ctx, { mode: 'hard', rev: c2 });

        // Assert
        const after = await readIndex(ctx);
        expect(after.entries.map((e) => e.path)).toEqual(['a.txt', 'b.txt']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/n`)).toBe(false);
      });
    });
  });

  describe('Given a hard reset to an empty-tree commit on an empty repo with no index file', () => {
    describe('When reset', () => {
      it('Then the empty index is written, as git writes it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const empty = await commit(ctx, { message: 'empty', author });
        // commit writes the (empty) index with its TREE, as git does; drop it so
        // the reset is the only thing that could create one.
        await ctx.fs.rm(`${ctx.layout.gitDir}/index`);

        // Act
        await reset(ctx, { mode: 'hard', rev: empty.id });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index`)).toBe(true);
      });
    });
  });
});

describe('reset — sparse checkout', () => {
  // Sparse is flipped on AFTER the commit by writing `.git/info/sparse-checkout`
  // and the `core` config directly, so the index entries stay normal and the
  // reset itself must apply the matcher. Cone file: root files in, subdirs out,
  // `/src/` back in — so `src/*` is in-pattern and `docs/*` is excluded.
  const enableSparseSrcOnly = async (ctx: ReturnType<typeof createMemoryContext>) => {
    const { updateCoreConfig } = await import(
      '../../../../src/application/primitives/update-config.js'
    );
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n/src/\n');
    await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'true' });
  };

  const seedSrcAndDocs = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'a');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b');
    await add(ctx, ['src/a.txt', 'docs/b.txt']);
    const c1 = await commit(ctx, { message: 'first', author });
    return { ctx, c1: c1.id };
  };

  describe('Given a sparse repo', () => {
    describe('When reset --mixed runs', () => {
      it('Then a path the index did not hold follows the patterns', async () => {
        // Arrange — `docs/b.txt` is in HEAD but absent from the index, so reset adds it back.
        const { ctx, c1 } = await seedSrcAndDocs();
        await enableSparseSrcOnly(ctx);
        const held = (await readIndex(ctx)).entries.filter((e) => e.path !== 'docs/b.txt');
        const lock = await acquireIndexLock(ctx);
        await lock.commit(held, 'update');
        await lock.release();

        // Act
        const result = await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert — `docs/b.txt` is excluded, `src/a.txt` stays in-pattern.
        expect(result.mode).toBe('mixed');
        const index = await readRawIndex(ctx);
        expect(index.entries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(false);
        expect(index.entries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a cone file that names "x/y/z" and none of its parents', () => {
    describe.each([
      { mode: 'mixed', skipped: false, reading: 'looked up alone' },
      { mode: 'hard', skipped: true, reading: 'hidden by the directories above it' },
    ] as const)('When reset --$mode adds a file of that directory back to the index', (row) => {
      it(`Then the file is ${row.reading}`, async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/x/y/z/f`, 'f');
        await add(ctx, ['x/y/z/f']);
        const { id } = await commit(ctx, { message: 'first', author });
        await enableSparseSrcOnly(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n/x/y/z/\n');
        const lock = await acquireIndexLock(ctx);
        await lock.commit([], 'update');
        await lock.release();
        const sut = reset;

        // Act
        await sut(ctx, { mode: row.mode, rev: id });

        // Assert
        const { entries } = await readRawIndex(ctx);
        expect(entries.map((e) => [e.path, e.flags.skipWorktree])).toEqual([
          ['x/y/z/f', row.skipped],
        ]);
      });
    });
  });

  describe('Given a path the index did not hold, now a directory on disk, under a rule excluding that directory', () => {
    describe('When reset --mixed runs', () => {
      it('Then the path is judged a directory and rebuilt skip-worktree', async () => {
        // Arrange
        const { updateCoreConfig } = await import(
          '../../../../src/application/primitives/update-config.js'
        );
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/top`, 't');
        await add(ctx, ['top']);
        const first = await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '*\n!top/\n');
        await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'false' });
        const lock = await acquireIndexLock(ctx);
        await lock.commit([], 'update');
        await lock.release();
        await ctx.fs.rm(`${ctx.layout.workDir}/top`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/top/y`, 'y');
        const sut = reset;

        // Act
        await sut(ctx, { mode: 'mixed', rev: first.id });

        // Assert
        const entries = (await readRawIndex(ctx)).entries;
        expect(entries.map((e) => [e.path, e.flags.skipWorktree])).toEqual([['top', true]]);
      });
    });
  });

  describe('Given sparse on and a layout without a work tree', () => {
    describe('When reset --mixed runs', () => {
      it('Then it refuses with WORK_TREE_REQUIRED naming reset', async () => {
        // Arrange
        const { ctx: base, c1 } = await seedSrcAndDocs();
        await enableSparseSrcOnly(base);
        const { workDir: _workDir, ...layout } = base.layout;
        const ctx = { ...base, layout };
        const sut = reset;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, { mode: 'mixed', rev: c1 });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: unknown }).data).toEqual({
          code: 'WORK_TREE_REQUIRED',
          operation: 'reset',
        });
      });
    });
  });

  describe('Given sparse on and an out-of-pattern entry without the bit', () => {
    describe('When reset --mixed to HEAD runs', () => {
      it('Then the entry stays without the bit', async () => {
        // Arrange
        const { ctx, c1 } = await seedSrcAndDocs();
        await enableSparseSrcOnly(ctx);

        // Act
        await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert
        const index = await readRawIndex(ctx);
        expect(index.entries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given sparse on and an in-pattern entry carrying the bit', () => {
    describe('When reset --mixed to HEAD runs and its file is absent', () => {
      it('Then the entry keeps the bit', async () => {
        // Arrange
        const { ctx, c1 } = await seedSrcAndDocs();
        await enableSparseSrcOnly(ctx);
        const index = await readIndex(ctx);
        const marked = index.entries.map((e) =>
          e.path === 'src/a.txt' ? { ...e, flags: { ...e.flags, skipWorktree: true } } : e,
        );
        const lock = await acquireIndexLock(ctx);
        await lock.commit(marked, 'update');
        await lock.release();
        await ctx.fs.rm(`${ctx.layout.workDir}/src/a.txt`);

        // Act
        await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert
        const after = await readIndex(ctx);
        expect(after.entries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given sparse on and an in-pattern entry carrying the bit', () => {
    describe('When reset --mixed to HEAD runs and its file is present', () => {
      it('Then the entry loses the bit as git reads it cleared', async () => {
        // Arrange
        const { ctx, c1 } = await seedSrcAndDocs();
        await enableSparseSrcOnly(ctx);
        const index = await readIndex(ctx);
        const marked = index.entries.map((e) =>
          e.path === 'src/a.txt' ? { ...e, flags: { ...e.flags, skipWorktree: true } } : e,
        );
        const lock = await acquireIndexLock(ctx);
        await lock.commit(marked, 'update');
        await lock.release();

        // Act
        await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert
        const after = await readRawIndex(ctx);
        expect(after.entries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a NON-sparse repo', () => {
    describe('When reset --mixed runs', () => {
      it('Then no index entry is skip-worktree (sparse threading is inert)', async () => {
        // Arrange — no sparse config: `loadSparseMatcher` returns undefined.
        const { ctx, c1 } = await seedSrcAndDocs();

        // Act
        await reset(ctx, { mode: 'mixed', rev: c1 });

        // Assert
        const index = await readIndex(ctx);
        expect(index.entries.every((e) => e.flags.skipWorktree === false)).toBe(true);
      });
    });
  });

  describe('Given a sparse repo', () => {
    describe('When reset --hard runs', () => {
      it('Then excluded files are removed from disk and recorded skip-worktree', async () => {
        // Arrange — sparse enabled after the commit; `docs/b.txt` is on disk and a
        // normal index entry. The hard reset must drop it and flag it skip-worktree
        // while re-materialising the in-pattern `src/a.txt`.
        const { ctx, c1 } = await seedSrcAndDocs();
        await enableSparseSrcOnly(ctx);

        // Act
        const result = await reset(ctx, { mode: 'hard', rev: c1 });

        // Assert
        expect(result.mode).toBe('hard');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        const index = await readIndex(ctx);
        expect(index.entries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(false);
        expect(index.entries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a NON-sparse repo', () => {
    describe('When reset --hard runs', () => {
      it('Then every tracked file is materialised and no entry is skip-worktree', async () => {
        // Arrange — no sparse config: the materialize threading is inert.
        const { ctx, c1 } = await seedSrcAndDocs();

        // Act
        await reset(ctx, { mode: 'hard', rev: c1 });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(true);
        const index = await readIndex(ctx);
        expect(index.entries.every((e) => e.flags.skipWorktree === false)).toBe(true);
      });
    });
  });

  describe('Given a sparse repo whose reset --hard target tree is entirely excluded', () => {
    describe('When reset --hard runs', () => {
      it('Then the index is still committed with the new excluded id', async () => {
        // Arrange — two commits differing only in an excluded (`docs/`) file. The
        // first sparse hard-reset leaves `docs/x.txt` as a skip-worktree index
        // entry; the SECOND hard-reset then writes/deletes nothing
        // (written=deleted=0) yet must still commit the index so the excluded
        // path's id advances to the new target — kills a mutant dropping the
        // `|| matcher !== undefined` clause of the commit guard.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/x.txt`, 'v1');
        await add(ctx, ['docs/x.txt']);
        const c1 = await commit(ctx, { message: 'v1', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/x.txt`, 'v2');
        await add(ctx, ['docs/x.txt']);
        const c2 = await commit(ctx, { message: 'v2', author });
        await enableSparseSrcOnly(ctx);
        await reset(ctx, { mode: 'hard', rev: c1.id });
        const idBefore = (await readIndex(ctx)).entries.find((e) => e.path === 'docs/x.txt')?.id;

        // Act — c2's tree is entirely out-of-pattern; nothing is written or deleted.
        await reset(ctx, { mode: 'hard', rev: c2.id });

        // Assert — the index advanced to c2's blob id for the excluded path.
        const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'docs/x.txt');
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(entry?.id).toBeDefined();
        expect(entry?.id).not.toBe(idBefore);
      });
    });
  });

  describe('Given HEAD at the second commit', () => {
    describe.each(['soft', 'mixed', 'hard'] as const)('When reset --%s to the first', (mode) => {
      it('Then ORIG_HEAD records the commit HEAD left', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedTwoCommits();
        const sut = reset;

        // Act
        await sut(ctx, { mode, rev: c1 });

        // Assert
        const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`);
        expect(result).toBe(`${c2}\n`);
      });
    });
  });

  describe('Given an unborn branch and a stale ORIG_HEAD', () => {
    describe('When reset --hard to an existing commit', () => {
      it('Then ORIG_HEAD is removed, as no commit was left', async () => {
        // Arrange
        const { ctx, c1 } = await seedTwoCommits();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`, `${c1}\n`);
        await writeSymbolicRef(ctx, HEAD, 'refs/heads/orphan' as RefName);
        const sut = reset;

        // Act
        await sut(ctx, { mode: 'hard', rev: c1 });

        // Assert
        const result = await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`);
        expect(result).toBe(false);
      });
    });
  });
});

describe('reset — flagged entries not up to date', () => {
  const flag = async (
    ctx: ReturnType<typeof createMemoryContext>,
    path: string,
    flags: Partial<IndexEntryFlags>,
  ): Promise<void> => {
    const lock = await acquireIndexLock(ctx);
    try {
      await lock.commit(
        (await readIndex(ctx)).entries.map((e) =>
          e.path === path ? { ...e, flags: { ...e.flags, ...flags } } : e,
        ),
        'replace',
      );
    } finally {
      await lock.release();
    }
  };

  const write = (ctx: ReturnType<typeof createMemoryContext>, path: string, content: string) =>
    ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

  const seedThreeFiles = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    const paths = ['f', 's/a', 'z'];
    for (const path of paths) await write(ctx, path, 'v1\n');
    await add(ctx, paths);
    const c1 = await commit(ctx, { message: 'first', author });
    for (const path of paths) await write(ctx, path, 'v2\n');
    await add(ctx, paths);
    const c2 = await commit(ctx, { message: 'second', author });
    return { ctx, c1: c1.id, c2: c2.id };
  };

  const catchData = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      return (err as { data: unknown }).data;
    }
    throw new Error('expected a refusal');
  };

  describe('Given f, s/a and z skip-worktree and edited', () => {
    describe('When reset --hard runs to a commit changing all three', () => {
      it('Then it refuses naming f alone and leaves HEAD, the index and the files', async () => {
        // Arrange
        const { ctx, c1, c2 } = await seedThreeFiles();
        for (const path of ['f', 's/a', 'z']) {
          await flag(ctx, path, { skipWorktree: true });
          await write(ctx, path, 'edited\n');
        }
        const indexBefore = await readIndex(ctx);
        const sut = reset;

        // Act
        const data = await catchData(() => sut(ctx, { mode: 'hard', rev: c1 }));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'], untracked: [] });
        expect(await resolveRef(ctx, HEAD)).toBe(c2);
        expect(await readIndex(ctx)).toEqual(indexBefore);
        for (const path of ['f', 's/a', 'z']) {
          expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/${path}`)).toBe('edited\n');
        }
      });
    });
  });

  describe('Given f assume-unchanged and edited', () => {
    describe('When reset --hard runs to a commit changing it', () => {
      it('Then it refuses naming f and leaves ORIG_HEAD unwritten', async () => {
        // Arrange
        const { ctx, c1 } = await seedThreeFiles();
        await flag(ctx, 'f', { assumeValid: true });
        await write(ctx, 'f', 'edited\n');
        const sut = reset;

        // Act
        const data = await catchData(() => sut(ctx, { mode: 'hard', rev: c1 }));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'], untracked: [] });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
      });
    });
  });

  describe('Given f skip-worktree and clean', () => {
    describe('When reset --hard runs to a commit changing it', () => {
      it('Then it resets and the entry keeps the bit', async () => {
        // Arrange
        const { ctx, c1 } = await seedThreeFiles();
        await flag(ctx, 'f', { skipWorktree: true });
        const sut = reset;

        // Act
        await sut(ctx, { mode: 'hard', rev: c1 });

        // Assert
        const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'f');
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('v1\n');
      });
    });
  });
});

describe('reset — the stat data a mixed reset writes', () => {
  const SEEDED_AT_MS = 1_700_000_000_000;
  const TEN_SECONDS_MS = 10_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  const seedFrozen = async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: SEEDED_AT_MS });
    return seedTwoCommits();
  };

  const rewriteLater = async (
    ctx: ReturnType<typeof createMemoryContext>,
    content: string,
  ): Promise<void> => {
    vi.setSystemTime(SEEDED_AT_MS + TEN_SECONDS_MS);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, content);
    vi.setSystemTime(SEEDED_AT_MS + 2 * TEN_SECONDS_MS);
  };

  const entryOf = async (ctx: ReturnType<typeof createMemoryContext>, path: string) =>
    (await readIndex(ctx)).entries.find((e) => e.path === path);

  describe('Given a.txt drifted and the target tree keeping it', () => {
    describe('When a mixed reset to HEAD runs', () => {
      it('Then the index on disk carries a.txt new stat', async () => {
        // Arrange
        const { ctx } = await seedFrozen();
        await rewriteLater(ctx, 'a');
        const sut = reset;

        // Act
        await sut(ctx, { mode: 'mixed', rev: 'HEAD' });

        // Assert
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/a.txt`);
        const entry = await entryOf(ctx, 'a.txt');
        expect(entry?.mtimeSeconds).toBe(Math.floor(stat.mtimeMs / 1000));
      });
    });
  });

  describe('Given a.txt changed in content', () => {
    describe('When a mixed reset to HEAD runs', () => {
      it('Then its entry keeps the target stat and stays dirty', async () => {
        // Arrange
        const { ctx } = await seedFrozen();
        const before = await entryOf(ctx, 'a.txt');
        await rewriteLater(ctx, 'changed');
        const sut = reset;

        // Act
        await sut(ctx, { mode: 'mixed', rev: 'HEAD' });

        // Assert
        const entry = await entryOf(ctx, 'a.txt');
        expect(entry?.mtimeSeconds).toBe(before?.mtimeSeconds);
        expect(entry?.id).toBe(before?.id);
      });
    });
  });

  describe('Given a.txt skip-worktree and drifted', () => {
    describe('When a mixed reset to HEAD runs', () => {
      it('Then its stat and bit stay as built', async () => {
        // Arrange
        const { ctx } = await seedFrozen();
        const lock = await acquireIndexLock(ctx);
        try {
          await lock.commit(
            (await readIndex(ctx)).entries.map((e) => ({
              ...e,
              flags: { ...e.flags, skipWorktree: e.path === 'a.txt' },
            })),
            'replace',
          );
        } finally {
          await lock.release();
        }
        const before = await entryOf(ctx, 'a.txt');
        await rewriteLater(ctx, 'a');
        const sut = reset;

        // Act
        await sut(ctx, { mode: 'mixed', rev: 'HEAD' });

        // Assert
        const entry = await entryOf(ctx, 'a.txt');
        expect(entry?.mtimeSeconds).toBe(before?.mtimeSeconds);
        expect(entry?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a repository with no work tree that is not bare', () => {
    describe('When a mixed reset to HEAD~1 runs', () => {
      it('Then the index is written with the rebuilt entries', async () => {
        // Arrange
        const { ctx, c1 } = await seedFrozen();
        const before = await entryOf(ctx, 'a.txt');
        const { workDir: _workDir, ...layout } = ctx.layout;
        const sut = reset;

        // Act
        await sut({ ...ctx, layout }, { mode: 'mixed', rev: c1 });

        // Assert
        const entries = (await readIndex(ctx)).entries;
        expect(entries.map((e) => e.path)).toEqual(['a.txt']);
        expect(entries[0]).toEqual(before);
      });
    });
  });
});
