import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import * as repoState from '../../../../src/application/commands/internal/repo-state.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { rm } from '../../../../src/application/commands/rm.js';
import {
  type ChangedPath,
  type StatusResult,
  status,
  statusForDirtyCheck,
  toStagedKind,
  toUnstagedKind,
} from '../../../../src/application/commands/status.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import { lstatIfReachable } from '../../../../src/application/primitives/internal/fs-probes.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import * as trust from '../../../../src/application/primitives/read-executable-bit-trust.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { DiffChange } from '../../../../src/domain/diff/index.js';
import { pathTooLong, permissionDenied, TsgitError } from '../../../../src/domain/error.js';
import { type IndexEntry, STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  FileMode,
  FilePath,
  ObjectId,
} from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import { stubCommandRunner } from '../primitives/helpers/stub-command-runner.js';
import { asBareContext } from './fixtures.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const seedClean = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  await commit(ctx, { message: 'first', author });
  return ctx;
};

const SETTLED_EPOCH_MS = 1_800_000_000_000;
const SECOND_MS = 1000;

/** `seedClean`, with the file written two seconds before the index: no entry is racy, so
 *  a status run has nothing to write back and the rows below count the scan's own reads. */
const seedSettledClean = async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(SETTLED_EPOCH_MS);
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  vi.setSystemTime(SETTLED_EPOCH_MS + 2 * SECOND_MS);
  await add(ctx, ['a.txt']);
  await commit(ctx, { message: 'first', author });
  vi.setSystemTime(SETTLED_EPOCH_MS + 4 * SECOND_MS);
  return ctx;
};

afterEach(() => {
  vi.useRealTimers();
});

/** The single `changes` record for a path, or undefined if the path is clean. */
const changeFor = (result: StatusResult, path: string): ChangedPath | undefined =>
  result.changes.find((c) => c.path === path);

/** A context whose file system fails `lstat` of an overlong branch's loose path, HEAD naming that branch. */
const overlongBranchContext = async (
  ctx: Context,
  fault: (path: string) => TsgitError,
): Promise<Context> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/overlong\n');
  const target = `${ctx.layout.gitDir}/refs/heads/overlong`;
  return {
    ...ctx,
    fs: {
      ...ctx.fs,
      lstatIfReachable: async (path: string) => {
        if (path === target) throw fault(path);
        return lstatIfReachable(ctx.fs, path);
      },
    },
  };
};

const INDEX_STATS = new Set<string | symbol>(['stat', 'tryStat']);

/** Counts the stat calls aimed at the index file: one per index read. */
const countingIndexStats = (base: Context): { ctx: Context; indexStats: () => number } => {
  let stats = 0;
  const fs = new Proxy(base.fs, {
    get(target, prop, receiver) {
      const original = Reflect.get(target, prop, receiver);
      if (!INDEX_STATS.has(prop)) return original;
      return (path: string, ...rest: unknown[]) => {
        if (String(path).endsWith('/index')) stats += 1;
        return original.call(target, path, ...rest);
      };
    },
  });
  return { ctx: { ...base, fs } as Context, indexStats: () => stats };
};

describe('status index reads', () => {
  describe('Given a clean repo with no work-tree .gitattributes', () => {
    describe('When status', () => {
      it('Then the index is statted once, the attribute provider reusing the one status holds', async () => {
        // Arrange
        const { ctx, indexStats } = countingIndexStats(await seedSettledClean());

        // Act
        await status(ctx);

        // Assert
        expect(indexStats()).toBe(1);
      });
    });
  });
});

describe('status', () => {
  describe('Given a clean repo', () => {
    describe('When status', () => {
      it('Then clean=true and no changes/untracked', async () => {
        // Arrange
        const ctx = await seedClean();

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.clean).toBe(true);
        expect(result.changes).toEqual([]);
        expect(result.untracked).toEqual([]);
        expect(result.branch).toBe('refs/heads/main');
      });
    });
  });

  describe('Given a modified working file', () => {
    describe('When status', () => {
      it('Then changes carries an unstaged-modified record with head==index endpoints', async () => {
        // Arrange — a.txt committed, then edited on disk (index still matches HEAD).
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'modified');

        // Act
        const result = await status(ctx);

        // Assert — `.M` shape: unstaged modify, staged unchanged → head equals index.
        expect(result.clean).toBe(false);
        const c = changeFor(result, 'a.txt');
        expect(c?.unstaged).toBe('modified');
        expect(c?.staged).toBeUndefined();
        expect(c?.head?.id).toBe(c?.index?.id);
        expect(c?.index?.mode).toBe('100644');
        expect(c?.worktree?.mode).toBe('100644');
      });
    });
  });

  describe('Given a deleted working file', () => {
    describe('When status', () => {
      it('Then changes carries an unstaged-deleted record with no worktree side', async () => {
        // Arrange
        const ctx = await seedClean();
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);

        // Act
        const result = await status(ctx);

        // Assert — ` D` shape: the working file is gone, so no `worktree`.
        const c = changeFor(result, 'a.txt');
        expect(c?.unstaged).toBe('deleted');
        expect(c?.index?.mode).toBe('100644');
        expect(c?.worktree).toBeUndefined();
      });
    });
  });

  describe('Given a symbolic HEAD', () => {
    describe('When status', () => {
      it('Then detached=false and branch is set', async () => {
        // Arrange — seedClean leaves HEAD as `ref: refs/heads/main`.
        const ctx = await seedClean();

        // Act
        const result = await status(ctx);

        // Assert — kills the `head.kind === 'direct'` EqualityOperator flip.
        expect(result.detached).toBe(false);
        expect(result.branch).toBe('refs/heads/main');
      });
    });
  });

  describe('Given a detached HEAD pointing at a commit oid', () => {
    describe('When status', () => {
      it('Then detached=true and branch is undefined', async () => {
        // Arrange — commit on main, then rewrite HEAD to the bare commit oid.
        const ctx = await seedClean();
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        const ref = head.replace('ref: ', '').trim();
        const oid = (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/${ref}`)).trim();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${oid}\n`);

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.detached).toBe(true);
        expect(result.branch).toBeUndefined();
      });
    });
  });

  describe('Given a HEAD whose branch loose path is too long for the file system', () => {
    describe('When status', () => {
      it('Then every index entry is a staged add with no head side', async () => {
        // Arrange
        const ctx = await seedClean();
        const faulty = await overlongBranchContext(ctx, pathTooLong);
        const sut = status;

        // Act
        const result = await sut(faulty);

        // Assert
        const change = changeFor(result, 'a.txt');
        expect(change?.staged).toBe('added');
        expect(change?.head).toBeUndefined();
        expect(result.clean).toBe(false);
      });

      it('Then branch is undefined and detached is false', async () => {
        // Arrange
        const ctx = await seedClean();
        const faulty = await overlongBranchContext(ctx, pathTooLong);
        const sut = status;

        // Act
        const result = await sut(faulty);

        // Assert
        expect(result.branch).toBeUndefined();
        expect(result.detached).toBe(false);
      });
    });
  });

  describe('Given a HEAD naming a branch git refuses', () => {
    describe('When status', () => {
      it('Then branch is undefined, detached is false and every entry is a staged add', async () => {
        // Arrange
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/a..b\n');

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.branch).toBeUndefined();
        expect(result.detached).toBe(false);
        expect(changeFor(result, 'a.txt')?.staged).toBe('added');
      });
    });
  });

  describe('Given a HEAD whose branch is a symbolic cycle', () => {
    describe('When status', () => {
      it('Then branch is undefined, detached is false and every entry is a staged add', async () => {
        // Arrange
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/c1\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/c1`, 'ref: refs/heads/c2\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/c2`, 'ref: refs/heads/c1\n');

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.branch).toBeUndefined();
        expect(result.detached).toBe(false);
        expect(changeFor(result, 'a.txt')?.staged).toBe('added');
      });
    });
  });

  describe('Given a HEAD whose branch loose path cannot be read for a reason git does not fold', () => {
    describe('When status', () => {
      it('Then it rejects with that fault', async () => {
        // Arrange
        const ctx = await seedClean();
        const faulty = await overlongBranchContext(ctx, permissionDenied);
        const sut = status;

        // Act
        let caught: unknown;
        await sut(faulty).catch((err: unknown) => {
          caught = err;
        });

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: `${ctx.layout.gitDir}/refs/heads/overlong`,
        });
      });
    });
  });

  describe('Given a HEAD whose branch loose path fails for a reason git does not fold on the first read only', () => {
    describe('When status', () => {
      it('Then it rejects with that fault rather than reading HEAD as unknown', async () => {
        // Arrange
        const ctx = await seedClean();
        const faulty = await overlongBranchContext(ctx, permissionDenied);
        const target = `${ctx.layout.gitDir}/refs/heads/overlong`;
        let reads = 0;
        const sut = status;
        const onceFaulty = {
          ...faulty,
          fs: {
            ...faulty.fs,
            lstatIfReachable: async (path: string) => {
              if (path === target) reads += 1;
              if (path === target && reads === 1) throw permissionDenied(path);
              return lstatIfReachable(ctx.fs, path);
            },
          },
        };

        // Act
        let caught: unknown;
        await sut(onceFaulty).catch((err: unknown) => {
          caught = err;
        });

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: target,
        });
      });
    });
  });

  describe('Given an unborn HEAD', () => {
    describe('When status', () => {
      it('Then the branch keeps its name and detached is false', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.branch).toBe('refs/heads/main');
        expect(result.detached).toBe(false);
      });
    });
  });

  describe('Given an index holding only a lossy path and an untracked file named like its view', () => {
    describe('When status', () => {
      it('Then the untracked file is reported', async () => {
        // Arrange
        const ctx = await seedClean();
        const view = '\uFFFD.txt' as FilePath;
        const lossyBlob = await blobIn(ctx, 'lossy');
        const lossy: IndexEntry = {
          ctimeSeconds: 0,
          ctimeNanoseconds: 0,
          mtimeSeconds: 0,
          mtimeNanoseconds: 0,
          dev: 0,
          ino: 0,
          mode: FILE_MODE.REGULAR,
          uid: 0,
          gid: 0,
          fileSize: 0,
          id: lossyBlob,
          flags: STAGE0_FLAGS,
          path: view,
          pathBytes: Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74),
        };
        const lock = await acquireIndexLock(ctx);
        await lock.commit([lossy], 'update');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${view}`, 'u');
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.untracked).toContain(view);
      });
    });
  });

  describe('Given three untracked files added out of order', () => {
    describe('When status', () => {
      it('Then untracked is sorted ascending by path', async () => {
        // Arrange — write in a deliberately non-sorted, non-reversed order so a
        // dropped `.sort()` yields the insertion order `['u3','u1','u2']`, which
        // differs from both ascending and descending.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u3.txt`, '3');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u1.txt`, '1');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u2.txt`, '2');

        // Act
        const result = await status(ctx);

        // Assert — kills the dropped-sort and comparator-flip mutants.
        expect(result.untracked).toEqual(['u1.txt', 'u2.txt', 'u3.txt']);
      });
    });
  });

  describe('Given untracked files added in descending order', () => {
    describe('When status', () => {
      it('Then untracked is sorted ascending', async () => {
        // Arrange — pure descending insertion: a dropped sort or a flipped
        // comparator would leave `['u3','u2','u1']`.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u3.txt`, '3');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u2.txt`, '2');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u1.txt`, '1');

        // Act
        const result = await status(ctx);

        // Assert — kills the comparator's `< ` -> `>= ` mutant.
        expect(result.untracked).toEqual(['u1.txt', 'u2.txt', 'u3.txt']);
      });
    });
  });

  // A repo with `src/a.txt` + `docs/b.txt`, then a cone-mode `set` keeping
  // only `src/` — `docs/b.txt` becomes a skip-worktree index entry, absent
  // from disk.
  const seedSparseRepo = async () => {
    const { sparseCheckoutSet } = await import(
      '../../../../src/application/commands/sparse-checkout.js'
    );
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'a');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b');
    await add(ctx, ['src/a.txt', 'docs/b.txt']);
    await commit(ctx, { message: 'first', author });
    await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });
    return ctx;
  };

  describe('Given a skip-worktree index entry absent from disk', () => {
    describe('When status', () => {
      it('Then it is NOT reported as deleted and the repo is clean', async () => {
        // Arrange — `docs/b.txt` is skip-worktree (sparse-excluded); its absence is
        // expected, so the working pass must skip it.
        const ctx = await seedSparseRepo();

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.clean).toBe(true);
        expect(result.changes).toEqual([]);
      });
    });
  });

  describe('Given a skip-worktree path manually re-created on disk', () => {
    describe('When status', () => {
      it('Then it is NOT reported as untracked (still treated as tracked)', async () => {
        // Arrange — re-create the excluded file. It must stay tracked so the
        // untracked pass does not emit a spurious entry for it.
        const ctx = await seedSparseRepo();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b');

        // Act
        const result = await status(ctx);

        // Assert — no `untracked` entry for the still-tracked path.
        expect(result.untracked).not.toContain('docs/b.txt');
      });
    });
  });

  describe('Given a tracked file whose read throws during scan', () => {
    describe('When status', () => {
      it('Then it is reported as unstaged-modified', async () => {
        // Arrange — a.txt is staged/committed clean. Wrap ctx.fs so reading
        // a.txt throws AND its lstat reports an mtime the index cache cannot
        // match: without the perturbation the entry can become
        // stat-clean-trustworthy on a slow runner (the racy-clean guard is
        // second-resolution) and the read — the very thing under test — is
        // never attempted. The mismatch forces the comparison to the hash
        // step, whose catch must report the file as modified.
        const ctx = await seedClean();
        const workFile = `${ctx.layout.workDir}/a.txt`;
        const failingReadCtx = {
          ...ctx,
          fs: {
            ...ctx.fs,
            lstat: async (path: string) => {
              const stat = await ctx.fs.lstat(path);
              if (path !== workFile) return stat;
              const { mtimeNs: _mtimeNs, ...rest } = stat;
              return { ...rest, mtimeMs: stat.mtimeMs + 5_000 };
            },
            read: async (path: string) => {
              if (path === workFile) throw new Error('simulated read failure');
              return ctx.fs.read(path);
            },
          },
        };

        // Act
        const result = await status(failingReadCtx);

        // Assert — kills the catch's BooleanLiteral mutant (would drop a.txt).
        expect(changeFor(result, 'a.txt')?.unstaged).toBe('modified');
        expect(result.clean).toBe(false);
      });
    });
  });
});

describe('status — staged column (index-vs-HEAD)', () => {
  describe('Given a file added to the index but not committed', () => {
    describe('When status', () => {
      it('Then the record is staged-added with an index side and no head', async () => {
        // Arrange — HEAD has a.txt; stage a new b.txt without committing.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['b.txt']);

        // Act
        const result = await status(ctx);

        // Assert — `A ` shape: staged add only; b.txt matches the index on disk.
        const c = changeFor(result, 'b.txt');
        expect(c?.staged).toBe('added');
        expect(c?.unstaged).toBeUndefined();
        expect(c?.head).toBeUndefined();
        expect(c?.index?.mode).toBe('100644');
        expect(c?.worktree?.mode).toBe('100644');
        expect(result.clean).toBe(false);
      });
    });
  });

  describe('Given a committed file restaged with new content', () => {
    describe('When status', () => {
      it('Then the record is staged-modified with divergent head/index blobs', async () => {
        // Arrange — a.txt committed, then changed and staged; worktree == index.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'changed');
        await add(ctx, ['a.txt']);

        // Act
        const result = await status(ctx);

        // Assert — `M ` shape: staged modify, no working-tree column; head≠index.
        const c = changeFor(result, 'a.txt');
        expect(c?.staged).toBe('modified');
        expect(c?.unstaged).toBeUndefined();
        expect(c?.head?.id).not.toBe(c?.index?.id);
      });
    });
  });

  describe('Given a committed file removed from the index and disk', () => {
    describe('When status', () => {
      it('Then the record is staged-deleted with a head side and nothing untracked', async () => {
        // Arrange — `rm` stages the deletion and removes the working file.
        const ctx = await seedClean();
        await rm(ctx, ['a.txt']);

        // Act
        const result = await status(ctx);

        // Assert — `D ` shape: head present, index/worktree absent.
        const c = changeFor(result, 'a.txt');
        expect(c?.staged).toBe('deleted');
        expect(c?.head?.mode).toBe('100644');
        expect(c?.index).toBeUndefined();
        expect(c?.worktree).toBeUndefined();
        expect(result.untracked).toEqual([]);
      });
    });
  });

  describe('Given a committed file removed from the index but kept on disk', () => {
    describe('When status', () => {
      it('Then it is staged-deleted in changes AND listed as untracked (git D + ??)', async () => {
        // Arrange — `rm --cached` drops it from the index, leaving the file on disk.
        const ctx = await seedClean();
        await rm(ctx, ['a.txt'], { cached: true });

        // Act
        const result = await status(ctx);

        // Assert — two clean sources: a staged delete and the untracked on-disk file.
        const c = changeFor(result, 'a.txt');
        expect(c?.staged).toBe('deleted');
        expect(c?.head?.mode).toBe('100644');
        expect(c?.index).toBeUndefined();
        expect(result.untracked).toContain('a.txt');
      });
    });
  });

  describe('Given a file modified in the index and then again in the working tree', () => {
    describe('When status', () => {
      it('Then one record carries both columns with all three sides (git MM)', async () => {
        // Arrange — stage one change, then edit on disk again so worktree != index.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'staged');
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'worktree');

        // Act
        const result = await status(ctx);

        // Assert — `MM`: staged and unstaged on one record, head/index/worktree all set.
        const c = changeFor(result, 'a.txt');
        expect(c?.staged).toBe('modified');
        expect(c?.unstaged).toBe('modified');
        expect(c?.head?.id).not.toBe(c?.index?.id);
        expect(c?.worktree?.mode).toBe('100644');
      });
    });
  });

  describe('Given a staged type change (regular file becomes a symlink)', () => {
    describe('When status', () => {
      it('Then the staged column reports type-changed with mode 100644→120000 (git T)', async () => {
        // Arrange — commit a regular a.txt, then replace it with a symlink and stage.
        const ctx = await seedClean();
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);
        await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/a.txt`);
        await add(ctx, ['a.txt']);

        // Act
        const result = await status(ctx);

        // Assert — a kind change is git's `T`; the side modes capture it.
        const c = changeFor(result, 'a.txt');
        expect(c?.staged).toBe('type-changed');
        expect(c?.head?.mode).toBe('100644');
        expect(c?.index?.mode).toBe('120000');
        expect(c?.worktree?.mode).toBe('120000');
      });
    });
  });

  describe('Given an unborn HEAD with staged files', () => {
    describe('When status', () => {
      it('Then every staged entry is added with no head side', async () => {
        // Arrange — init, stage two files, never commit (HEAD unborn → empty tree).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await add(ctx, ['a.txt', 'b.txt']);

        // Act
        const result = await status(ctx);

        // Assert — both `added` against the empty HEAD tree, no head blobs.
        expect(result.changes.map((c) => c.path)).toEqual(['a.txt', 'b.txt']);
        for (const c of result.changes) {
          expect(c.staged).toBe('added');
          expect(c.head).toBeUndefined();
          expect(c.index?.mode).toBe('100644');
        }
      });
    });
  });

  describe('Given staged changes whose union order is not byte-sorted', () => {
    describe('When status', () => {
      it('Then changes is sorted ascending by path', async () => {
        // Arrange — HEAD {a.txt}; remove a.txt (index-empty), then stage z.txt. The
        // index-vs-tree union visits z before a, so a dropped sort would yield [z, a].
        const ctx = await seedClean();
        await rm(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'z');
        await add(ctx, ['z.txt']);

        // Act
        const result = await status(ctx);

        // Assert — byte order: a.txt (deleted) before z.txt (added).
        expect(result.changes.map((c) => `${c.path}:${c.staged}`)).toEqual([
          'a.txt:deleted',
          'z.txt:added',
        ]);
      });
    });
  });

  describe('Given a staged change on a late path and a working-only change on an early path', () => {
    describe('When status', () => {
      it('Then changes is byte-sorted even though the union starts staged-first', async () => {
        // Arrange — HEAD {a.txt, z.txt}. Stage a modify to z.txt (staged column)
        // and modify a.txt on disk only (working column). The change set is built
        // from the staged keys first, so the pre-sort union is [z.txt, a.txt]; a
        // dropped sort would surface that order.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'z');
        await add(ctx, ['a.txt', 'z.txt']);
        await commit(ctx, { message: 'base', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'z2');
        await add(ctx, ['z.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a2');

        // Act
        const result = await status(ctx);

        // Assert — byte order a.txt (unstaged) before z.txt (staged).
        expect(
          result.changes.map((c) => `${c.path}:${c.staged ?? '-'}:${c.unstaged ?? '-'}`),
        ).toEqual(['a.txt:-:modified', 'z.txt:modified:-']);
      });
    });
  });

  describe('Given a corrupt index', () => {
    describe('When status', () => {
      it('Then it propagates the index error instead of fabricating deletions', async () => {
        // Arrange — overwrite the index with bytes too short to be valid. A
        // swallowed error would fabricate an empty index and report every committed
        // path as a spurious staged deletion; status must surface the error.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index`, 'corrupt');

        // Act + Assert
        try {
          await status(ctx);
          expect.unreachable('status should reject a corrupt index');
        } catch (err) {
          expect((err as { data: { code: string } }).data.code).toBe('INVALID_INDEX_HEADER');
        }
      });
    });
  });
});

// Progress reporting. Mutation-resistant: every assertion uses
// `.toBe(<exact string>)` for op names so StringLiteral mutants are killed; the
// granularity boundary is exercised at 99 / 100 / 101 entries to kill operator
// mutants on the comparison.
describe('status — progress reporting', () => {
  type Event =
    | { readonly kind: 'start'; readonly op: string; readonly total?: number }
    | {
        readonly kind: 'update';
        readonly op: string;
        readonly current: number;
        readonly total?: number;
        readonly text?: string;
      }
    | { readonly kind: 'end'; readonly op: string };

  const recordingProgress = (): {
    readonly reporter: import('../../../../src/ports/progress-reporter.js').ProgressReporter;
    readonly events: ReadonlyArray<Event>;
  } => {
    const events: Event[] = [];
    return {
      reporter: {
        start: (op, total) => {
          events.push(total !== undefined ? { kind: 'start', op, total } : { kind: 'start', op });
        },
        update: (op, current, total, text) => {
          events.push({
            kind: 'update',
            op,
            current,
            ...(total !== undefined ? { total } : {}),
            ...(text !== undefined ? { text } : {}),
          });
        },
        end: (op) => {
          events.push({ kind: 'end', op });
        },
      },
      events,
    };
  };

  const seedWithIndexEntries = async (count: number) => {
    const ctx = createMemoryContext();
    await init(ctx);
    const paths: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const path = `f${i}.txt`;
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, String(i));
      paths.push(path);
    }
    if (paths.length > 0) await add(ctx, paths);
    await commit(ctx, { message: 'seed', author });
    return ctx;
  };

  const replaceProgress = (
    ctx: ReturnType<typeof createMemoryContext>,
    reporter: import('../../../../src/ports/progress-reporter.js').ProgressReporter,
  ) => ({ ...ctx, progress: reporter });

  describe('Given an empty index', () => {
    describe('When status runs', () => {
      it('Then start fires before any updates and end fires last (no updates)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert
        expect(events[0]).toEqual({ kind: 'start', op: 'status:scan' });
        expect(events[events.length - 1]).toEqual({ kind: 'end', op: 'status:scan' });
        // No updates when there are no entries to scan.
        expect(events.filter((e) => e.kind === 'update')).toEqual([]);
      });
    });
  });

  describe('Given a status:scan op', () => {
    describe('When start fires', () => {
      it("Then op === 'status:scan' (exact match — kills StringLiteral mutants)", async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert
        const startEvent = events.find((e) => e.kind === 'start');
        expect(startEvent?.kind).toBe('start');
        if (startEvent?.kind === 'start') {
          expect(startEvent.op).toBe('status:scan');
        }
      });
    });
  });

  describe('Given exactly 99 indexed entries (granularity boundary -1)', () => {
    describe('When status runs', () => {
      it('Then NO bucket-crossing update fires (count never reaches 100)', async () => {
        // Arrange
        const ctx = await seedWithIndexEntries(99);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert — at 99 entries, Math.floor(99/100)=0, so no bucket crossing.
        const updates = events.filter((e) => e.kind === 'update');
        expect(updates).toEqual([]);
      });
    });
  });

  describe('Given exactly 100 indexed entries (granularity boundary)', () => {
    describe('When status runs', () => {
      it('Then exactly one update fires at current=100', async () => {
        // Arrange
        const ctx = await seedWithIndexEntries(100);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert
        const updates = events.filter((e) => e.kind === 'update');
        expect(updates.length).toBe(1);
        if (updates[0]?.kind === 'update') {
          expect(updates[0].op).toBe('status:scan');
          expect(updates[0].current).toBe(100);
        }
      });
    });
  });

  describe('Given exactly 101 indexed entries (granularity boundary +1)', () => {
    describe('When status runs', () => {
      it('Then exactly one update at 100 (status:scan reports indeterminate progress; no final flush)', async () => {
        // Arrange
        const ctx = await seedWithIndexEntries(101);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert — bucket crossing at 100 (Math.floor(100/100)=1>0). Last 1 entry
        // doesn't cross a new bucket; total is undefined so no final-flush rule applies.
        const updates = events
          .filter((e): e is Extract<Event, { kind: 'update' }> => e.kind === 'update')
          .map((e) => e.current);
        expect(updates).toEqual([100]);
      });
    });
  });

  describe('Given exactly 200 indexed entries', () => {
    describe('When status runs', () => {
      it('Then exactly two bucket-crossing updates fire (at 100 and 200)', async () => {
        // Arrange
        const ctx = await seedWithIndexEntries(200);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert
        const updates = events
          .filter((e): e is Extract<Event, { kind: 'update' }> => e.kind === 'update')
          .map((e) => e.current);
        expect(updates).toEqual([100, 200]);
      });
    });
  });

  describe('Given a successful status', () => {
    describe('When the chain completes', () => {
      it('Then end fires AFTER the last update (try/finally on success)', async () => {
        // Arrange
        const ctx = await seedWithIndexEntries(100);
        const { reporter, events } = recordingProgress();

        // Act
        await status(replaceProgress(ctx, reporter));

        // Assert
        const lastUpdateIndex = events.map((e) => e.kind).lastIndexOf('update');
        const endIndex = events.map((e) => e.kind).lastIndexOf('end');
        expect(endIndex).toBeGreaterThan(lastUpdateIndex);
      });
    });
  });

  describe('Given an untracked working-tree file', () => {
    describe('When status', () => {
      it('Then untracked contains the path and clean=false', async () => {
        // Arrange — committed a.txt; add an untracked b.txt.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'new');

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.clean).toBe(false);
        expect(result.untracked).toContain('b.txt');
      });
    });

    describe('When status runs its untracked pass', () => {
      it('Then no lstat is issued for the untracked path (path-only walk)', async () => {
        // Arrange — the untracked pass binds `{ path }` only; it must never
        // pay for the walker's lazy stat.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'new');
        const baseLstat = ctx.fs.lstat;
        let untrackedLstatCalls = 0;
        const trackingFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (p: string) => {
                if (p.endsWith('/b.txt')) untrackedLstatCalls += 1;
                return baseLstat(p);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const trackingCtx = { ...ctx, fs: trackingFs };

        // Act
        const result = await status(trackingCtx);

        // Assert
        expect(result.untracked).toContain('b.txt');
        expect(untrackedLstatCalls).toBe(0);
      });
    });
  });

  describe('Given an untracked file matched by .gitignore', () => {
    describe('When status', () => {
      it('Then it is NOT untracked and clean=true (only-ignored-untracked)', async () => {
        // Arrange
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'build.log\n');
        // The .gitignore itself is untracked — add a rule ignoring it too so we test
        // the "only ignored untracked files" path cleanly.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'build.log\n.gitignore\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/build.log`, 'log');

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.untracked).toEqual([]);
        expect(result.changes).toEqual([]);
        expect(result.clean).toBe(true);
      });
    });
  });

  describe('Given a tracked-but-ignored file', () => {
    describe('When status', () => {
      it('Then it appears as unstaged-modified (NOT untracked) — tracked beats ignored', async () => {
        // Arrange — stage `secret.bin`, then add a rule that would ignore it,
        // then modify it.
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/secret.bin`, 'sensitive');
        await add(ctx, ['secret.bin']);
        await commit(ctx, { message: 'add secret', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'secret.bin\n.gitignore\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/secret.bin`, 'changed');

        // Act
        const result = await status(ctx);

        // Assert — the working pass covers tracked entries regardless of ignore status.
        expect(changeFor(result, 'secret.bin')?.unstaged).toBe('modified');
        expect(result.untracked).not.toContain('secret.bin');
      });
    });
  });

  describe('Given a failure during scan', () => {
    describe('When status rejects', () => {
      it('Then end still fires (try/finally on failure)', async () => {
        // Arrange — break readHeadRaw by removing HEAD after init.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.rm(`${ctx.layout.gitDir}/HEAD`);
        const { reporter, events } = recordingProgress();

        // Act
        try {
          await status(replaceProgress(ctx, reporter));
        } catch {
          // expected — HEAD removal causes the read path to throw before start fires
        }

        // Assert — start may or may not have fired depending on where the throw
        // happened; the contract is: IF start fires, end MUST follow.
        const startCount = events.filter((e) => e.kind === 'start').length;
        const endCount = events.filter((e) => e.kind === 'end').length;
        expect(endCount).toBe(startCount);
      });
    });
  });

  describe('Given a tracked symlink replaced by a regular file with identical bytes', () => {
    describe('When status', () => {
      it('Then it reports the path unstaged type-changed (symlink → file is git T)', async () => {
        // Arrange — the symlink blob is its target string; a regular file holding
        // those same bytes hashes identically, so only the file kind differs.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.symlink('target-content', `${ctx.layout.workDir}/link`);
        await add(ctx, ['link']);
        await ctx.fs.rm(`${ctx.layout.workDir}/link`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/link`, 'target-content');

        // Act
        const result = await status(ctx);

        // Assert
        const c = changeFor(result, 'link');
        expect(c?.unstaged).toBe('type-changed');
        expect(c?.worktree?.mode).toBe('100644');
      });
    });
  });
});

describe('toStagedKind', () => {
  const oid = (s: string): ObjectId => s as ObjectId;
  const path = (s: string): FilePath => s as FilePath;
  const REGULAR = '100644' as FileMode;
  const EXEC = '100755' as FileMode;
  const SYMLINK = '120000' as FileMode;

  describe('Given each structural diff change', () => {
    describe('When projected to a staged kind', () => {
      it.each([
        {
          label: "an add change is 'added'",
          change: {
            type: 'add',
            newPath: path('a.txt'),
            newId: oid('aaa'),
            newMode: REGULAR,
          } satisfies DiffChange,
          expected: 'added',
        },
        {
          label: "a delete change is 'deleted'",
          change: {
            type: 'delete',
            oldPath: path('a.txt'),
            oldId: oid('aaa'),
            oldMode: REGULAR,
          } satisfies DiffChange,
          expected: 'deleted',
        },
        {
          // regular file became a symlink in the index.
          label: "a type-change is 'type-changed' (git T)",
          change: {
            type: 'type-change',
            path: path('a.txt'),
            oldId: oid('aaa'),
            newId: oid('bbb'),
            oldMode: REGULAR,
            newMode: SYMLINK,
          } satisfies DiffChange,
          expected: 'type-changed',
        },
        {
          // identical oid, mode promoted to executable.
          label: "a modify with an unchanged blob id is 'mode-changed' (exec bit flipped)",
          change: {
            type: 'modify',
            path: path('a.txt'),
            oldId: oid('aaa'),
            newId: oid('aaa'),
            oldMode: REGULAR,
            newMode: EXEC,
          } satisfies DiffChange,
          expected: 'mode-changed',
        },
        {
          // different oid (content edit).
          label: "a modify with a differing blob id is 'modified' (content change)",
          change: {
            type: 'modify',
            path: path('a.txt'),
            oldId: oid('aaa'),
            newId: oid('bbb'),
            oldMode: REGULAR,
            newMode: REGULAR,
          } satisfies DiffChange,
          expected: 'modified',
        },
      ])('Then $label', ({ change, expected }) => {
        // Arrange
        const diffChange: DiffChange = change;

        // Act
        const result = toStagedKind(diffChange);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('toUnstagedKind', () => {
  describe('Given each working-tree comparison', () => {
    describe('When projected to an unstaged kind', () => {
      it.each([
        { label: "'absent' is deleted", input: 'absent', expected: 'deleted' },
        {
          label: "'type-changed' is type-changed",
          input: 'type-changed',
          expected: 'type-changed',
        },
        {
          label: "'mode-changed' is mode-changed",
          input: 'mode-changed',
          expected: 'mode-changed',
        },
        { label: "'modified' is modified", input: 'modified', expected: 'modified' },
        { label: "'unchanged' yields no kind", input: 'unchanged', expected: undefined },
      ] as const)('Then $label', ({ input, expected }) => {
        // Arrange + Act
        const result = toUnstagedKind(input);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

// Mirror merge.test.ts's content/content conflict to leave stages 1/2/3 in the
// index for `file.txt` (git porcelain `UU`).
const seedConflict = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'shared\n');
  await add(ctx, ['file.txt']);
  await commit(ctx, { message: 'base', author });
  await branchCreate(ctx, { name: 'feature' });
  await checkout(ctx, { rev: 'feature' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE-CHANGE\n');
  await add(ctx, ['file.txt']);
  await commit(ctx, { message: 'on-feature', author });
  await checkout(ctx, { rev: 'main' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN-CHANGE\n');
  await add(ctx, ['file.txt']);
  await commit(ctx, { message: 'on-main', author });
  await mergeRun(ctx, { rev: 'feature', author });
  return ctx;
};

describe('status — unmerged column', () => {
  describe('Given a conflicted index (both sides modified the same file)', () => {
    describe('When status', () => {
      it('Then the path is reported as both-modified with all three stage blobs', async () => {
        // Arrange
        const ctx = await seedConflict();

        // Act
        const result = await status(ctx);

        // Assert — one unmerged entry carrying base/ours/theirs blobs.
        expect(result.unmerged).toHaveLength(1);
        const entry = result.unmerged[0];
        expect(entry?.kind).toBe('both-modified');
        expect(entry?.path).toBe('file.txt');
        expect(entry?.base?.mode).toBe('100644');
        expect(entry?.ours?.mode).toBe('100644');
        expect(entry?.theirs?.mode).toBe('100644');
        // ours and theirs are the divergent blobs (distinct from each other and base).
        expect(entry?.ours?.id).not.toBe(entry?.theirs?.id);
        expect(entry?.base?.id).not.toBe(entry?.ours?.id);
      });

      it('Then the conflicted path is absent from changes and untracked', async () => {
        // Arrange
        const ctx = await seedConflict();

        // Act
        const result = await status(ctx);

        // Assert — git lists an unmerged path only under "Unmerged paths".
        expect(result.changes.map((c) => c.path)).not.toContain('file.txt');
        expect(result.untracked).not.toContain('file.txt');
      });

      it('Then the repo is not clean', async () => {
        // Arrange
        const ctx = await seedConflict();

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.clean).toBe(false);
      });
    });
  });

  describe('Given a conflicted file present on disk', () => {
    describe('When status', () => {
      it('Then the entry carries a worktree side with the on-disk mode (mW)', async () => {
        // Arrange — the merge leaves file.txt (with conflict markers) on disk.
        const ctx = await seedConflict();

        // Act
        const result = await status(ctx);

        // Assert — mW is the on-disk regular-file mode; stages stay intact.
        const entry = result.unmerged[0];
        expect(entry?.path).toBe('file.txt');
        expect(entry?.worktree?.mode).toBe('100644');
        expect(entry?.base).toBeDefined();
        expect(entry?.ours).toBeDefined();
        expect(entry?.theirs).toBeDefined();
      });
    });
  });

  describe('Given a conflicted file removed from disk', () => {
    describe('When status', () => {
      it('Then the worktree side is omitted while the stage blobs remain', async () => {
        // Arrange — remove the conflicted file from the working tree (git's mW=000000).
        const ctx = await seedConflict();
        await ctx.fs.rm(`${ctx.layout.workDir}/file.txt`);

        // Act
        const result = await status(ctx);

        // Assert — no worktree side, but the index stages are still reported.
        const entry = result.unmerged[0];
        expect(entry?.path).toBe('file.txt');
        expect(entry?.worktree).toBeUndefined();
        expect(entry?.base).toBeDefined();
        expect(entry?.ours).toBeDefined();
        expect(entry?.theirs).toBeDefined();
      });
    });
  });

  describe('Given a conflicted file replaced by a directory', () => {
    describe('When status', () => {
      it('Then the worktree side is omitted while the stage blobs remain', async () => {
        // Arrange
        const ctx = await seedConflict();
        await ctx.fs.rm(`${ctx.layout.workDir}/file.txt`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt/inner`, 'inner\n');

        // Act
        const result = await status(ctx);

        // Assert
        const entry = result.unmerged[0];
        expect(entry?.path).toBe('file.txt');
        expect(entry?.worktree).toBeUndefined();
        expect(entry?.ours).toBeDefined();
      });
    });
  });

  describe('Given a modify/delete conflict (one side modifies, the other deletes)', () => {
    describe('When status', () => {
      it('Then it is deleted-by-them with the base and ours stages but no theirs', async () => {
        // Arrange — main modifies file.txt, feature deletes it → stages 1 (base)
        // and 2 (ours) only, no stage 3 (theirs); git porcelain `UD`.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'shared\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await rm(ctx, ['file.txt']);
        await commit(ctx, { message: 'delete', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'modify', author });
        await mergeRun(ctx, { rev: 'feature', author });

        // Act
        const result = await status(ctx);

        // Assert — UD: base + ours present, theirs omitted.
        expect(result.unmerged).toHaveLength(1);
        const entry = result.unmerged[0];
        expect(entry?.kind).toBe('deleted-by-them');
        expect(entry?.path).toBe('file.txt');
        expect(entry?.base).toBeDefined();
        expect(entry?.ours).toBeDefined();
        expect(entry?.theirs).toBeUndefined();
      });
    });
  });

  describe('Given two conflicting files merged out of insertion order', () => {
    describe('When status', () => {
      it('Then the unmerged entries are byte-ordered by path', async () => {
        // Arrange — conflict on z.txt and a.txt; assert byte order (a before z).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'shared\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'shared\n');
        await add(ctx, ['z.txt', 'a.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'FEATURE\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'FEATURE\n');
        await add(ctx, ['z.txt', 'a.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'MAIN\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'MAIN\n');
        await add(ctx, ['z.txt', 'a.txt']);
        await commit(ctx, { message: 'on-main', author });
        await mergeRun(ctx, { rev: 'feature', author });

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.unmerged.map((u) => u.path)).toEqual(['a.txt', 'z.txt']);
      });
    });
  });

  describe('Given status over three conflicted (unmerged) paths', () => {
    describe('When status runs', () => {
      it('Then requireWorkTree is called once, not once per unmerged path', async () => {
        // Arrange — three files conflicted, so `buildUnmergedEntries`'s per-path
        // `readWorktreeMode` runs three times; requireWorkTree must be hoisted
        // to the single call at status()'s entry.
        const ctx = createMemoryContext();
        await init(ctx);
        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'shared\n');
        }
        await add(ctx, ['a.txt', 'b.txt', 'c.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'FEATURE\n');
        }
        await add(ctx, ['a.txt', 'b.txt', 'c.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'MAIN\n');
        }
        await add(ctx, ['a.txt', 'b.txt', 'c.txt']);
        await commit(ctx, { message: 'on-main', author });
        await mergeRun(ctx, { rev: 'feature', author });
        const requireWorkTreeSpy = vi.spyOn(repoState, 'requireWorkTree');

        try {
          // Act
          const result = await status(ctx);

          // Assert
          expect(result.unmerged).toHaveLength(3);
          expect(requireWorkTreeSpy).toHaveBeenCalledTimes(1);
        } finally {
          requireWorkTreeSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a clean repo', () => {
    describe('When status', () => {
      it('Then the unmerged column is empty', async () => {
        // Arrange
        const ctx = await seedClean();

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.unmerged).toEqual([]);
      });
    });
  });

  describe('status dedupes lstats across its tracked and untracked passes structurally', () => {
    // `WorkingTreeStatMap` was write-only in status's own call graph: the
    // untracked pass never reads a leaf's lazy stat (see "no lstat is issued
    // for the untracked path" above), and `scanUntracked` excludes every
    // tracked path from `untracked` by construction — so the two passes'
    // lstat'd paths can never overlap. Deleting the map cost nothing; this
    // pins the same "no path is ever stated twice" guarantee through that
    // structural partition instead of a shared cache. Counted per-file (not
    // as a raw total) because the gate/ignore-predicate machinery issues its
    // own unrelated `lstat`s (HEAD discovery, `.gitignore`/`info/exclude`
    // symlink-safety probes) that this test is not about.
    const trackLstat = (
      ctx: Context,
    ): { readonly ctx: Context; readonly countFor: (name: string) => number } => {
      const baseLstat = ctx.fs.lstat;
      const calls: string[] = [];
      const trackingFs = new Proxy(ctx.fs, {
        get(target, prop, receiver) {
          if (prop === 'lstat') {
            return async (p: string) => {
              calls.push(p);
              return baseLstat(p);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return {
        ctx: { ...ctx, fs: trackingFs },
        countFor: (name) => calls.filter((p) => p.endsWith(`/${name}`)).length,
      };
    };

    describe('Given a tracked path and a separate untracked-only path', () => {
      describe('When status runs', () => {
        it('Then the tracked path costs exactly one lstat and the untracked path costs none', async () => {
          // Arrange
          const ctx = await seedSettledClean();
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'new');
          const { ctx: tracked, countFor } = trackLstat(ctx);

          // Act
          const result = await status(tracked);

          // Assert
          expect(result.untracked).toContain('b.txt');
          expect(countFor('a.txt')).toBe(1);
          expect(countFor('b.txt')).toBe(0);
        });
      });
    });
  });
});

describe('status — bounded working-tree I/O', () => {
  const trackInFlight = (ctx: Context): { readonly ctx: Context; readonly max: () => number } => {
    const baseLstat = ctx.fs.lstat;
    let inFlight = 0;
    let max = 0;
    const trackingFs = new Proxy(ctx.fs, {
      get(target, prop, receiver) {
        if (prop === 'lstat') {
          return async (p: string) => {
            inFlight += 1;
            if (inFlight > max) max = inFlight;
            try {
              return await baseLstat(p);
            } finally {
              inFlight -= 1;
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { ctx: { ...ctx, fs: trackingFs }, max: () => max };
  };

  describe('Given N tracked entries and an ioBound bucket of 2', () => {
    describe('When status scans the working tree', () => {
      it('Then at most 2 lstats are in flight at once', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
        for (const name of names) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, name);
        }
        await add(ctx, names);
        await commit(ctx, { message: 'seed', author });
        for (const name of names) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, `${name}-changed`);
        }
        const limited = { ...ctx, concurrency: { cpuBound: 1, ioBound: 2 } };
        const { ctx: tracked, max } = trackInFlight(limited);

        // Act
        await status(tracked);

        // Assert
        expect(max()).toBe(2);
      });
    });
  });

  describe('Given three unmerged (conflicted) paths and an ioBound bucket of 2', () => {
    describe('When status builds the unmerged column', () => {
      it('Then at most 2 lstats are in flight at once', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'shared\n');
        }
        await add(ctx, ['a.txt', 'b.txt', 'c.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'FEATURE\n');
        }
        await add(ctx, ['a.txt', 'b.txt', 'c.txt']);
        await commit(ctx, { message: 'on-feature', author });
        await checkout(ctx, { rev: 'main' });
        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'MAIN\n');
        }
        await add(ctx, ['a.txt', 'b.txt', 'c.txt']);
        await commit(ctx, { message: 'on-main', author });
        await mergeRun(ctx, { rev: 'feature', author });
        const limited = { ...ctx, concurrency: { cpuBound: 1, ioBound: 2 } };
        const { ctx: tracked, max } = trackInFlight(limited);

        // Act
        const result = await status(tracked);

        // Assert
        expect(result.unmerged).toHaveLength(3);
        expect(max()).toBe(2);
      });
    });
  });
});

describe('status — remote.promisor guard', () => {
  describe.each([
    { config: '[remote]\n\tpromisor = maybe\n', expectedKey: 'remote.promisor' },
    { config: '[remote "origin"]\n\tpromisor = maybe\n', expectedKey: 'remote.origin.promisor' },
  ])('Given $expectedKey holds a value git refuses, When status', ({ config, expectedKey }) => {
    it('Then throws CONFIG_BAD_BOOLEAN_VALUE', async () => {
      // Arrange — writeObject during the seed commit reads config eagerly, so
      // the cache must be reset after the override write.
      const ctx = await seedClean();
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
      __resetConfigCacheForTests();

      // Act
      let caught: unknown;
      try {
        await status(ctx);
      } catch (err) {
        caught = err;
      }

      // Assert — each field individually (mutation-resistant)
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data as { code: string; key: string; value: string };
      expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
      expect(data.key).toBe(expectedKey);
      expect(data.value).toBe('maybe');
    });
  });

  describe('Given remote.origin.promisor holds a value git accepts', () => {
    describe('When status', () => {
      it('Then resolves — the guard no-ops on a valid value', async () => {
        // Arrange
        const ctx = await seedClean();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[remote "origin"]\n\tpromisor = true\n',
        );
        __resetConfigCacheForTests();

        // Act
        const result = await status(ctx);

        // Assert
        expect(result.clean).toBe(true);
      });
    });
  });
  describe('Given a repository with no work tree', () => {
    describe('When a dirty check that reads no diff config runs', () => {
      it('Then throws WORK_TREE_REQUIRED naming the status operation', async () => {
        // Arrange
        const ctx = asBareContext(await seedClean());
        const sut = statusForDirtyCheck;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, { diffConfig: 'none' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'WORK_TREE_REQUIRED',
          operation: 'status',
        });
      });
    });

    describe('When status', () => {
      it('Then throws WORK_TREE_REQUIRED naming the status operation', async () => {
        // Arrange
        const ctx = asBareContext(await seedClean());

        // Act
        let caught: unknown;
        try {
          await status(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toMatchObject({
          code: 'WORK_TREE_REQUIRED',
          operation: 'status',
        });
      });
    });
  });
});

describe('Given a context that can run filter drivers and a modified tracked file', () => {
  describe('When status scans the work tree', () => {
    it('Then the modified file is reported', async () => {
      // Arrange
      const ctx = createMemoryContext({ command: stubCommandRunner() });
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
      await add(ctx, ['a.txt']);
      await commit(ctx, { message: 'first', author });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'b');
      const sut = status;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(changeFor(result, 'a.txt')?.unstaged).toBe('modified');
    });
  });
});

describe('Given a same-size rewrite in the tick of the index write, then an index rewrite a second later', () => {
  const tickMs = 1_700_000_000_100;
  const nextSecondMs = tickMs + 1000;

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('When status is computed', () => {
    it('Then the rewritten file is reported modified in the working tree', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(tickMs);
      const ctx = createMemoryContext();
      await init(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y.txt`, 'y\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm1\n');
      await add(ctx, ['y.txt', 'm.txt']);
      await commit(ctx, { message: 'first', author });
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm2\n');
      vi.setSystemTime(nextSecondMs);
      await rm(ctx, ['y.txt']);
      const sut = status;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(changeFor(result, 'm.txt')?.unstaged).toBe('modified');
    });
  });
});

const LOSSY_NAME = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
const TWIN_NAME = Uint8Array.of(0xef, 0xbf, 0xbd, 0x2e, 0x74, 0x78, 0x74);
const ASTRAL_NAME = Uint8Array.of(0xf0, 0x90, 0x82, 0x80);
const TWIN_VIEW = '�.txt' as FilePath;
const ASTRAL_VIEW = '\u{10080}' as FilePath;

const blobIn = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: new TextEncoder().encode(content),
  });

interface NamedBlob {
  readonly name: Uint8Array;
  readonly view: FilePath;
  readonly id: ObjectId;
  readonly lossy: boolean;
}

const indexEntryOf = ({ name, view, id, lossy }: NamedBlob): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: STAGE0_FLAGS,
  path: view,
  ...(lossy && { pathBytes: name }),
});

/** HEAD and the index both hold `files`; nothing else is staged. */
const seedCommittedAndIndexed = async (
  ctx: Context,
  files: ReadonlyArray<NamedBlob>,
): Promise<void> => {
  const tree = await writeObject(ctx, {
    type: 'tree',
    id: '' as ObjectId,
    entries: files.map((f) => treeEntry(FILE_MODE.REGULAR, f.name, f.id)),
  });
  const commitId = await writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: { tree, parents: [], author, committer: author, message: 'seed', extraHeaders: [] },
  });
  const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/${head.replace('ref: ', '').trim()}`,
    `${commitId}\n`,
  );
  const lock = await acquireIndexLock(ctx);
  await lock.commit(files.map(indexEntryOf), 'update');
};

describe('status on escaped paths', () => {
  describe('Given HEAD and the index holding a lossy path and its U+FFFD twin, the twin clean on disk', () => {
    describe('When status', () => {
      it('Then only the lossy path is reported, unstaged deleted, with no staged change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const lossyId = await blobIn(ctx, 'l');
        const twinId = await blobIn(ctx, 'u');
        await seedCommittedAndIndexed(ctx, [
          { name: LOSSY_NAME, view: TWIN_VIEW, id: lossyId, lossy: true },
          { name: TWIN_NAME, view: TWIN_VIEW, id: twinId, lossy: false },
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${TWIN_VIEW}`, 'u');
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.changes.map((c) => [c.path, c.staged, c.unstaged])).toEqual([
          [TWIN_VIEW, undefined, 'deleted'],
        ]);
      });
    });
  });

  describe('Given a lossy path deleted and a tracked astral-plane file modified', () => {
    describe('When status', () => {
      it('Then the records sort by raw bytes, the astral file first', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const lossyId = await blobIn(ctx, 'l');
        const astralId = await blobIn(ctx, 'a');
        await seedCommittedAndIndexed(ctx, [
          { name: ASTRAL_NAME, view: ASTRAL_VIEW, id: astralId, lossy: false },
          { name: LOSSY_NAME, view: TWIN_VIEW, id: lossyId, lossy: true },
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${ASTRAL_VIEW}`, 'changed');
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.changes.map((c) => [c.path, c.unstaged])).toEqual([
          [ASTRAL_VIEW, 'modified'],
          [TWIN_VIEW, 'deleted'],
        ]);
      });
    });
  });
  describe('Given HEAD holding a lossy path whose content the index now holds at plain only', () => {
    describe('When status', () => {
      it('Then the staged rename names its origin by the view', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await blobIn(ctx, 'l');
        await seedCommittedAndIndexed(ctx, [
          { name: LOSSY_NAME, view: TWIN_VIEW, id, lossy: true },
        ]);
        const plain = { name: new TextEncoder().encode('plain'), view: 'plain' as FilePath };
        const lock = await acquireIndexLock(ctx);
        await lock.commit([indexEntryOf({ ...plain, id, lossy: false })], 'update');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/plain`, 'l');
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.changes.map((c) => [c.path, c.staged, c.origin])).toEqual([
          ['plain', 'renamed', { path: TWIN_VIEW, score: 100 }],
        ]);
      });
    });
  });

  describe('Given a lossy path deleted from the work tree and plain an intent-to-add copy of it', () => {
    describe('When status', () => {
      it('Then the work-tree rename names its origin by the view', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await blobIn(ctx, 'l');
        const empty = await blobIn(ctx, '');
        const lossy = { name: LOSSY_NAME, view: TWIN_VIEW, id, lossy: true };
        await seedCommittedAndIndexed(ctx, [lossy]);
        const plain = indexEntryOf({
          name: new TextEncoder().encode('plain'),
          view: 'plain' as FilePath,
          id: empty,
          lossy: false,
        });
        const placeholder = { ...plain, flags: { ...plain.flags, intentToAdd: true } };
        const lock = await acquireIndexLock(ctx);
        await lock.commit([indexEntryOf(lossy), placeholder], 'update');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/plain`, 'l');
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.changes.map((c) => [c.path, c.unstaged, c.origin])).toEqual([
          ['plain', 'renamed', { path: TWIN_VIEW, score: 100 }],
        ]);
      });
    });
  });

  describe('Given a conflicted lossy path next to a clean U+FFFD file of the same view', () => {
    describe('When status', () => {
      it('Then the conflict shows the view, with no work tree mode and no fs call naming the twin or an escape', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await blobIn(ctx, 'l');
        const conflicted = (stage: 1 | 2 | 3): IndexEntry => ({
          ...indexEntryOf({ name: LOSSY_NAME, view: TWIN_VIEW, id, lossy: true }),
          flags: { ...STAGE0_FLAGS, stage },
        });
        const lock = await acquireIndexLock(ctx);
        await lock.commit([conflicted(1), conflicted(2), conflicted(3)], 'update');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${TWIN_VIEW}`, 'u');
        const lstatSpy = vi.spyOn(ctx.fs, 'lstat');
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.unmerged.map((u) => [u.kind, u.path, u.worktree])).toEqual([
          ['both-modified', TWIN_VIEW, undefined],
        ]);
        expect(
          lstatSpy.mock.calls.flat().filter((arg) => /[\uDC80-\uDCFF]/.test(String(arg))),
        ).toEqual([]);
        expect(result.untracked).toEqual([TWIN_VIEW]);
        vi.restoreAllMocks();
      });
    });
  });
});

describe('status — unmerged work-tree mode under core.fileMode = false', () => {
  const stageEntry = (id: ObjectId, stage: 1 | 2 | 3, mode: FileMode): IndexEntry => ({
    ...indexEntryOf({
      name: new TextEncoder().encode('f.txt'),
      view: 'f.txt' as FilePath,
      id,
      lossy: false,
    }),
    mode,
    flags: { ...STAGE0_FLAGS, stage },
  });

  const seedUnmerged = async (
    stages: ReadonlyArray<readonly [1 | 2 | 3, FileMode]>,
    config: string,
  ): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    const id = await blobIn(ctx, 'f');
    const lock = await acquireIndexLock(ctx);
    await lock.commit(
      stages.map(([stage, mode]) => stageEntry(id, stage, mode)),
      'update',
    );
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'f');
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
    __resetConfigCacheForTests();
    return ctx;
  };

  const UNTRUSTED = '[core]\n\tfilemode = false\n';
  const TRUSTED = '[core]\n\tfilemode = true\n';

  describe.each([
    {
      label: 'ours 100755 and theirs 100644 (AA)',
      stages: [
        [2, '100755' as FileMode],
        [3, '100644' as FileMode],
      ] as const,
    },
    {
      label: 'base 100755 and theirs 100644 only (DU)',
      stages: [
        [1, '100755' as FileMode],
        [3, '100644' as FileMode],
      ] as const,
    },
  ])(
    'Given an unmerged path with $label, a non-executable work file and core.filemode = false',
    ({ stages }) => {
      describe('When status', () => {
        it('Then worktree.mode is 100755', async () => {
          // Arrange
          const ctx = await seedUnmerged(stages, UNTRUSTED);
          const sut = status;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.unmerged[0]?.worktree?.mode).toBe('100755');
        });
      });
    },
  );

  describe('Given the same shape under the default config', () => {
    describe('When status', () => {
      it('Then worktree.mode follows the stat', async () => {
        // Arrange
        const ctx = await seedUnmerged(
          [
            [2, '100755' as FileMode],
            [3, '100644' as FileMode],
          ],
          TRUSTED,
        );
        const sut = status;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.unmerged[0]?.worktree?.mode).toBe('100644');
      });
    });
  });

  describe('Given one and then three edited tracked files', () => {
    describe('When status runs over each', () => {
      it('Then core.fileMode reads do not grow with the entry count', async () => {
        // Arrange
        const countReads = async (names: ReadonlyArray<string>): Promise<number> => {
          const ctx = createMemoryContext();
          await init(ctx);
          for (const name of names) await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'a');
          await add(ctx, [...names]);
          await commit(ctx, { message: 'first', author });
          for (const name of names)
            await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}`, 'edited');
          const reads = vi.spyOn(trust, 'readExecutableBitTrust');
          await status(ctx, { refresh: false });
          const count = reads.mock.calls.length;
          reads.mockRestore();
          return count;
        };
        const sut = countReads;

        // Act
        const one = await sut(['a.txt']);
        const three = await sut(['a.txt', 'b.txt', 'c.txt']);

        // Assert
        expect(three).toBe(one);
      });
    });
  });
});
